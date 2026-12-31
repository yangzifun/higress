/*
 * Copyright (c) 2022-2024 Alibaba Group Holding Ltd.
 *
 * Licensed under the Apache License, Version 2.0 (the "License"); you may not use this file except in compliance with
 * the License. You may obtain a copy of the License at
 *
 * http://www.apache.org/licenses/LICENSE-2.0
 *
 * Unless required by applicable law or agreed to in writing, software distributed under the License is distributed on
 * an "AS IS" BASIS, WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied. See the License for the
 * specific language governing permissions and limitations under the License.
 */
package com.alibaba.higress.console.controller;

import java.util.ArrayList;
import java.util.Arrays;
import java.util.Collections;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;

import javax.annotation.Resource;

import org.apache.commons.collections4.CollectionUtils;
import org.apache.commons.collections4.MapUtils;
import org.apache.commons.lang3.StringUtils;
import org.springframework.http.ResponseEntity;
import org.springframework.scheduling.annotation.Scheduled;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.PutMapping;
import org.springframework.web.bind.annotation.RequestBody;
import org.springframework.web.bind.annotation.RequestMapping;
import org.springframework.web.bind.annotation.RestController;

import com.alibaba.higress.console.controller.dto.Response;
import com.alibaba.higress.sdk.exception.ValidationException;
import com.alibaba.higress.sdk.http.HttpStatus;
import com.alibaba.higress.sdk.model.PaginatedResult;
import com.alibaba.higress.sdk.model.Route;
import com.alibaba.higress.sdk.model.RoutePageQuery;
import com.alibaba.higress.sdk.service.RouteService;
import com.alibaba.higress.sdk.service.kubernetes.KubernetesClientService;
import com.alibaba.higress.sdk.service.kubernetes.crd.istio.ApplyTo;
import com.alibaba.higress.sdk.service.kubernetes.crd.istio.PatchContext;
import com.alibaba.higress.sdk.service.kubernetes.crd.istio.V1alpha3EnvoyConfigObjectMatch;
import com.alibaba.higress.sdk.service.kubernetes.crd.istio.V1alpha3EnvoyConfigObjectPatch;
import com.alibaba.higress.sdk.service.kubernetes.crd.istio.V1alpha3EnvoyFilter;
import com.alibaba.higress.sdk.service.kubernetes.crd.istio.V1alpha3EnvoyFilterSpec;
import com.alibaba.higress.sdk.service.kubernetes.crd.istio.V1alpha3FilterChainMatch;
import com.alibaba.higress.sdk.service.kubernetes.crd.istio.V1alpha3FilterMatch;
import com.alibaba.higress.sdk.service.kubernetes.crd.istio.V1alpha3ListenerMatch;
import com.alibaba.higress.sdk.service.kubernetes.crd.istio.V1alpha3Patch;
import com.alibaba.higress.sdk.service.kubernetes.crd.istio.V1alpha3RouteConfigurationMatch;
import com.alibaba.higress.sdk.service.kubernetes.crd.istio.V1alpha3RouteMatch;
import com.alibaba.higress.sdk.service.kubernetes.crd.istio.V1alpha3VirtualHostMatch;
import com.alibaba.higress.sdk.service.kubernetes.crd.istio.V1alpha3WorkloadSelector;

import io.kubernetes.client.openapi.ApiException;
import io.kubernetes.client.openapi.models.V1CustomResourceDefinition;
import io.kubernetes.client.openapi.models.V1ObjectMeta;
import io.swagger.v3.oas.annotations.Operation;
import io.swagger.v3.oas.annotations.tags.Tag;
import lombok.extern.slf4j.Slf4j;

