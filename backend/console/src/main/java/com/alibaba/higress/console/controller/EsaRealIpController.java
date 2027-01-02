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
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

import javax.annotation.Resource;

import org.apache.commons.collections4.CollectionUtils;
import org.apache.commons.collections4.MapUtils;
import org.apache.commons.lang3.StringUtils;
import org.springframework.http.ResponseEntity;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.PutMapping;
import org.springframework.web.bind.annotation.RequestBody;
import org.springframework.web.bind.annotation.RequestMapping;
import org.springframework.web.bind.annotation.RestController;

import com.alibaba.higress.console.controller.dto.Response;
import com.alibaba.higress.sdk.exception.ValidationException;
import com.alibaba.higress.sdk.http.HttpStatus;
import com.alibaba.higress.sdk.service.kubernetes.KubernetesClientService;
import com.alibaba.higress.sdk.constant.KubernetesConstants;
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
import com.alibaba.higress.sdk.service.kubernetes.crd.istio.V1alpha3WorkloadSelector;

import io.kubernetes.client.openapi.ApiException;
import io.kubernetes.client.openapi.models.V1ConfigMap;
import io.kubernetes.client.openapi.models.V1CustomResourceDefinition;
import io.kubernetes.client.openapi.models.V1ObjectMeta;
import io.swagger.v3.oas.annotations.Operation;
import io.swagger.v3.oas.annotations.tags.Tag;
import lombok.extern.slf4j.Slf4j;

/**
 * ESA (Alibaba Cloud Edge Security Acceleration) real client IP recognition.
 *
 * <p>
 * When a CDN/ESA layer sits between browsers and the gateway, the TCP peer is the ESA edge node, not the visitor.
 * ESA forwards the visitor IP in a request header (default {@code ali-real-client-ip}). Envoy's native
 * {@code original_ip_detection_extensions} cannot be used here because Higress' base HttpConnectionManager sets
 * {@code use_remote_address=true} and Envoy forbids mixing the two (and an EnvoyFilter MERGE cannot override a
 * {@code true} scalar to {@code false}). Instead this controller inserts a first-position Lua HTTP filter
 * (EnvoyFilter {@value #ENVOY_FILTER_NAME}, INSERT_FIRST on both gateway listeners) that, when the configured ESA
 * header carries a valid IP, rewrites {@code x-envoy-external-address} and {@code X-Forwarded-For} to that IP and
 * always publishes the resolved client IP as {@code x-real-client-ip}. Because the Lua filter runs before geo-ip /
 * WAF / rate-limit and before the XFF header-injection route patches read {@code x-envoy-external-address}, all of
 * those subsystems become ESA-aware without touching the base HCM.
 * </p>
 *
 * <p>
 * Additionally the mesh accessLogFormat token {@code %DOWNSTREAM_REMOTE_ADDRESS%} is swapped to
 * {@code %REQ(x-real-client-ip)%} so access logs / native monitoring report the ESA visitor IP; disabling restores
 * the original token. Requests without the ESA header keep the existing XFF-derived behavior.
 * </p>
 */
@Slf4j
@RestController("EsaRealIpController")
@RequestMapping("/v1/listeners/esa-realip")
@Tag(name = "Listener ESA Real-IP APIs")
public class EsaRealIpController {

