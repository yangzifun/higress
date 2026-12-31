/*
 * Copyright (c) 2022-2023 Alibaba Group Holding Ltd.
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

import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.Collections;
import java.util.HashMap;
import java.util.Iterator;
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
import org.springframework.web.bind.annotation.PathVariable;
import org.springframework.web.bind.annotation.PutMapping;
import org.springframework.web.bind.annotation.RequestBody;
import org.springframework.web.bind.annotation.RequestMapping;
import org.springframework.web.bind.annotation.RestController;
import org.yaml.snakeyaml.DumperOptions;
import org.yaml.snakeyaml.Yaml;
import org.yaml.snakeyaml.constructor.SafeConstructor;

import com.alibaba.higress.console.controller.dto.Response;
import com.alibaba.higress.sdk.constant.KubernetesConstants;
import com.alibaba.higress.sdk.constant.plugin.BuiltInPluginName;
import com.alibaba.higress.sdk.exception.ValidationException;
import com.alibaba.higress.sdk.http.HttpStatus;
import com.alibaba.higress.sdk.model.WasmPluginInstance;
import com.alibaba.higress.sdk.model.WasmPluginInstanceScope;
import com.alibaba.higress.sdk.service.WasmPluginInstanceService;
import com.alibaba.higress.sdk.service.WasmPluginService;
import com.alibaba.higress.sdk.service.kubernetes.KubernetesClientService;
import com.alibaba.higress.sdk.service.kubernetes.KubernetesUtil;
import com.alibaba.higress.sdk.service.kubernetes.crd.istio.ApplyTo;
import com.alibaba.higress.sdk.service.kubernetes.crd.istio.PatchContext;
import com.alibaba.higress.sdk.service.kubernetes.crd.istio.V1alpha3EnvoyConfigObjectMatch;
import com.alibaba.higress.sdk.service.kubernetes.crd.istio.V1alpha3EnvoyConfigObjectPatch;
import com.alibaba.higress.sdk.service.kubernetes.crd.istio.V1alpha3EnvoyFilter;
import com.alibaba.higress.sdk.service.kubernetes.crd.istio.V1alpha3EnvoyFilterSpec;
import com.alibaba.higress.sdk.service.kubernetes.crd.istio.V1alpha3FilterChainMatch;
import com.alibaba.higress.sdk.service.kubernetes.crd.istio.V1alpha3ListenerMatch;
import com.alibaba.higress.sdk.service.kubernetes.crd.istio.V1alpha3Patch;
import com.alibaba.higress.sdk.service.kubernetes.crd.istio.V1alpha3WorkloadSelector;

import io.kubernetes.client.openapi.ApiException;
import io.kubernetes.client.openapi.models.V1ConfigMap;
import io.kubernetes.client.openapi.models.V1CustomResourceDefinition;
import io.kubernetes.client.openapi.models.V1ObjectMeta;
import io.kubernetes.client.openapi.models.V1Secret;
import io.swagger.v3.oas.annotations.Operation;
import io.swagger.v3.oas.annotations.tags.Tag;
import lombok.extern.slf4j.Slf4j;

/**
 * Listener TLS APIs: per-listener view and management of HTTP/2, HTTP/3, HSTS, minimum TLS version and downstream
 * mTLS.
 *
 * <p>
 * The listener key accepts both {@code protocol-port} (e.g. {@code https-443}) and {@code protocol:port} (e.g.
 * {@code https:443}, URL-encoded as {@code https%3A443}) forms, case-insensitively, and is normalized to
 * protocol + port internally.
 * </p>
 *
 * <ul>
 * <li>http2 / http3 are global gateway settings stored in the higress-config ConfigMap
 * (mesh.defaultConfig.disableAlpnH2 and mseIngressGlobalConfig.enableH3).</li>
 * <li>hsts is backed by the global transformer plugin instance: a respRules "add" rule injecting the
 * Strict-Transport-Security response header (see plugins/wasm-go/extensions/transformer/README.md).</li>
 * <li>tlsMinVersion / mtls are stored in the EnvoyFilter hg-tls-&lt;protocol&gt;-&lt;port&gt;, which MERGE-patches the
 * gateway listener filter chain transport_socket (DownstreamTlsContext). The mTLS CA is read from the referenced
 * Secret (ca.crt preferred, tls.crt as fallback) and inlined as trusted_ca, because Istio SDS "-cacert" resources
 * only read ca.crt/cacert while console TLS certificate Secrets only carry tls.crt/tls.key. The CA Secret name is
 * kept in the EnvoyFilter annotation {@value #CA_SECRET_ANNOTATION_KEY} so GET can report it back. Re-PUT after
 * rotating the CA certificate to refresh the inlined content.</li>
 * </ul>
 *
 * <p>
 * Plain HTTP listeners (http-*) have no TLS semantics: GET reports defaults with an explanatory message and PUT
 * ignores tlsMinVersion/mtls for them, so a plain HTTP filter chain is never turned into a TLS one.
 * </p>
 */
@Slf4j
@RestController("ListenerTlsController")
@RequestMapping("/v1/listeners")
@Tag(name = "Listener TLS APIs")
public class ListenerTlsController {