/**
 * X-Forwarded-For (XFF) APIs: gateway-wide control of how the real client IP is derived from XFF and propagated to
 * upstream services on the HTTP (8080) and HTTPS (8443) listeners.
 *
 * <p>
 * The state is stored in the EnvoyFilter {@value #ENVOY_FILTER_NAME} (higress-system namespace), which MERGE-patches
 * the HttpConnectionManager typed_config of both gateway listeners (one configPatch per port):
 * </p>
 *
 * <ul>
 * <li>use_remote_address=true plus xff_num_trusted_hops tell Envoy how many rightmost XFF entries to trust when
 * deriving the real client address (X-Envoy-External-Address).</li>
 * <li>mode=append keeps Envoy's default behavior of appending the downstream address to XFF; preserve leaves the
 * incoming XFF untouched (skip_xff_append=true); rewrite also overwrites XFF with the real client IP.</li>
 * <li>insertClientIp / insertTrueIp inject X-Client-IP (real client IP) / X-True-IP (direct connection IP) request
 * headers through request_headers_to_add with append=false, so client-supplied values are always overwritten.</li>
 * </ul>
 *
 * <p>
 * Disabling deletes the EnvoyFilter entirely. GET reconstructs the state from the stored patch values; a missing
 * filter reports disabled defaults. When the EnvoyFilter CRD is not installed, both APIs degrade to read-only
 * defaults (writable=false plus an explanatory message) instead of failing with a 500.
 * </p>
 */
@Slf4j
@RestController("XffController")
@RequestMapping("/v1/listeners/xff")
@Tag(name = "Listener XFF APIs")
public class XffController {

    private static final String ENVOY_FILTER_NAME = "hg-xff";
    private static final String ENVOY_FILTER_CRD_NAME =
        V1alpha3EnvoyFilter.PLURAL + "." + V1alpha3EnvoyFilter.API_GROUP;
    private static final String GATEWAY_APP_LABEL_VALUE = "higress-gateway";
    private static final String HCM_FILTER_NAME = "envoy.filters.network.http_connection_manager";
    private static final String HCM_TYPE_URL =
        "type.googleapis.com/envoy.extensions.filters.network.http_connection_manager.v3.HttpConnectionManager";
    private static final int[] LISTENER_PORTS = {8080, 8443};
    private static final String MODE_APPEND = "append";
    private static final String MODE_PRESERVE = "preserve";
    private static final String MODE_REWRITE = "rewrite";
    private static final List<String> VALID_MODES =
        Collections.unmodifiableList(Arrays.asList(MODE_APPEND, MODE_PRESERVE, MODE_REWRITE));
    private static final int DEFAULT_TRUSTED_HOPS = 1;
    private static final int TRUSTED_HOPS_MIN = 0;
    private static final int TRUSTED_HOPS_MAX = 10;
    private static final String USE_REMOTE_ADDRESS_KEY = "use_remote_address";
    private static final String XFF_NUM_TRUSTED_HOPS_KEY = "xff_num_trusted_hops";
    private static final String SKIP_XFF_APPEND_KEY = "skip_xff_append";
    private static final String REQUEST_HEADERS_TO_ADD_KEY = "request_headers_to_add";
    private static final String HEADER_KEY = "header";
    private static final String X_CLIENT_IP_HEADER = "X-Client-IP";
    private static final String X_TRUE_IP_HEADER = "X-True-IP";
    private static final String X_FORWARDED_FOR_HEADER = "X-Forwarded-For";
    private static final String EXTERNAL_ADDRESS_VALUE = "%REQ(X-Envoy-External-Address)%";
    // With use_remote_address=true, DOWNSTREAM_REMOTE_ADDRESS is the derived real client; the direct socket peer
    // (connection IP) is DOWNSTREAM_DIRECT_REMOTE_ADDRESS.
    private static final String DOWNSTREAM_ADDRESS_VALUE = "%DOWNSTREAM_DIRECT_REMOTE_ADDRESS_WITHOUT_PORT%";

    private KubernetesClientService kubernetesClientService;

    private RouteService routeService;

    @Resource
    public void setKubernetesClientService(KubernetesClientService kubernetesClientService) {
        this.kubernetesClientService = kubernetesClientService;
    }

    @Resource
    public void setRouteService(RouteService routeService) {
        this.routeService = routeService;
    }