    private static final String ENVOY_FILTER_NAME = "hg-esa-realip";
    private static final String ENVOY_FILTER_CRD_NAME =
        V1alpha3EnvoyFilter.PLURAL + "." + V1alpha3EnvoyFilter.API_GROUP;
    private static final String GATEWAY_APP_LABEL_VALUE = "higress-gateway";
    private static final String HCM_FILTER_NAME = "envoy.filters.network.http_connection_manager";
    private static final String LUA_FILTER_NAME = "envoy.filters.http.lua";
    private static final String LUA_TYPE_URL = "type.googleapis.com/envoy.extensions.filters.http.lua.v3.Lua";
    private static final int[] LISTENER_PORTS = {8080, 8443};
    private static final String DEFAULT_HEADER = "ali-real-client-ip";
    private static final Pattern HEADER_NAME_PATTERN = Pattern.compile("^[A-Za-z0-9-]{1,64}$");
    private static final Pattern LUA_HEADER_PATTERN = Pattern.compile("headers\\(\\):get\\(\"([^\"]+)\"\\)");
    private static final String MESH_CONFIG_KEY = "mesh";
    private static final String DOWNSTREAM_TOKEN = "%DOWNSTREAM_REMOTE_ADDRESS%";
    private static final String REAL_IP_TOKEN = "%REQ(x-real-client-ip)%";
    private static final String REAL_IP_HEADER = "x-real-client-ip";

    private KubernetesClientService kubernetesClientService;

    @Resource
    public void setKubernetesClientService(KubernetesClientService kubernetesClientService) {
        this.kubernetesClientService = kubernetesClientService;
    }

    @GetMapping
    @Operation(summary = "Get ESA real-IP recognition state: enabled, headerName, accessLogPatched, writable/message/source")
    public ResponseEntity<Response<Map<String, Object>>> getEsaRealIp() {
        return ResponseEntity.ok(Response.success(readState()));
    }

    @PutMapping
    @Operation(summary = "Update ESA real-IP recognition: {enabled, headerName}; only provided fields change")
    public ResponseEntity<Response<Map<String, Object>>> updateEsaRealIp(@RequestBody Map<String, Object> body) {
        Boolean enabled = body.get("enabled") instanceof Boolean ? (Boolean)body.get("enabled") : null;
        String headerName = body.get("headerName") instanceof String ? (String)body.get("headerName") : null;
        if (headerName != null) {
            headerName = StringUtils.trimToNull(headerName);
            if (headerName != null && !HEADER_NAME_PATTERN.matcher(headerName).matches()) {
                throw new ValidationException("headerName must be a valid HTTP header token (letters/digits/hyphen).");
            }
        }
        Map<String, Object> state = readState();
        boolean effectiveEnabled = enabled != null ? enabled : Boolean.TRUE.equals(state.get("enabled"));
        String effectiveHeader = headerName != null ? headerName : (String)state.get("headerName");
        if (StringUtils.isBlank(effectiveHeader)) {
            effectiveHeader = DEFAULT_HEADER;
        }
        String error = write(effectiveEnabled, effectiveHeader);
        if (error != null) {
            state.put("writable", false);
            state.put("message", error);
        }
        // Re-read so the response reflects the persisted state.
        Map<String, Object> after = readState();
        if (error != null) {
            after.put("writable", false);
            after.put("message", error);
        }
        return ResponseEntity.ok(Response.success(after));
    }

    private Map<String, Object> readState() {
        Map<String, Object> state = new LinkedHashMap<>();
        state.put("enabled", false);
        state.put("headerName", DEFAULT_HEADER);
        state.put("accessLogPatched", false);
        boolean writable = true;
        List<String> messages = new ArrayList<>();
        String source = null;
        try {
            V1CustomResourceDefinition crd =
                kubernetesClientService.readCustomResourceDefinition(ENVOY_FILTER_CRD_NAME);
            if (crd == null) {
                writable = false;
                messages.add("EnvoyFilter CRD (" + ENVOY_FILTER_CRD_NAME + ") is not installed; ESA real-IP is read-only.");
            }
        } catch (ApiException e) {
            writable = false;
            messages.add("Failed to check the EnvoyFilter CRD: " + apiErrorMessage(e));
        }
        if (writable) {
            try {
                V1alpha3EnvoyFilter filter = kubernetesClientService.readEnvoyFilter(ENVOY_FILTER_NAME);
                if (filter != null && filter.getSpec() != null
                    && CollectionUtils.isNotEmpty(filter.getSpec().getConfigPatches())) {
                    source = ENVOY_FILTER_NAME;
                    state.put("enabled", true);
                    String header = extractHeader(filter);
                    if (StringUtils.isNotBlank(header)) {
                        state.put("headerName", header);
                    }
                }
            } catch (ApiException e) {
                writable = false;
                messages.add("Failed to read EnvoyFilter " + ENVOY_FILTER_NAME + ": " + apiErrorMessage(e));
            }
        }
        try {
            V1ConfigMap configMap = kubernetesClientService.readConfigMap(KubernetesConstants.HIGRESS_CONFIG);
            if (configMap != null && MapUtils.isNotEmpty(configMap.getData())) {
                String mesh = configMap.getData().get(MESH_CONFIG_KEY);
                state.put("accessLogPatched", mesh != null && mesh.contains(REAL_IP_TOKEN));
            }
        } catch (ApiException e) {
            messages.add("Failed to read higress-config: " + apiErrorMessage(e));
        }
        state.put("writable", writable);
        state.put("message", messages.isEmpty() ? null : String.join(" ", messages));
        state.put("source", source);
        return state;
    }