    private static final Pattern LISTENER_KEY_PATTERN =
        Pattern.compile("^(https?)[-:](\\d{1,5})$", Pattern.CASE_INSENSITIVE);
    private static final Pattern CA_SECRET_NAME_PATTERN =
        Pattern.compile("^[a-z0-9]([-a-z0-9]*[a-z0-9])?(\\.[a-z0-9]([-a-z0-9]*[a-z0-9])?)*$");
    private static final int PORT_MAX = 65535;
    private static final int SECRET_NAME_MAX_LENGTH = 253;
    private static final String MESH_CONFIG_KEY = "mesh";
    private static final String HIGRESS_CONFIG_KEY = "higress";
    private static final String DOWNSTREAM_KEY = "downstream";
    private static final String IDLE_TIMEOUT_KEY = "idleTimeout";
    private static final String ROUTE_TIMEOUT_KEY = "routeTimeout";
    private static final int TIMEOUT_MAX_SECONDS = 86400;
    private static final int DEFAULT_IDLE_TIMEOUT_SECONDS = 180;
    private static final String MSE_INGRESS_GLOBAL_CONFIG_KEY = "mseIngressGlobalConfig";
    private static final String DEFAULT_CONFIG_KEY = "defaultConfig";
    private static final String DISABLE_ALPN_H2_KEY = "disableAlpnH2";
    private static final String ENABLE_H3_KEY = "enableH3";
    private static final String HSTS_HEADER_NAME = "Strict-Transport-Security";
    private static final String HSTS_HEADER_VALUE = "max-age=31536000; includeSubDomains";
    private static final String DEFAULT_TLS_MIN_VERSION = "TLSv1_2";
    private static final List<String> VALID_TLS_MIN_VERSIONS =
        Collections.unmodifiableList(Arrays.asList("TLS_AUTO", "TLSv1_0", "TLSv1_1", "TLSv1_2", "TLSv1_3"));
    private static final String ENVOY_FILTER_CRD_NAME =
        V1alpha3EnvoyFilter.PLURAL + "." + V1alpha3EnvoyFilter.API_GROUP;
    private static final String ENVOY_FILTER_NAME_PREFIX = "hg-tls-";
    private static final String CA_SECRET_ANNOTATION_KEY = "higress.io/mtls-ca-secret";
    private static final String GATEWAY_APP_LABEL_VALUE = "higress-gateway";
    private static final String TRANSPORT_SOCKET_NAME = "envoy.transport_sockets.tls";
    private static final String DOWNSTREAM_TLS_CONTEXT_TYPE =
        "type.googleapis.com/envoy.extensions.transport_sockets.tls.v3.DownstreamTlsContext";
    private static final String TRANSPORT_PROTOCOL_TLS = "tls";
    private static final String[] CA_CERT_SECRET_FIELDS = {"ca.crt", "cacert", "tls.crt", "cert"};
    private static final String[] RULE_TARGET_FIELDS = {"headers", "querys", "body"};

    private KubernetesClientService kubernetesClientService;

    private WasmPluginService wasmPluginService;

    private WasmPluginInstanceService wasmPluginInstanceService;

    @Resource
    public void setKubernetesClientService(KubernetesClientService kubernetesClientService) {
        this.kubernetesClientService = kubernetesClientService;
    }

    @Resource
    public void setWasmPluginService(WasmPluginService wasmPluginService) {
        this.wasmPluginService = wasmPluginService;
    }

    @Resource
    public void setWasmPluginInstanceService(WasmPluginInstanceService wasmPluginInstanceService) {
        this.wasmPluginInstanceService = wasmPluginInstanceService;
    }

    @GetMapping("/{key}/tls")
    @Operation(summary = "Get TLS-related settings of a listener: http2/http3/hsts (global), tlsMinVersion/mtls "
        + "(per-HTTPS-listener EnvoyFilter), plus writable/message/source")
    public ResponseEntity<Response<Map<String, Object>>> getTls(@PathVariable("key") String key) {
        ListenerKey listenerKey = parseListenerKey(key);
        return ResponseEntity.ok(Response.success(readTlsState(listenerKey)));
    }

    @PutMapping("/{key}/tls")
    @Operation(summary = "Update TLS-related settings of a listener. Accepts any subset of "
        + "{http2, http3, hsts, tlsMinVersion, mtls:{enabled, caSecret}}; only provided fields are changed")
    public ResponseEntity<Response<Map<String, Object>>> updateTls(@PathVariable("key") String key,
        @RequestBody Map<String, Object> body) {
        ListenerKey listenerKey = parseListenerKey(key);
        if (body == null) {
            throw new ValidationException("Request body is required.");
        }
        Boolean http2 = parseBooleanField(body, "http2");
        Boolean http3 = parseBooleanField(body, "http3");
        Boolean hsts = parseBooleanField(body, "hsts");
        String tlsMinVersion = parseTlsMinVersion(body.get("tlsMinVersion"));
        MtlsUpdate mtls = parseMtls(body.get("mtls"));
        boolean nothingToUpdate =
            http2 == null && http3 == null && hsts == null && tlsMinVersion == null && mtls == null;
        if (nothingToUpdate) {
            throw new ValidationException(
                "Nothing to update: provide at least one of http2, http3, hsts, tlsMinVersion, mtls.");
        }

        // Plan the TLS update first (read-only) so input validation errors surface before any write happens.
        // TLS settings only apply to HTTPS listeners; never patch a plain HTTP filter chain into a TLS one.
        TlsUpdatePlan tlsPlan = null;
        if ((tlsMinVersion != null || mtls != null) && listenerKey.https) {
            tlsPlan = planListenerTlsUpdate(listenerKey, tlsMinVersion, mtls);
        }

        List<String> errors = new ArrayList<>();
        if (http2 != null || http3 != null) {
            String error = updateProtocolConfig(http2, http3);
            if (error != null) {
                errors.add(error);
            }
        }
        if (hsts != null) {
            String error = updateHsts(hsts);
            if (error != null) {
                errors.add(error);
            }
        }
        if (tlsPlan != null) {
            String error = tlsPlan.error != null ? tlsPlan.error : writeListenerTls(listenerKey, tlsPlan);
            if (error != null) {
                errors.add(error);
            }
        }

        Map<String, Object> state = readTlsState(listenerKey);
        if (!errors.isEmpty()) {
            String existing = (String)state.get("message");
            String combined = String.join(" ", errors);
            state.put("message", StringUtils.isBlank(existing) ? combined : existing + " " + combined);
            state.put("writable", false);
        }
        return ResponseEntity.ok(Response.success(state));
    }