    @GetMapping
    @Operation(summary = "Get XFF settings: enabled, mode (append/preserve/rewrite), trustedHops, insertClientIp, "
        + "insertTrueIp, plus writable/message/source, reconstructed from the hg-xff EnvoyFilter")
    public ResponseEntity<Response<Map<String, Object>>> getXff() {
        return ResponseEntity.ok(Response.success(readXffState()));
    }

    @PutMapping
    @Operation(summary = "Update XFF settings. Accepts any subset of {enabled, mode, trustedHops, insertClientIp, "
        + "insertTrueIp}; only provided fields are changed. enabled=false removes the hg-xff EnvoyFilter")
    public ResponseEntity<Response<Map<String, Object>>> updateXff(@RequestBody Map<String, Object> body) {
        if (body == null) {
            throw new ValidationException("Request body is required.");
        }
        Boolean enabled = parseBooleanField(body, "enabled");
        String mode = parseMode(body.get("mode"));
        Integer trustedHops = parseTrustedHops(body.get("trustedHops"));
        Boolean insertClientIp = parseBooleanField(body, "insertClientIp");
        Boolean insertTrueIp = parseBooleanField(body, "insertTrueIp");
        boolean nothingToUpdate =
            enabled == null && mode == null && trustedHops == null && insertClientIp == null && insertTrueIp == null;
        if (nothingToUpdate) {
            throw new ValidationException("Nothing to update: provide at least one of enabled, mode, trustedHops, "
                + "insertClientIp, insertTrueIp.");
        }
        String error = writeXff(enabled, mode, trustedHops, insertClientIp, insertTrueIp);
        Map<String, Object> state = readXffState();
        if (error != null) {
            String existing = (String)state.get("message");
            state.put("message", StringUtils.isBlank(existing) ? error : existing + " " + error);
            state.put("writable", false);
        }
        return ResponseEntity.ok(Response.success(state));
    }

    private Map<String, Object> readXffState() {
        Map<String, Object> state = defaultState();
        List<String> messages = new ArrayList<>();
        boolean writable = true;
        String source = null;

        boolean crdPresent = false;
        try {
            V1CustomResourceDefinition crd =
                kubernetesClientService.readCustomResourceDefinition(ENVOY_FILTER_CRD_NAME);
            crdPresent = crd != null;
        } catch (ApiException e) {
            messages.add("Failed to check the EnvoyFilter CRD: " + apiErrorMessage(e));
        }
        if (!crdPresent) {
            writable = false;
            messages.add("EnvoyFilter CRD (" + ENVOY_FILTER_CRD_NAME + ") is not installed; XFF settings are "
                + "read-only.");
        } else {
            try {
                V1alpha3EnvoyFilter filter = kubernetesClientService.readEnvoyFilter(ENVOY_FILTER_NAME);
                if (filter != null) {
                    source = ENVOY_FILTER_NAME;
                    applyEnvoyFilterState(filter, state);
                }
            } catch (ApiException e) {
                writable = false;
                messages.add("Failed to read EnvoyFilter " + ENVOY_FILTER_NAME + ": " + apiErrorMessage(e));
            }
        }

        state.put("writable", writable);
        state.put("message", messages.isEmpty() ? null : String.join(" ", messages));
        state.put("source", source);
        return state;
    }

    private static Map<String, Object> defaultState() {
        Map<String, Object> state = new LinkedHashMap<>();
        state.put("enabled", false);
        state.put("mode", MODE_APPEND);
        state.put("trustedHops", DEFAULT_TRUSTED_HOPS);
        state.put("insertClientIp", false);
        state.put("insertTrueIp", false);
        return state;
    }