    private static String extractHeader(V1alpha3EnvoyFilter filter) {
        for (V1alpha3EnvoyConfigObjectPatch patch : filter.getSpec().getConfigPatches()) {
            if (patch.getPatch() == null || MapUtils.isEmpty(patch.getPatch().getValue())) {
                continue;
            }
            Map<String, Object> typedConfig = asMap(patch.getPatch().getValue().get("typed_config"));
            if (typedConfig == null) {
                continue;
            }
            Object code = typedConfig.get("inline_code");
            if (code instanceof String) {
                Matcher m = LUA_HEADER_PATTERN.matcher((String)code);
                if (m.find()) {
                    return m.group(1);
                }
            }
        }
        return null;
    }

    /**
     * Create/replace the Lua EnvoyFilter and patch (or restore) the mesh accessLogFormat token. Returns an error
     * message, or null on success.
     */
    private String write(boolean enabled, String headerName) {
        try {
            V1CustomResourceDefinition crd =
                kubernetesClientService.readCustomResourceDefinition(ENVOY_FILTER_CRD_NAME);
            if (crd == null) {
                return "EnvoyFilter CRD (" + ENVOY_FILTER_CRD_NAME + ") is not installed; ESA real-IP cannot be updated.";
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
        try {
            if (!enabled) {
                if (existing != null) {
                    kubernetesClientService.deleteEnvoyFilter(ENVOY_FILTER_NAME);
                }
            } else {
                V1alpha3EnvoyFilterSpec spec = buildSpec(headerName);
                if (existing == null) {
                    V1alpha3EnvoyFilter filter = new V1alpha3EnvoyFilter();
                    V1ObjectMeta metadata = new V1ObjectMeta();
                    metadata.setName(ENVOY_FILTER_NAME);
                    filter.setMetadata(metadata);
                    filter.setSpec(spec);
                    kubernetesClientService.createEnvoyFilter(filter);
                } else if (!spec.equals(existing.getSpec())) {
                    existing.setSpec(spec);
                    kubernetesClientService.replaceEnvoyFilter(existing);
                }
            }
        } catch (ApiException e) {
            if (e.getCode() == HttpStatus.NOT_FOUND) {
                return "EnvoyFilter CRD (" + ENVOY_FILTER_CRD_NAME + ") is not installed; ESA real-IP cannot be updated.";
            }
            return "Failed to write EnvoyFilter " + ENVOY_FILTER_NAME + ": " + apiErrorMessage(e);
        }
        return patchAccessLog(enabled);
    }

    private String patchAccessLog(boolean enabled) {
        V1ConfigMap configMap;
        try {
            configMap = kubernetesClientService.readConfigMap(KubernetesConstants.HIGRESS_CONFIG);
        } catch (ApiException e) {
            return "Failed to read higress-config: " + apiErrorMessage(e);
        }
        if (configMap == null || MapUtils.isEmpty(configMap.getData())) {
            return "higress-config ConfigMap is missing or empty; access log client-IP token cannot be updated.";
        }
        String mesh = configMap.getData().get(MESH_CONFIG_KEY);
        if (mesh == null) {
            return "higress-config mesh key is missing; access log client-IP token cannot be updated.";
        }
        String updated = enabled ? mesh.replace(DOWNSTREAM_TOKEN, REAL_IP_TOKEN)
            : mesh.replace(REAL_IP_TOKEN, DOWNSTREAM_TOKEN);
        if (updated.equals(mesh)) {
            return null;
        }
        configMap.getData().put(MESH_CONFIG_KEY, updated);
        try {
            kubernetesClientService.replaceConfigMap(configMap);
        } catch (ApiException e) {
            return "Failed to update higress-config: " + apiErrorMessage(e);
        }
        return null;
    }

    private static V1alpha3EnvoyFilterSpec buildSpec(String headerName) {
        V1alpha3EnvoyFilterSpec spec = new V1alpha3EnvoyFilterSpec();
        V1alpha3WorkloadSelector selector = new V1alpha3WorkloadSelector();
        Map<String, String> labels = new LinkedHashMap<>();
        labels.put("app", GATEWAY_APP_LABEL_VALUE);
        selector.setLabels(labels);
        spec.setWorkloadSelector(selector);
        List<V1alpha3EnvoyConfigObjectPatch> patches = new ArrayList<>();
        for (int port : LISTENER_PORTS) {
            V1alpha3EnvoyConfigObjectPatch configPatch = new V1alpha3EnvoyConfigObjectPatch();
            configPatch.setApplyTo(ApplyTo.HTTP_FILTER);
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
            patch.setOperation(com.alibaba.higress.sdk.service.kubernetes.crd.istio.Operation.INSERT_FIRST);
            Map<String, Object> typedConfig = new LinkedHashMap<>();
            typedConfig.put("@type", LUA_TYPE_URL);
            typedConfig.put("inline_code", buildLua(headerName));
            Map<String, Object> value = new LinkedHashMap<>();
            value.put("name", LUA_FILTER_NAME);
            value.put("typed_config", typedConfig);
            patch.setValue(value);
            configPatch.setPatch(patch);
            patches.add(configPatch);
        }
        spec.setConfigPatches(patches);
        return spec;
    }

    private static String buildLua(String headerName) {
        return "function envoy_on_request(request_handle)\n"
            + "  local headers = request_handle:headers()\n"
            + "  local esa = headers:get(\"" + headerName + "\")\n"
            + "  local resolved = nil\n"
            + "  if esa ~= nil and esa ~= \"\" and esa:match(\"^[%d%.:a-fA-F]+$\") then\n"
            + "    resolved = esa\n"
            + "    headers:replace(\"x-envoy-external-address\", esa)\n"
            + "    headers:replace(\"x-forwarded-for\", esa)\n"
            + "  else\n"
            + "    resolved = headers:get(\"x-envoy-external-address\")\n"
            + "    if resolved == nil or resolved == \"\" then\n"
            + "      resolved = request_handle:streamInfo():downstreamRemoteAddress()\n"
            + "    end\n"
            + "  end\n"
            + "  if resolved ~= nil and resolved ~= \"\" then\n"
            + "    headers:replace(\"" + REAL_IP_HEADER + "\", resolved)\n"
            + "  end\n"
            + "end\n";
    }

    @SuppressWarnings("unchecked")
    private static Map<String, Object> asMap(Object value) {
        return value instanceof Map ? (Map<String, Object>)value : null;
    }

    private static String apiErrorMessage(ApiException e) {
        String body = e.getResponseBody();
        return "K8s API error " + e.getCode()
            + (StringUtils.isNotBlank(body) ? ": " + StringUtils.abbreviate(body, 300) : "");
    }
}