    @GetMapping("/connection-settings")
    @Operation(summary = "Get global connection timeout settings: idleTimeout (stream/connection idle, governs "
        + "WebSocket/SSE idle disconnect) and routeTimeout (0 = unlimited), from higress-config downstream")
    public ResponseEntity<Response<Map<String, Object>>> getConnectionSettings() {
        return ResponseEntity.ok(Response.success(readConnectionSettings()));
    }

    @PutMapping("/connection-settings")
    @Operation(summary = "Update global connection timeouts. Accepts any subset of {idleTimeout, routeTimeout} in "
        + "seconds; 0 = unlimited; max 86400. Applies to WebSocket/SSE/long-poll idle streams on all listeners")
    public ResponseEntity<Response<Map<String, Object>>> updateConnectionSettings(
        @RequestBody Map<String, Object> body) {
        if (body == null) {
            throw new ValidationException("Request body is required.");
        }
        Integer idleTimeout = parseTimeoutField(body, IDLE_TIMEOUT_KEY);
        Integer routeTimeout = parseTimeoutField(body, ROUTE_TIMEOUT_KEY);
        if (idleTimeout == null && routeTimeout == null) {
            throw new ValidationException("Nothing to update: provide at least one of idleTimeout, routeTimeout.");
        }
        String error = writeConnectionSettings(idleTimeout, routeTimeout);
        Map<String, Object> state = readConnectionSettings();
        if (error != null) {
            state.put("writable", false);
            state.put("message", error);
        }
        return ResponseEntity.ok(Response.success(state));
    }

    private Map<String, Object> readConnectionSettings() {
        Map<String, Object> state = new LinkedHashMap<>();
        state.put(IDLE_TIMEOUT_KEY, DEFAULT_IDLE_TIMEOUT_SECONDS);
        state.put(ROUTE_TIMEOUT_KEY, 0);
        boolean writable = true;
        String message = null;
        String source = null;
        V1ConfigMap configMap = null;
        try {
            configMap = kubernetesClientService.readConfigMap(KubernetesConstants.HIGRESS_CONFIG);
        } catch (ApiException e) {
            message = "Failed to read higress-config: " + apiErrorMessage(e);
        }
        if (configMap == null || MapUtils.isEmpty(configMap.getData())) {
            writable = false;
            if (message == null) {
                message = "higress-config ConfigMap is missing or empty.";
            }
        } else {
            source = KubernetesConstants.HIGRESS_CONFIG;
            Map<String, Object> higress = parseYamlMap(configMap.getData().get(HIGRESS_CONFIG_KEY));
            Map<String, Object> downstream = asMap(higress.get(DOWNSTREAM_KEY));
            if (downstream != null) {
                if (downstream.get(IDLE_TIMEOUT_KEY) instanceof Number) {
                    state.put(IDLE_TIMEOUT_KEY, ((Number)downstream.get(IDLE_TIMEOUT_KEY)).intValue());
                }
                if (downstream.get(ROUTE_TIMEOUT_KEY) instanceof Number) {
                    state.put(ROUTE_TIMEOUT_KEY, ((Number)downstream.get(ROUTE_TIMEOUT_KEY)).intValue());
                }
            }
        }
        state.put("writable", writable);
        state.put("message", message);
        state.put("source", source);
        state.put("note", "全局生效：idleTimeout 为流/连接空闲超时（WebSocket/SSE 静默超过该值即断开，0=不限）；"
            + "routeTimeout 为请求总时长（0=不限）。");
        return state;
    }

    private String writeConnectionSettings(Integer idleTimeout, Integer routeTimeout) {
        V1ConfigMap configMap;
        try {
            configMap = kubernetesClientService.readConfigMap(KubernetesConstants.HIGRESS_CONFIG);
        } catch (ApiException e) {
            return "Failed to read higress-config: " + apiErrorMessage(e);
        }
        if (configMap == null || MapUtils.isEmpty(configMap.getData())) {
            return "higress-config ConfigMap is missing or empty; connection timeouts cannot be updated.";
        }
        Map<String, String> data = configMap.getData();
        Map<String, Object> higress = parseYamlMap(data.get(HIGRESS_CONFIG_KEY));
        Map<String, Object> downstream = asMap(higress.get(DOWNSTREAM_KEY));
        if (downstream == null) {
            downstream = new LinkedHashMap<>();
            higress.put(DOWNSTREAM_KEY, downstream);
        }
        if (idleTimeout != null) {
            downstream.put(IDLE_TIMEOUT_KEY, idleTimeout);
        }
        if (routeTimeout != null) {
            downstream.put(ROUTE_TIMEOUT_KEY, routeTimeout);
        }
        data.put(HIGRESS_CONFIG_KEY, dumpYaml(higress));
        try {
            kubernetesClientService.replaceConfigMap(configMap);
        } catch (ApiException e) {
            return "Failed to update higress-config: " + apiErrorMessage(e);
        }
        return null;
    }

    private static Integer parseTimeoutField(Map<String, Object> body, String field) {
        Object value = body.get(field);
        if (value == null) {
            return null;
        }
        if (!(value instanceof Number)) {
            throw new ValidationException(field + " must be a number (seconds).");
        }
        int seconds = ((Number)value).intValue();
        if (seconds < 0 || seconds > TIMEOUT_MAX_SECONDS) {
            throw new ValidationException(field + " must be between 0 and " + TIMEOUT_MAX_SECONDS + " seconds.");
        }
        return seconds;
    }