    /**
     * Extract the XFF state from an EnvoyFilter created by this controller (or a compatible external one). Both
     * per-port configPatches carry the same HCM patch value, so the first recognizable one is enough.
     */
    private static void applyEnvoyFilterState(V1alpha3EnvoyFilter filter, Map<String, Object> state) {
        V1alpha3EnvoyFilterSpec spec = filter.getSpec();
        if (spec == null || CollectionUtils.isEmpty(spec.getConfigPatches())) {
            return;
        }
        boolean seenHcm = false;
        boolean skipXffAppend = false;
        boolean rewriteXff = false;
        boolean insertClientIp = false;
        boolean insertTrueIp = false;
        for (V1alpha3EnvoyConfigObjectPatch configPatch : spec.getConfigPatches()) {
            if (configPatch.getPatch() == null || MapUtils.isEmpty(configPatch.getPatch().getValue())) {
                continue;
            }
            Map<String, Object> value = configPatch.getPatch().getValue();
            if (ApplyTo.HTTP_ROUTE.equals(configPatch.getApplyTo())) {
                // Header injection / XFF rewrite lives in per-route HTTP_ROUTE patches.
                for (Object entryObject : asList(value.get(REQUEST_HEADERS_TO_ADD_KEY))) {
                    Map<String, Object> entry = asMap(entryObject);
                    if (entry == null) {
                        continue;
                    }
                    Map<String, Object> header = asMap(entry.get(HEADER_KEY));
                    if (header == null) {
                        header = entry;
                    }
                    String key = str(header.get("key"));
                    if (X_CLIENT_IP_HEADER.equalsIgnoreCase(key)) {
                        insertClientIp = true;
                    } else if (X_TRUE_IP_HEADER.equalsIgnoreCase(key)) {
                        insertTrueIp = true;
                    } else if (X_FORWARDED_FOR_HEADER.equalsIgnoreCase(key)) {
                        rewriteXff = true;
                    }
                }
                continue;
            }
            // NETWORK_FILTER MERGE value is the network filter object {name, typed_config:{...}}; unwrap it.
            Map<String, Object> typedConfig = asMap(value.get("typed_config"));
            if (typedConfig != null) {
                value = typedConfig;
            }
            if (!value.containsKey(USE_REMOTE_ADDRESS_KEY) && !value.containsKey(XFF_NUM_TRUSTED_HOPS_KEY)
                && !value.containsKey(SKIP_XFF_APPEND_KEY)) {
                continue;
            }
            seenHcm = true;
            state.put("enabled", Boolean.TRUE.equals(value.get(USE_REMOTE_ADDRESS_KEY)));
            if (value.get(XFF_NUM_TRUSTED_HOPS_KEY) instanceof Number) {
                int hops = ((Number)value.get(XFF_NUM_TRUSTED_HOPS_KEY)).intValue();
                if (hops >= TRUSTED_HOPS_MIN && hops <= TRUSTED_HOPS_MAX) {
                    state.put("trustedHops", hops);
                }
            }
            skipXffAppend = Boolean.TRUE.equals(value.get(SKIP_XFF_APPEND_KEY));
        }
        if (seenHcm) {
            state.put("insertClientIp", insertClientIp);
            state.put("insertTrueIp", insertTrueIp);
            String mode = MODE_APPEND;
            if (rewriteXff) {
                mode = MODE_REWRITE;
            } else if (skipXffAppend) {
                mode = MODE_PRESERVE;
            }
            state.put("mode", mode);
        }
    }