    private Map<String, Object> readTlsState(ListenerKey listenerKey) {
        Map<String, Object> state = new LinkedHashMap<>();
        state.put("key", listenerKey.key);
        state.put("http2", true);
        state.put("http3", false);
        state.put("hsts", false);
        state.put("tlsMinVersion", DEFAULT_TLS_MIN_VERSION);
        Map<String, Object> mtls = new LinkedHashMap<>();
        mtls.put("enabled", false);
        mtls.put("caSecret", null);
        state.put("mtls", mtls);

        List<String> messages = new ArrayList<>();
        boolean writable = true;
        String source = null;

        V1ConfigMap configMap = null;
        try {
            configMap = kubernetesClientService.readConfigMap(KubernetesConstants.HIGRESS_CONFIG);
        } catch (ApiException e) {
            messages.add("Failed to read higress-config: " + apiErrorMessage(e));
        }
        if (configMap == null || MapUtils.isEmpty(configMap.getData())) {
            if (messages.isEmpty()) {
                messages.add("higress-config ConfigMap is missing or empty.");
            }
            writable = false;
        } else {
            source = KubernetesConstants.HIGRESS_CONFIG;
            Map<String, Object> mesh = parseYamlMap(configMap.getData().get(MESH_CONFIG_KEY));
            Map<String, Object> defaultConfig = asMap(mesh.get(DEFAULT_CONFIG_KEY));
            boolean disableAlpnH2 = defaultConfig != null && Boolean.TRUE.equals(defaultConfig.get(DISABLE_ALPN_H2_KEY));
            state.put("http2", !disableAlpnH2);
            Map<String, Object> mseIngressGlobalConfig =
                parseYamlMap(configMap.getData().get(MSE_INGRESS_GLOBAL_CONFIG_KEY));
            state.put("http3", Boolean.TRUE.equals(mseIngressGlobalConfig.get(ENABLE_H3_KEY)));
        }

        try {
            WasmPluginInstance instance = wasmPluginInstanceService.query(WasmPluginInstanceScope.GLOBAL, null,
                BuiltInPluginName.TRANSFORMER, false);
            if (instance != null && Boolean.TRUE.equals(instance.getEnabled())
                && containsHstsHeader(instance.getConfigurations())) {
                state.put("hsts", true);
            }
        } catch (Exception e) {
            log.warn("Failed to query the global transformer plugin instance.", e);
            messages.add("Failed to read the global transformer plugin instance: " + e.getMessage());
        }
        boolean transformerAvailable;
        try {
            transformerAvailable = wasmPluginService.query(BuiltInPluginName.TRANSFORMER, null) != null;
        } catch (Exception e) {
            log.warn("Failed to query the transformer plugin.", e);
            transformerAvailable = false;
        }
        if (!transformerAvailable) {
            writable = false;
            messages.add("The transformer plugin is not available; HSTS is read-only.");
        }

        if (listenerKey.https) {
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
                messages.add("EnvoyFilter CRD (" + ENVOY_FILTER_CRD_NAME
                    + ") is not installed; TLS settings are read-only.");
            } else {
                try {
                    V1alpha3EnvoyFilter filter = kubernetesClientService.readEnvoyFilter(listenerKey.envoyFilterName);
                    if (filter != null) {
                        applyEnvoyFilterState(filter, state);
                    }
                } catch (ApiException e) {
                    writable = false;
                    messages.add("Failed to read EnvoyFilter " + listenerKey.envoyFilterName + ": "
                        + apiErrorMessage(e));
                }
            }
        } else {
            messages.add("TLS settings are only applicable to HTTPS listeners; defaults are reported for this "
                + "HTTP listener.");
        }

        state.put("writable", writable);
        state.put("message", messages.isEmpty() ? null : String.join(" ", messages));
        state.put("source", source);
        return state;
    }

    /**
     * Extract tlsMinVersion and mtls from an EnvoyFilter created by this controller (or a compatible external one).
     */
    private static void applyEnvoyFilterState(V1alpha3EnvoyFilter filter, Map<String, Object> state) {
        V1alpha3EnvoyFilterSpec spec = filter.getSpec();
        if (spec == null || CollectionUtils.isEmpty(spec.getConfigPatches())) {
            return;
        }
        for (V1alpha3EnvoyConfigObjectPatch configPatch : spec.getConfigPatches()) {
            if (configPatch.getPatch() == null || MapUtils.isEmpty(configPatch.getPatch().getValue())) {
                continue;
            }
            Map<String, Object> transportSocket = asMap(configPatch.getPatch().getValue().get("transport_socket"));
            Map<String, Object> typedConfig = transportSocket == null ? null : asMap(transportSocket.get("typed_config"));
            if (typedConfig == null) {
                continue;
            }
            Map<String, Object> commonTlsContext = asMap(typedConfig.get("common_tls_context"));
            Map<String, Object> tlsParams = commonTlsContext == null ? null : asMap(commonTlsContext.get("tls_params"));
            if (tlsParams != null && tlsParams.get("tls_minimum_protocol_version") instanceof String) {
                String version = (String)tlsParams.get("tls_minimum_protocol_version");
                if (VALID_TLS_MIN_VERSIONS.contains(version)) {
                    state.put("tlsMinVersion", version);
                }
            }
            boolean requireClientCertificate = Boolean.TRUE.equals(typedConfig.get("require_client_certificate"));
            String caSecret = filter.getMetadata() == null ? null
                : KubernetesUtil.getAnnotation(filter.getMetadata(), CA_SECRET_ANNOTATION_KEY);
            if (StringUtils.isBlank(caSecret) && commonTlsContext != null) {
                // Fall back to an SDS-style CA reference if the filter was created externally.
                Map<String, Object> sdsConfig = asMap(commonTlsContext.get("validation_context_sds_secret_config"));
                String resourceName = sdsConfig == null ? null : str(sdsConfig.get("name"));
                if (StringUtils.isNotBlank(resourceName)) {
                    caSecret = StringUtils.removeStart(resourceName, "kubernetes://");
                    caSecret = StringUtils.removeEnd(caSecret, "-cacert");
                }
            }
            @SuppressWarnings("unchecked")
            Map<String, Object> mtls = (Map<String, Object>)state.get("mtls");
            mtls.put("enabled", requireClientCertificate);
            mtls.put("caSecret", StringUtils.trimToNull(caSecret));
            return;
        }
    }

    /**
     * Update http2/http3 in the higress-config ConfigMap. Returns an error message, or null on success.
     */
    private String updateProtocolConfig(Boolean http2, Boolean http3) {
        V1ConfigMap configMap;
        try {
            configMap = kubernetesClientService.readConfigMap(KubernetesConstants.HIGRESS_CONFIG);
        } catch (ApiException e) {
            return "Failed to read higress-config: " + apiErrorMessage(e);
        }
        if (configMap == null || MapUtils.isEmpty(configMap.getData())) {
            return "higress-config ConfigMap is missing or empty; HTTP/2 and HTTP/3 settings cannot be updated.";
        }
        Map<String, String> data = configMap.getData();
        if (http2 != null) {
            Map<String, Object> mesh = parseYamlMap(data.get(MESH_CONFIG_KEY));
            Map<String, Object> defaultConfig = asMap(mesh.get(DEFAULT_CONFIG_KEY));
            if (defaultConfig == null) {
                defaultConfig = new LinkedHashMap<>();
                mesh.put(DEFAULT_CONFIG_KEY, defaultConfig);
            }
            defaultConfig.put(DISABLE_ALPN_H2_KEY, !http2);
            data.put(MESH_CONFIG_KEY, dumpYaml(mesh));
        }
        if (http3 != null) {
            Map<String, Object> mseIngressGlobalConfig = parseYamlMap(data.get(MSE_INGRESS_GLOBAL_CONFIG_KEY));
            mseIngressGlobalConfig.put(ENABLE_H3_KEY, http3);
            data.put(MSE_INGRESS_GLOBAL_CONFIG_KEY, dumpYaml(mseIngressGlobalConfig));
        }
        try {
            kubernetesClientService.replaceConfigMap(configMap);
        } catch (ApiException e) {
            return "Failed to update higress-config: " + apiErrorMessage(e);
        }
        return null;
    }

    /**
     * Add/remove the HSTS response header in the global transformer plugin instance, following the real transformer
     * configuration structure: respRules[].operate + headers[{key, value}]. Returns an error message, or null on
     * success.
     */
    private String updateHsts(boolean enable) {
        try {
            if (wasmPluginService.query(BuiltInPluginName.TRANSFORMER, null) == null) {
                return "The transformer plugin is not available; HSTS cannot be configured.";
            }
            WasmPluginInstance instance = wasmPluginInstanceService.query(WasmPluginInstanceScope.GLOBAL, null,
                BuiltInPluginName.TRANSFORMER, false);
            if (enable) {
                if (instance == null) {
                    instance = wasmPluginInstanceService.createEmptyInstance(BuiltInPluginName.TRANSFORMER);
                    instance.setGlobalTarget();
                }
                instance.setEnabled(true);
                Map<String, Object> configurations = instance.getConfigurations() == null ? new LinkedHashMap<>()
                    : new LinkedHashMap<>(instance.getConfigurations());
                List<Object> respRules = copyRules(asList(configurations.get("respRules")));
                stripHstsHeaders(respRules);
                addHstsRule(respRules);
                configurations.put("respRules", respRules);
                instance.setConfigurations(configurations);
                wasmPluginInstanceService.addOrUpdate(instance);
            } else {
                if (instance == null || MapUtils.isEmpty(instance.getConfigurations())) {
                    return null;
                }
                Map<String, Object> configurations = new LinkedHashMap<>(instance.getConfigurations());
                List<Object> respRules = copyRules(asList(configurations.get("respRules")));
                if (!stripHstsHeaders(respRules)) {
                    return null;
                }
                if (respRules.isEmpty()) {
                    configurations.remove("respRules");
                } else {
                    configurations.put("respRules", respRules);
                }
                if (asList(configurations.get("reqRules")).isEmpty()) {
                    configurations.remove("reqRules");
                }
                if (configurations.isEmpty()) {
                    // The instance only carried HSTS; remove it entirely instead of leaving an empty enabled rule.
                    wasmPluginInstanceService.delete(WasmPluginInstanceScope.GLOBAL, null,
                        BuiltInPluginName.TRANSFORMER);
                } else {
                    instance.setConfigurations(configurations);
                    wasmPluginInstanceService.addOrUpdate(instance);
                }
            }
            return null;
        } catch (Exception e) {
            log.warn("Failed to update HSTS in the global transformer plugin instance.", e);
            return "Failed to update the global transformer plugin instance: " + e.getMessage();
        }
    }

    private static boolean containsHstsHeader(Map<String, Object> configurations) {
        if (MapUtils.isEmpty(configurations)) {
            return false;
        }
        for (Object ruleObject : asList(configurations.get("respRules"))) {
            Map<String, Object> rule = asMap(ruleObject);
            if (rule == null || "remove".equalsIgnoreCase(str(rule.get("operate")))) {
                continue;
            }
            for (Object headerObject : asList(rule.get("headers"))) {
                Map<String, Object> header = asMap(headerObject);
                if (header == null) {
                    continue;
                }
                if (isHstsKey(header.get("key")) || isHstsKey(header.get("newKey")) || isHstsKey(header.get("toKey"))) {
                    return true;
                }
            }
        }
        return false;
    }

    /**
     * Remove every rule entry that touches the HSTS header (add/replace/append/remove/dedupe by key, rename by
     * oldKey/newKey, map by fromKey/toKey). Rules left without headers are dropped unless they still carry querys/body
     * targets. Returns whether anything was removed.
     */
    private static boolean stripHstsHeaders(List<Object> rules) {
        boolean changed = false;
        Iterator<Object> ruleIterator = rules.iterator();
        while (ruleIterator.hasNext()) {
            Map<String, Object> rule = asMap(ruleIterator.next());
            if (rule == null) {
                continue;
            }
            List<Object> headers = asList(rule.get("headers"));
            if (headers.isEmpty()) {
                continue;
            }
            String operate = StringUtils.lowerCase(str(rule.get("operate")));
            List<Object> kept = new ArrayList<>();
            for (Object headerObject : headers) {
                Map<String, Object> header = asMap(headerObject);
                if (header != null && matchesHsts(operate, header)) {
                    changed = true;
                    continue;
                }
                kept.add(headerObject);
            }
            if (kept.size() == headers.size()) {
                continue;
            }
            if (kept.isEmpty() && !rule.containsKey("querys") && !rule.containsKey("body")) {
                ruleIterator.remove();
            } else if (kept.isEmpty()) {
                rule.remove("headers");
            } else {
                rule.put("headers", kept);
            }
        }
        return changed;
    }

    private static boolean matchesHsts(String operate, Map<String, Object> header) {
        if ("rename".equals(operate)) {
            return isHstsKey(header.get("oldKey")) || isHstsKey(header.get("newKey"));
        }
        if ("map".equals(operate)) {
            return isHstsKey(header.get("fromKey")) || isHstsKey(header.get("toKey"));
        }
        return isHstsKey(header.get("key"));
    }

    private static boolean isHstsKey(Object value) {
        return value instanceof String && HSTS_HEADER_NAME.equalsIgnoreCase((String)value);
    }

    private static void addHstsRule(List<Object> respRules) {
        Map<String, Object> hstsHeader = new LinkedHashMap<>();
        hstsHeader.put("key", HSTS_HEADER_NAME);
        hstsHeader.put("value", HSTS_HEADER_VALUE);
        for (Object ruleObject : respRules) {
            Map<String, Object> rule = asMap(ruleObject);
            if (rule == null || !"add".equalsIgnoreCase(str(rule.get("operate")))) {
                continue;
            }
            List<Object> headers = asList(rule.get("headers"));
            headers.add(hstsHeader);
            rule.put("headers", headers);
            return;
        }
        Map<String, Object> rule = new LinkedHashMap<>();
        rule.put("operate", "add");
        List<Object> headers = new ArrayList<>();
        headers.add(hstsHeader);
        rule.put("headers", headers);
        respRules.add(rule);
    }

    /**
     * Copy rules so in-place edits never touch maps/lists possibly shared with the queried CR model.
     */
    private static List<Object> copyRules(List<Object> rules) {
        List<Object> copy = new ArrayList<>();
        for (Object ruleObject : rules) {
            Map<String, Object> rule = asMap(ruleObject);
            if (rule == null) {
                copy.add(ruleObject);
                continue;
            }
            Map<String, Object> ruleCopy = new LinkedHashMap<>(rule);
            for (String field : RULE_TARGET_FIELDS) {
                if (ruleCopy.containsKey(field)) {
                    ruleCopy.put(field, asList(ruleCopy.get(field)));
                }
            }
            copy.add(ruleCopy);
        }
        return copy;
    }

    /**
     * Read-only planning phase of the EnvoyFilter update: checks the CRD, loads the current filter, merges the
     * partial request into the effective desired state and validates the CA secret. Input problems throw
     * ValidationException (400); cluster problems are reported as a plan error so the PUT degrades gracefully
     * instead of returning a 500.
     */
    private TlsUpdatePlan planListenerTlsUpdate(ListenerKey listenerKey, String tlsMinVersion, MtlsUpdate mtls) {
        TlsUpdatePlan plan = new TlsUpdatePlan();
        try {
            V1CustomResourceDefinition crd =
                kubernetesClientService.readCustomResourceDefinition(ENVOY_FILTER_CRD_NAME);
            if (crd == null) {
                plan.error = "EnvoyFilter CRD (" + ENVOY_FILTER_CRD_NAME + ") is not installed; TLS settings cannot "
                    + "be updated.";
                return plan;
            }
        } catch (ApiException e) {
            plan.error = "Failed to check the EnvoyFilter CRD: " + apiErrorMessage(e);
            return plan;
        }

        try {
            plan.existing = kubernetesClientService.readEnvoyFilter(listenerKey.envoyFilterName);
        } catch (ApiException e) {
            plan.error = "Failed to read EnvoyFilter " + listenerKey.envoyFilterName + ": " + apiErrorMessage(e);
            return plan;
        }

        // Baseline: current filter state (or defaults), overlaid with the requested partial update.
        Map<String, Object> baseline = new LinkedHashMap<>();
        baseline.put("tlsMinVersion", DEFAULT_TLS_MIN_VERSION);
        Map<String, Object> baselineMtls = new LinkedHashMap<>();
        baselineMtls.put("enabled", false);
        baselineMtls.put("caSecret", null);
        baseline.put("mtls", baselineMtls);
        if (plan.existing != null) {
            applyEnvoyFilterState(plan.existing, baseline);
        }
        String effectiveMinVersion = tlsMinVersion != null ? tlsMinVersion : (String)baseline.get("tlsMinVersion");
        if (mtls != null) {
            plan.mtlsEnabled = mtls.enabled;
            plan.caSecret = mtls.enabled
                ? StringUtils.defaultIfBlank(mtls.caSecret, (String)baselineMtls.get("caSecret")) : null;
        } else {
            plan.mtlsEnabled = Boolean.TRUE.equals(baselineMtls.get("enabled"));
            plan.caSecret = (String)baselineMtls.get("caSecret");
        }
        if (plan.mtlsEnabled && StringUtils.isBlank(plan.caSecret)) {
            throw new ValidationException("mtls.caSecret is required when mTLS is enabled.");
        }
        if (plan.mtlsEnabled && (plan.caSecret.length() > SECRET_NAME_MAX_LENGTH
            || !CA_SECRET_NAME_PATTERN.matcher(plan.caSecret).matches())) {
            throw new ValidationException("Invalid CA secret name: " + plan.caSecret);
        }

        String caPem = null;
        if (plan.mtlsEnabled) {
            V1Secret secret;
            try {
                secret = kubernetesClientService.readSecret(plan.caSecret);
            } catch (ApiException e) {
                plan.error = "Failed to read CA secret " + plan.caSecret + ": " + apiErrorMessage(e);
                return plan;
            }
            if (secret == null || MapUtils.isEmpty(secret.getData())) {
                throw new ValidationException("CA secret not found: " + plan.caSecret);
            }
            caPem = extractCaPem(secret.getData());
            if (caPem == null) {
                throw new ValidationException("CA secret " + plan.caSecret
                    + " contains no certificate (expected one of ca.crt, cacert, tls.crt, cert).");
            }
        }
        plan.spec = buildTlsEnvoyFilterSpec(listenerKey.port, effectiveMinVersion, plan.mtlsEnabled, caPem);
        return plan;
    }

    /**
     * Create/replace the EnvoyFilter hg-tls-&lt;protocol&gt;-&lt;port&gt; from a validated plan. Returns an error
     * message, or null on success.
     */
    private String writeListenerTls(ListenerKey listenerKey, TlsUpdatePlan plan) {
        try {
            if (plan.existing == null) {
                V1alpha3EnvoyFilter filter = new V1alpha3EnvoyFilter();
                V1ObjectMeta metadata = new V1ObjectMeta();
                metadata.setName(listenerKey.envoyFilterName);
                filter.setMetadata(metadata);
                filter.setSpec(plan.spec);
                if (plan.mtlsEnabled) {
                    KubernetesUtil.setAnnotation(metadata, CA_SECRET_ANNOTATION_KEY, plan.caSecret);
                }
                kubernetesClientService.createEnvoyFilter(filter);
            } else {
                plan.existing.setSpec(plan.spec);
                if (plan.mtlsEnabled) {
                    KubernetesUtil.setAnnotation(plan.existing.getMetadata(), CA_SECRET_ANNOTATION_KEY, plan.caSecret);
                } else {
                    removeAnnotation(plan.existing.getMetadata(), CA_SECRET_ANNOTATION_KEY);
                }
                kubernetesClientService.replaceEnvoyFilter(plan.existing);
            }
        } catch (ApiException e) {
            if (e.getCode() == HttpStatus.NOT_FOUND) {
                return "EnvoyFilter CRD (" + ENVOY_FILTER_CRD_NAME + ") is not installed; TLS settings cannot be "
                    + "updated.";
            }
            return "Failed to write EnvoyFilter " + listenerKey.envoyFilterName + ": " + apiErrorMessage(e);
        }
        return null;
    }

    /**
     * Build the standard EnvoyFilter patch for a gateway listener filter chain: MERGE the transport_socket so the
     * Istio-generated server certificate SDS config is preserved while tls_params / downstream mTLS are applied.
     */
    private static V1alpha3EnvoyFilterSpec buildTlsEnvoyFilterSpec(int port, String tlsMinVersion, boolean mtlsEnabled,
        String caPem) {
        V1alpha3EnvoyFilterSpec spec = new V1alpha3EnvoyFilterSpec();
        V1alpha3WorkloadSelector workloadSelector = new V1alpha3WorkloadSelector();
        workloadSelector.setLabels(Collections.singletonMap("app", GATEWAY_APP_LABEL_VALUE));
        spec.setWorkloadSelector(workloadSelector);

        V1alpha3EnvoyConfigObjectPatch configPatch = new V1alpha3EnvoyConfigObjectPatch();
        configPatch.setApplyTo(ApplyTo.FILTER_CHAIN);
        V1alpha3EnvoyConfigObjectMatch match = new V1alpha3EnvoyConfigObjectMatch();
        match.setContext(PatchContext.GATEWAY);
        V1alpha3ListenerMatch listenerMatch = new V1alpha3ListenerMatch();
        listenerMatch.setPortNumber(port);
        V1alpha3FilterChainMatch filterChainMatch = new V1alpha3FilterChainMatch();
        filterChainMatch.setTransportProtocol(TRANSPORT_PROTOCOL_TLS);
        listenerMatch.setFilterChain(filterChainMatch);
        match.setListener(listenerMatch);
        configPatch.setMatch(match);

        Map<String, Object> tlsParams = new LinkedHashMap<>();
        tlsParams.put("tls_minimum_protocol_version", tlsMinVersion);
        Map<String, Object> commonTlsContext = new LinkedHashMap<>();
        commonTlsContext.put("tls_params", tlsParams);
        Map<String, Object> typedConfig = new LinkedHashMap<>();
        typedConfig.put("@type", DOWNSTREAM_TLS_CONTEXT_TYPE);
        if (mtlsEnabled) {
            typedConfig.put("require_client_certificate", true);
            Map<String, Object> trustedCa = new LinkedHashMap<>();
            trustedCa.put("inline_string", caPem);
            Map<String, Object> validationContext = new LinkedHashMap<>();
            validationContext.put("trusted_ca", trustedCa);
            commonTlsContext.put("validation_context", validationContext);
        }
        typedConfig.put("common_tls_context", commonTlsContext);
        Map<String, Object> transportSocket = new LinkedHashMap<>();
        transportSocket.put("name", TRANSPORT_SOCKET_NAME);
        transportSocket.put("typed_config", typedConfig);
        Map<String, Object> patchValue = new LinkedHashMap<>();
        patchValue.put("transport_socket", transportSocket);

        V1alpha3Patch patch = new V1alpha3Patch();
        // Fully qualified to avoid clashing with the Swagger @Operation annotation imported above.
        patch.setOperation(com.alibaba.higress.sdk.service.kubernetes.crd.istio.Operation.MERGE);
        patch.setValue(patchValue);
        configPatch.setPatch(patch);
        spec.setConfigPatches(Collections.singletonList(configPatch));
        return spec;
    }

    /**
     * Extract the CA PEM from Secret data, preferring dedicated CA fields and falling back to the certificate itself
     * (console TLS certificate Secrets only carry tls.crt/tls.key).
     */
    private static String extractCaPem(Map<String, byte[]> data) {
        for (String field : CA_CERT_SECRET_FIELDS) {
            byte[] value = data.get(field);
            if (value != null && value.length > 0) {
                return new String(value, StandardCharsets.UTF_8);
            }
        }
        return null;
    }

    private static void removeAnnotation(V1ObjectMeta metadata, String key) {
        if (metadata == null || metadata.getAnnotations() == null) {
            return;
        }
        Map<String, String> annotations = metadata.getAnnotations();
        if (!(annotations instanceof HashMap)) {
            annotations = new HashMap<>(annotations);
            metadata.setAnnotations(annotations);
        }
        annotations.remove(key);
    }

    private static ListenerKey parseListenerKey(String key) {
        String trimmed = StringUtils.trimToNull(key);
        if (trimmed == null) {
            throw new ValidationException("Listener key is required.");
        }
        Matcher matcher = LISTENER_KEY_PATTERN.matcher(trimmed);
        if (!matcher.matches()) {
            throw new ValidationException(
                "Invalid listener key: " + key + ". Expected protocol-port or protocol:port, e.g. https-443.");
        }
        boolean https = "https".equalsIgnoreCase(matcher.group(1));
        int port = Integer.parseInt(matcher.group(2));
        if (port < 1 || port > PORT_MAX) {
            throw new ValidationException("Invalid port in listener key: " + key);
        }
        String protocol = https ? "https" : "http";
        return new ListenerKey(trimmed, https, port, ENVOY_FILTER_NAME_PREFIX + protocol + "-" + port);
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

    private static String parseTlsMinVersion(Object raw) {
        if (raw == null) {
            return null;
        }
        if (!(raw instanceof String) || !VALID_TLS_MIN_VERSIONS.contains(raw)) {
            throw new ValidationException("tlsMinVersion must be one of " + VALID_TLS_MIN_VERSIONS + ".");
        }
        return (String)raw;
    }

    @SuppressWarnings("unchecked")
    private static MtlsUpdate parseMtls(Object raw) {
        if (raw == null) {
            return null;
        }
        if (!(raw instanceof Map)) {
            throw new ValidationException("mtls must be an object with enabled and caSecret.");
        }
        Map<String, Object> mtls = (Map<String, Object>)raw;
        Object enabled = mtls.get("enabled");
        if (enabled != null && !(enabled instanceof Boolean)) {
            throw new ValidationException("mtls.enabled must be a boolean.");
        }
        Object caSecret = mtls.get("caSecret");
        if (caSecret != null && !(caSecret instanceof String)) {
            throw new ValidationException("mtls.caSecret must be a string.");
        }
        return new MtlsUpdate(Boolean.TRUE.equals(enabled), StringUtils.trimToNull((String)caSecret));
    }

    @SuppressWarnings("unchecked")
    private static Map<String, Object> parseYamlMap(String yaml) {
        if (StringUtils.isBlank(yaml)) {
            return new LinkedHashMap<>();
        }
        try {
            Object loaded = new Yaml(new SafeConstructor()).load(yaml);
            if (loaded instanceof Map) {
                return (Map<String, Object>)loaded;
            }
        } catch (Exception e) {
            log.warn("Failed to parse higress-config YAML content: {}", e.getMessage());
        }
        return new LinkedHashMap<>();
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

    private static String dumpYaml(Map<String, Object> map) {
        DumperOptions options = new DumperOptions();
        options.setDefaultFlowStyle(DumperOptions.FlowStyle.BLOCK);
        return new Yaml(options).dumpAsMap(map);
    }

    private static String str(Object value) {
        return value == null ? "" : String.valueOf(value);
    }

    private static String apiErrorMessage(ApiException e) {
        String body = e.getResponseBody();
        return "K8s API error " + e.getCode()
            + (StringUtils.isNotBlank(body) ? ": " + StringUtils.abbreviate(body, 300) : "");
    }

    private static final class ListenerKey {

        private final String key;
        private final boolean https;
        private final int port;
        private final String envoyFilterName;

        private ListenerKey(String key, boolean https, int port, String envoyFilterName) {
            this.key = key;
            this.https = https;
            this.port = port;
            this.envoyFilterName = envoyFilterName;
        }
    }

    private static final class MtlsUpdate {

        private final boolean enabled;
        private final String caSecret;

        private MtlsUpdate(boolean enabled, String caSecret) {
            this.enabled = enabled;
            this.caSecret = caSecret;
        }
    }

    private static final class TlsUpdatePlan {

        private String error;
        private V1alpha3EnvoyFilter existing;
        private V1alpha3EnvoyFilterSpec spec;
        private boolean mtlsEnabled;
        private String caSecret;
    }
}