    /**
     * Apply the partial update: overlay the request onto the current state (or defaults), then create/replace the
     * hg-xff EnvoyFilter, or delete it when the effective state is disabled. Returns an error message, or null on
     * success; cluster problems degrade gracefully instead of returning a 500.
     */
    private String writeXff(Boolean enabled, String mode, Integer trustedHops, Boolean insertClientIp,
        Boolean insertTrueIp) {
        try {
            V1CustomResourceDefinition crd =
                kubernetesClientService.readCustomResourceDefinition(ENVOY_FILTER_CRD_NAME);
            if (crd == null) {
                return "EnvoyFilter CRD (" + ENVOY_FILTER_CRD_NAME + ") is not installed; XFF settings cannot be "
                    + "updated.";
            }
        } catch (ApiException e) {
            return "Failed to check the EnvoyFilter CRD: " + apiErrorMessage(e);
        }

        V1alpha3EnvoyFilter existing;
        try {
            existing = kubernetesClientService.readEnvoyFilter(ENVOY_FILTER_NAME);
        } catch (ApiException e) {
            return "Failed to read EnvoyFilter " + ENVOY_FILTER_NAME + ": " + apiErrorMessage(e);
        }

        // Baseline: current filter state (or defaults), overlaid with the requested partial update.
        Map<String, Object> baseline = defaultState();
        if (existing != null) {
            applyEnvoyFilterState(existing, baseline);
        }
        boolean effectiveEnabled = enabled != null ? enabled : Boolean.TRUE.equals(baseline.get("enabled"));
        String effectiveMode = mode != null ? mode : (String)baseline.get("mode");
        int effectiveTrustedHops = trustedHops != null ? trustedHops : (Integer)baseline.get("trustedHops");
        boolean effectiveInsertClientIp =
            insertClientIp != null ? insertClientIp : Boolean.TRUE.equals(baseline.get("insertClientIp"));
        boolean effectiveInsertTrueIp =
            insertTrueIp != null ? insertTrueIp : Boolean.TRUE.equals(baseline.get("insertTrueIp"));

        try {
            if (!effectiveEnabled) {
                kubernetesClientService.deleteEnvoyFilter(ENVOY_FILTER_NAME);
                return null;
            }
            V1alpha3EnvoyFilterSpec spec = buildXffEnvoyFilterSpec(effectiveMode, effectiveTrustedHops,
                effectiveInsertClientIp, effectiveInsertTrueIp);
            if (existing == null) {
                V1alpha3EnvoyFilter filter = new V1alpha3EnvoyFilter();
                V1ObjectMeta metadata = new V1ObjectMeta();
                metadata.setName(ENVOY_FILTER_NAME);
                filter.setMetadata(metadata);
                filter.setSpec(spec);
                kubernetesClientService.createEnvoyFilter(filter);
            } else {
                if (spec.equals(existing.getSpec())) {
                    return null;
                }
                existing.setSpec(spec);
                kubernetesClientService.replaceEnvoyFilter(existing);
            }
        } catch (ApiException e) {
            if (e.getCode() == HttpStatus.NOT_FOUND) {
                return "EnvoyFilter CRD (" + ENVOY_FILTER_CRD_NAME + ") is not installed; XFF settings cannot be "
                    + "updated.";
            }
            return "Failed to write EnvoyFilter " + ENVOY_FILTER_NAME + ": " + apiErrorMessage(e);
        }
        return null;
    }

    /**
     * Build the EnvoyFilter spec: workloadSelector app=higress-gateway plus one NETWORK_FILTER MERGE configPatch per
     * gateway listener port (8080/8443), targeting the HttpConnectionManager network filter.
     */
    private V1alpha3EnvoyFilterSpec buildXffEnvoyFilterSpec(String mode, int trustedHops,
        boolean insertClientIp, boolean insertTrueIp) {
        V1alpha3EnvoyFilterSpec spec = new V1alpha3EnvoyFilterSpec();
        V1alpha3WorkloadSelector workloadSelector = new V1alpha3WorkloadSelector();
        workloadSelector.setLabels(Collections.singletonMap("app", GATEWAY_APP_LABEL_VALUE));
        spec.setWorkloadSelector(workloadSelector);

        List<V1alpha3EnvoyConfigObjectPatch> configPatches = new ArrayList<>();
        for (int port : LISTENER_PORTS) {
            V1alpha3EnvoyConfigObjectPatch configPatch = new V1alpha3EnvoyConfigObjectPatch();
            configPatch.setApplyTo(ApplyTo.NETWORK_FILTER);
            V1alpha3EnvoyConfigObjectMatch match = new V1alpha3EnvoyConfigObjectMatch();
            match.setContext(PatchContext.GATEWAY);
            V1alpha3ListenerMatch listenerMatch = new V1alpha3ListenerMatch();
            listenerMatch.setPortNumber(port);
            V1alpha3FilterChainMatch filterChainMatch = new V1alpha3FilterChainMatch();
            V1alpha3FilterMatch filterMatch = new V1alpha3FilterMatch();
            filterMatch.setName(HCM_FILTER_NAME);
            filterChainMatch.setFilter(filterMatch);
            listenerMatch.setFilterChain(filterChainMatch);
            match.setListener(listenerMatch);
            configPatch.setMatch(match);

            V1alpha3Patch patch = new V1alpha3Patch();
            // Fully qualified to avoid clashing with the Swagger @Operation annotation imported above.
            patch.setOperation(com.alibaba.higress.sdk.service.kubernetes.crd.istio.Operation.MERGE);
            patch.setValue(buildHcmPatchValue(mode, trustedHops));
            configPatch.setPatch(patch);
            configPatches.add(configPatch);
        }
        // Higress only merges scalar HCM fields from NETWORK_FILTER patches; repeated header options must go
        // through per-route HTTP_ROUTE MERGE patches (the same path Higress annotations use).
        List<Object> headersToAdd = buildHeadersToAdd(mode, insertClientIp, insertTrueIp);
        if (!headersToAdd.isEmpty()) {
            for (String routeName : listRouteNames()) {
                V1alpha3EnvoyConfigObjectPatch routePatch = new V1alpha3EnvoyConfigObjectPatch();
                routePatch.setApplyTo(ApplyTo.HTTP_ROUTE);
                V1alpha3EnvoyConfigObjectMatch routeMatch = new V1alpha3EnvoyConfigObjectMatch();
                routeMatch.setContext(PatchContext.GATEWAY);
                V1alpha3RouteConfigurationMatch rcMatch = new V1alpha3RouteConfigurationMatch();
                V1alpha3VirtualHostMatch vhostMatch = new V1alpha3VirtualHostMatch();
                V1alpha3RouteMatch routeNameMatch = new V1alpha3RouteMatch();
                routeNameMatch.setName(routeName);
                vhostMatch.setRoute(routeNameMatch);
                rcMatch.setVhost(vhostMatch);
                routeMatch.setRouteConfiguration(rcMatch);
                routePatch.setMatch(routeMatch);
                V1alpha3Patch routePatchValue = new V1alpha3Patch();
                routePatchValue.setOperation(com.alibaba.higress.sdk.service.kubernetes.crd.istio.Operation.MERGE);
                Map<String, Object> value = new LinkedHashMap<>();
                value.put(REQUEST_HEADERS_TO_ADD_KEY, headersToAdd);
                routePatchValue.setValue(value);
                routePatch.setPatch(routePatchValue);
                configPatches.add(routePatch);
            }
        }
        spec.setConfigPatches(configPatches);
        return spec;
    }

    private List<String> listRouteNames() {
        List<String> names = new ArrayList<>();
        try {
            RoutePageQuery query = new RoutePageQuery();
            query.setPageNum(1);
            query.setPageSize(1000);
            PaginatedResult<Route> result = routeService.list(query);
            if (result != null && CollectionUtils.isNotEmpty(result.getData())) {
                for (Route route : result.getData()) {
                    if (StringUtils.isNotBlank(route.getName())) {
                        names.add(route.getName());
                    }
                }
            }
        } catch (Exception e) {
            log.warn("Failed to list routes for XFF header patches.", e);
        }
        return names;
    }

    /**
     * Keep the per-route header patches in sync with the console route list (routes added/removed outside PUT).
     */
    @Scheduled(fixedDelay = 60000)
    public void refreshXffRoutePatches() {
        try {
            Map<String, Object> state = readXffState();
            if (!Boolean.TRUE.equals(state.get("enabled")) || !Boolean.TRUE.equals(state.get("writable"))) {
                return;
            }
            writeXff(null, null, null, null, null);
        } catch (Exception e) {
            log.warn("XFF route patch refresh failed.", e);
        }
    }

    /**
     * Build the HCM typed_config content merged into the matched network filter.
     */
    private static Map<String, Object> buildHcmPatchValue(String mode, int trustedHops) {
        Map<String, Object> hcm = new LinkedHashMap<>();
        hcm.put("@type", HCM_TYPE_URL);
        hcm.put(USE_REMOTE_ADDRESS_KEY, true);
        hcm.put(XFF_NUM_TRUSTED_HOPS_KEY, trustedHops);
        hcm.put(SKIP_XFF_APPEND_KEY, !MODE_APPEND.equals(mode));
        // istio NETWORK_FILTER MERGE expects the whole network filter object, not the bare HCM fields.
        Map<String, Object> value = new LinkedHashMap<>();
        value.put("name", HCM_FILTER_NAME);
        value.put("typed_config", hcm);
        return value;
    }

    private static List<Object> buildHeadersToAdd(String mode, boolean insertClientIp, boolean insertTrueIp) {
        List<Object> headersToAdd = new ArrayList<>();
        if (insertClientIp) {
            headersToAdd.add(buildHeaderOption(X_CLIENT_IP_HEADER, EXTERNAL_ADDRESS_VALUE));
        }
        if (insertTrueIp) {
            headersToAdd.add(buildHeaderOption(X_TRUE_IP_HEADER, DOWNSTREAM_ADDRESS_VALUE));
        }
        if (MODE_REWRITE.equals(mode)) {
            headersToAdd.add(buildHeaderOption(X_FORWARDED_FOR_HEADER, EXTERNAL_ADDRESS_VALUE));
        }
        return headersToAdd;
    }

    /**
     * Envoy HeaderValueOption: append=false makes the header overwrite any client-supplied value.
     */
    private static Map<String, Object> buildHeaderOption(String key, String value) {
        Map<String, Object> header = new LinkedHashMap<>();
        header.put("key", key);
        header.put("value", value);
        Map<String, Object> option = new LinkedHashMap<>();
        option.put(HEADER_KEY, header);
        option.put("append", false);
        return option;
    }

    private static Boolean parseBooleanField(Map<String, Object> body, String field) {
        Object value = body.get(field);
        if (value == null) {
            return null;
        }
        if (!(value instanceof Boolean)) {
            throw new ValidationException(field + " must be a boolean.");
        }
        return (Boolean)value;
    }

    private static String parseMode(Object raw) {
        if (raw == null) {
            return null;
        }
        if (!(raw instanceof String) || !VALID_MODES.contains(raw)) {
            throw new ValidationException("mode must be one of " + VALID_MODES + ".");
        }
        return (String)raw;
    }

    private static Integer parseTrustedHops(Object raw) {
        if (raw == null) {
            return null;
        }
        if (!(raw instanceof Number)) {
            throw new ValidationException("trustedHops must be a number.");
        }
        int hops = ((Number)raw).intValue();
        if (hops < TRUSTED_HOPS_MIN || hops > TRUSTED_HOPS_MAX) {
            throw new ValidationException(
                "trustedHops must be between " + TRUSTED_HOPS_MIN + " and " + TRUSTED_HOPS_MAX + ".");
        }
        return hops;
    }

    @SuppressWarnings("unchecked")
    private static Map<String, Object> asMap(Object value) {
        return value instanceof Map ? (Map<String, Object>)value : null;
    }

    private static List<Object> asList(Object value) {
        if (value instanceof List) {
            return new ArrayList<>((List<?>)value);
        }
        return new ArrayList<>();
    }

    private static String str(Object value) {
        return value == null ? "" : String.valueOf(value);
    }

    private static String apiErrorMessage(ApiException e) {
        String body = e.getResponseBody();
        return "K8s API error " + e.getCode()
            + (StringUtils.isNotBlank(body) ? ": " + StringUtils.abbreviate(body, 300) : "");
    }
}
