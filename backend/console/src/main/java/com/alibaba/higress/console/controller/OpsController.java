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

import java.util.ArrayList;
import java.util.Comparator;
import java.util.LinkedHashMap;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Map;
import java.util.Set;

import javax.annotation.Resource;

import org.apache.commons.collections4.CollectionUtils;
import org.apache.commons.lang3.StringUtils;
import org.springframework.http.ResponseEntity;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.RequestBody;
import org.springframework.web.bind.annotation.RequestMapping;
import org.springframework.web.bind.annotation.RestController;
import org.yaml.snakeyaml.Yaml;
import org.yaml.snakeyaml.constructor.SafeConstructor;

import com.alibaba.higress.console.controller.dto.Response;
import com.alibaba.higress.sdk.constant.HigressConstants;
import com.alibaba.higress.sdk.constant.KubernetesConstants;
import com.alibaba.higress.sdk.exception.BusinessException;
import com.alibaba.higress.sdk.exception.ValidationException;
import com.alibaba.higress.sdk.service.kubernetes.KubernetesClientService;
import com.alibaba.higress.sdk.service.kubernetes.crd.mcp.V1McpBridge;
import com.alibaba.higress.sdk.service.kubernetes.crd.wasm.V1alpha1WasmPlugin;
import com.fasterxml.jackson.databind.ObjectMapper;

import io.kubernetes.client.openapi.ApiException;
import io.kubernetes.client.openapi.models.V1Ingress;
import io.kubernetes.client.openapi.models.V1IngressTLS;
import io.kubernetes.client.openapi.models.V1ObjectMeta;
import io.kubernetes.client.openapi.models.V1Secret;
import io.swagger.v3.oas.annotations.Operation;
import io.swagger.v3.oas.annotations.tags.Tag;

/**
 * Infrastructure-as-Code APIs. Export produces a multi-document YAML bundle of the console-managed configuration
 * (McpBridge, WasmPlugin, referenced TLS certificate Secrets and Ingresses). Import validates the bundle and applies
 * each resource with create-or-replace semantics, reporting per-resource success/failure details.
 *
 * Security note: TLS private keys (tls.key) are never exported. When importing a Secret that already exists, the
 * live private key is preserved; creating a brand-new TLS Secret without a key fails with an explicit reason.
 */
@RestController("OpsController")
@RequestMapping("/v1/ops")
@Tag(name = "Ops APIs")
public class OpsController {

    private static final int MAX_BUNDLE_LENGTH = 5 * 1024 * 1024;
    private static final String INGRESS_API_VERSION = "networking.k8s.io/v1";
    private static final String KIND_INGRESS = "Ingress";
    private static final String KIND_SECRET = "Secret";
    private static final String KIND_MCP_BRIDGE = V1McpBridge.KIND;
    private static final String KIND_WASM_PLUGIN = V1alpha1WasmPlugin.KIND;
    private static final ObjectMapper JSON_MAPPER = new ObjectMapper();

    private KubernetesClientService kubernetesClientService;

    @Resource
    public void setKubernetesClientService(KubernetesClientService kubernetesClientService) {
        this.kubernetesClientService = kubernetesClientService;
    }

    @GetMapping("/export")
    @Operation(summary = "Export console-managed configuration as a multi-document YAML bundle")
    public ResponseEntity<Response<String>> export() {
        List<V1Ingress> ingresses;
        try {
            ingresses = kubernetesClientService.listIngress();
        } catch (ApiException e) {
            throw new BusinessException("Failed to list ingresses for export.", e);
        }

        StringBuilder bundle = new StringBuilder();

        List<V1McpBridge> mcpBridges = kubernetesClientService.listMcpBridge();
        if (mcpBridges != null) {
            for (V1McpBridge mcpBridge : mcpBridges) {
                if (mcpBridge == null) {
                    continue;
                }
                mcpBridge.setApiVersion(V1McpBridge.API_GROUP + "/" + V1McpBridge.VERSION);
                mcpBridge.setKind(V1McpBridge.KIND);
                cleanMetadata(mcpBridge.getMetadata());
                appendDocument(bundle, kubernetesClientService.saveToYaml(mcpBridge));
            }
        }

        List<V1alpha1WasmPlugin> wasmPlugins;
        try {
            wasmPlugins = kubernetesClientService.listWasmPlugin();
        } catch (ApiException e) {
            throw new BusinessException("Failed to list wasm plugins for export.", e);
        }
        if (wasmPlugins != null) {
            for (V1alpha1WasmPlugin plugin : wasmPlugins) {
                if (plugin == null) {
                    continue;
                }
                plugin.setApiVersion(V1alpha1WasmPlugin.API_GROUP + "/" + V1alpha1WasmPlugin.VERSION);
                plugin.setKind(V1alpha1WasmPlugin.KIND);
                cleanMetadata(plugin.getMetadata());
                appendDocument(bundle, kubernetesClientService.saveToYaml(plugin));
            }
        }

        for (String secretName : collectTlsSecretNames(ingresses)) {
            V1Secret secret;
            try {
                secret = kubernetesClientService.readSecret(secretName);
            } catch (ApiException e) {
                throw new BusinessException("Failed to read TLS secret " + secretName + " for export.", e);
            }
            if (secret == null) {
                continue;
            }
            appendDocument(bundle, kubernetesClientService.saveToYaml(buildExportSecret(secret)));
        }

        if (ingresses != null) {
            for (V1Ingress ingress : ingresses) {
                if (ingress == null || ingress.getMetadata() == null
                    || StringUtils.endsWith(ingress.getMetadata().getName(),
                        HigressConstants.INTERNAL_RESOURCE_NAME_SUFFIX)) {
                    continue;
                }
                ingress.setApiVersion(INGRESS_API_VERSION);
                ingress.setKind(KIND_INGRESS);
                ingress.setStatus(null);
                cleanMetadata(ingress.getMetadata());
                appendDocument(bundle, kubernetesClientService.saveToYaml(ingress));
            }
        }

        return ResponseEntity.ok(Response.success(bundle.toString()));
    }

    @PostMapping("/import")
    @Operation(summary = "Validate a YAML bundle and apply each resource (create or replace)")
    public ResponseEntity<Response<Map<String, Object>>> importBundle(@RequestBody Map<String, Object> body) {
        Object rawBundle = body == null ? null : body.get("bundle");
        if (!(rawBundle instanceof String) || StringUtils.isBlank((String)rawBundle)) {
            throw new ValidationException("bundle is required and must be a non-empty YAML string.");
        }
        String bundle = (String)rawBundle;
        if (bundle.length() > MAX_BUNDLE_LENGTH) {
            throw new ValidationException("bundle is too large (max 5MB).");
        }
        List<Map<String, Object>> documents = parseBundle(bundle);
        if (documents.isEmpty()) {
            throw new ValidationException("bundle contains no YAML documents.");
        }

        List<Map<String, Object>> failed = new ArrayList<>();
        List<Map<String, Object>> applicable = new ArrayList<>();
        for (Map<String, Object> document : documents) {
            String kind = str(document.get("kind"));
            String name = metadataName(document);
            if (StringUtils.isBlank(kind) || StringUtils.isBlank(name)) {
                failed.add(failure(kind, name, "Document must define kind and metadata.name."));
                continue;
            }
            if (kindPriority(kind) < 0) {
                failed.add(failure(kind, name,
                    "Unsupported kind: " + kind + ". Supported kinds: McpBridge, Secret, WasmPlugin, Ingress."));
                continue;
            }
            applicable.add(document);
        }
        // Apply dependencies first: McpBridge -> Secret -> WasmPlugin -> Ingress. List.sort is stable.
        applicable.sort(Comparator.comparingInt(d -> kindPriority(str(d.get("kind")))));

        int success = 0;
        for (Map<String, Object> document : applicable) {
            String kind = str(document.get("kind"));
            String name = metadataName(document);
            try {
                applyDocument(kind, name, document);
                success++;
            } catch (Exception e) {
                failed.add(failure(kind, name, errorMessage(e)));
            }
        }

        Map<String, Object> data = new LinkedHashMap<>();
        data.put("total", documents.size());
        data.put("success", success);
        data.put("failed", failed);
        return ResponseEntity.ok(Response.success(data));
    }

    private void applyDocument(String kind, String name, Map<String, Object> document) throws ApiException {
        switch (kind) {
            case KIND_MCP_BRIDGE:
                applyMcpBridge(name, document);
                break;
            case KIND_SECRET:
                applySecret(name, document);
                break;
            case KIND_WASM_PLUGIN:
                applyWasmPlugin(name, document);
                break;
            case KIND_INGRESS:
                applyIngress(name, document);
                break;
            default:
                throw new ValidationException("Unsupported kind: " + kind);
        }
    }

    private void applyIngress(String name, Map<String, Object> document) throws ApiException {
        if (name.endsWith(HigressConstants.INTERNAL_RESOURCE_NAME_SUFFIX)) {
            throw new ValidationException("Importing internal resource " + name + " is not allowed.");
        }
        prepareMetadata(document);
        V1Ingress ingress = kubernetesClientService.loadFromJson(toJson(document), V1Ingress.class);
        V1Ingress existing = kubernetesClientService.readIngress(name);
        if (existing != null && existing.getMetadata() != null) {
            ingress.getMetadata().setResourceVersion(existing.getMetadata().getResourceVersion());
            ingress.getMetadata().setNamespace(existing.getMetadata().getNamespace());
            kubernetesClientService.replaceIngress(ingress);
        } else {
            ingress.getMetadata().setNamespace(null);
            kubernetesClientService.createIngress(ingress);
        }
    }

    private void applyMcpBridge(String name, Map<String, Object> document) throws ApiException {
        prepareMetadata(document);
        V1McpBridge mcpBridge = kubernetesClientService.loadFromJson(toJson(document), V1McpBridge.class);
        V1McpBridge existing = kubernetesClientService.readMcpBridge(name);
        if (existing != null && existing.getMetadata() != null) {
            mcpBridge.getMetadata().setResourceVersion(existing.getMetadata().getResourceVersion());
            mcpBridge.getMetadata().setNamespace(existing.getMetadata().getNamespace());
            kubernetesClientService.replaceMcpBridge(mcpBridge);
        } else {
            mcpBridge.getMetadata().setNamespace(null);
            kubernetesClientService.createMcpBridge(mcpBridge);
        }
    }

    private void applyWasmPlugin(String name, Map<String, Object> document) throws ApiException {
        prepareMetadata(document);
        V1alpha1WasmPlugin plugin = kubernetesClientService.loadFromJson(toJson(document), V1alpha1WasmPlugin.class);
        V1alpha1WasmPlugin existing = kubernetesClientService.readWasmPlugin(name);
        if (existing != null && existing.getMetadata() != null) {
            plugin.getMetadata().setResourceVersion(existing.getMetadata().getResourceVersion());
            plugin.getMetadata().setNamespace(existing.getMetadata().getNamespace());
            kubernetesClientService.replaceWasmPlugin(plugin);
        } else {
            plugin.getMetadata().setNamespace(null);
            kubernetesClientService.createWasmPlugin(plugin);
        }
    }

    private void applySecret(String name, Map<String, Object> document) throws ApiException {
        prepareMetadata(document);
        V1Secret secret = kubernetesClientService.loadFromJson(toJson(document), V1Secret.class);
        Map<String, byte[]> data = secret.getData() != null ? secret.getData() : new LinkedHashMap<>();
        boolean hasKey = data.containsKey(KubernetesConstants.SECRET_TLS_KEY_FIELD)
            || (secret.getStringData() != null
                && secret.getStringData().containsKey(KubernetesConstants.SECRET_TLS_KEY_FIELD));
        V1Secret existing = kubernetesClientService.readSecret(name);
        if (existing != null && existing.getMetadata() != null) {
            // The bundle never contains private keys; keep the live one when updating an existing secret.
            if (!hasKey && existing.getData() != null
                && existing.getData().get(KubernetesConstants.SECRET_TLS_KEY_FIELD) != null) {
                data.put(KubernetesConstants.SECRET_TLS_KEY_FIELD,
                    existing.getData().get(KubernetesConstants.SECRET_TLS_KEY_FIELD));
            }
            secret.setData(data);
            secret.getMetadata().setResourceVersion(existing.getMetadata().getResourceVersion());
            secret.getMetadata().setNamespace(existing.getMetadata().getNamespace());
            kubernetesClientService.replaceSecret(secret);
        } else {
            if (KubernetesConstants.SECRET_TYPE_TLS.equals(secret.getType()) && !hasKey) {
                throw new ValidationException(
                    "tls.key is missing (private keys are redacted on export). Create the certificate first.");
            }
            secret.setData(data);
            secret.getMetadata().setNamespace(null);
            kubernetesClientService.createSecret(secret);
        }
    }

    private static Set<String> collectTlsSecretNames(List<V1Ingress> ingresses) {
        Set<String> names = new LinkedHashSet<>();
        if (ingresses == null) {
            return names;
        }
        for (V1Ingress ingress : ingresses) {
            if (ingress == null || ingress.getSpec() == null
                || CollectionUtils.isEmpty(ingress.getSpec().getTls())) {
                continue;
            }
            for (V1IngressTLS tls : ingress.getSpec().getTls()) {
                if (tls != null && StringUtils.isNotBlank(tls.getSecretName())) {
                    names.add(tls.getSecretName());
                }
            }
        }
        return names;
    }

    /**
     * Build an exportable copy of a TLS secret: keep the public certificate, never the private key.
     */
    private static V1Secret buildExportSecret(V1Secret secret) {
        V1Secret export = new V1Secret();
        export.setApiVersion("v1");
        export.setKind(KIND_SECRET);
        V1ObjectMeta metadata = new V1ObjectMeta();
        V1ObjectMeta source = secret.getMetadata();
        if (source != null) {
            metadata.setName(source.getName());
            metadata.setNamespace(source.getNamespace());
            metadata.setLabels(source.getLabels());
        }
        export.setMetadata(metadata);
        export.setType(secret.getType());
        Map<String, byte[]> exportData = new LinkedHashMap<>();
        if (secret.getData() != null
            && secret.getData().get(KubernetesConstants.SECRET_TLS_CRT_FIELD) != null) {
            exportData.put(KubernetesConstants.SECRET_TLS_CRT_FIELD,
                secret.getData().get(KubernetesConstants.SECRET_TLS_CRT_FIELD));
        }
        export.setData(exportData);
        return export;
    }

    private static void cleanMetadata(V1ObjectMeta metadata) {
        if (metadata == null) {
            return;
        }
        metadata.setResourceVersion(null);
        metadata.setUid(null);
        metadata.setCreationTimestamp(null);
        metadata.setManagedFields(null);
        metadata.setGeneration(null);
    }

    private static void appendDocument(StringBuilder bundle, String yaml) {
        if (StringUtils.isBlank(yaml)) {
            return;
        }
        bundle.append(KubernetesConstants.YAML_SEPARATOR);
        bundle.append(yaml);
        if (!yaml.endsWith("\n")) {
            bundle.append('\n');
        }
    }

    @SuppressWarnings("unchecked")
    private static List<Map<String, Object>> parseBundle(String bundle) {
        List<Map<String, Object>> documents = new ArrayList<>();
        try {
            // SafeConstructor prevents instantiation of arbitrary Java classes from YAML tags.
            Yaml yaml = new Yaml(new SafeConstructor());
            for (Object document : yaml.loadAll(bundle)) {
                if (document == null) {
                    continue;
                }
                if (!(document instanceof Map)) {
                    throw new ValidationException("Each YAML document must be a mapping.");
                }
                documents.add((Map<String, Object>)document);
            }
        } catch (ValidationException e) {
            throw e;
        } catch (Exception e) {
            throw new ValidationException("Invalid YAML bundle: " + e.getMessage());
        }
        return documents;
    }

    @SuppressWarnings("unchecked")
    private static void prepareMetadata(Map<String, Object> document) {
        document.remove("status");
        Object meta = document.get("metadata");
        if (meta instanceof Map) {
            Map<String, Object> metadata = (Map<String, Object>)meta;
            metadata.remove("resourceVersion");
            metadata.remove("uid");
            metadata.remove("creationTimestamp");
            metadata.remove("managedFields");
            metadata.remove("generation");
            metadata.remove("selfLink");
            metadata.remove("namespace");
        }
    }

    private static String toJson(Map<String, Object> document) {
        try {
            return JSON_MAPPER.writeValueAsString(document);
        } catch (Exception e) {
            throw new BusinessException("Failed to serialize the YAML document: " + e.getMessage(), e);
        }
    }

    private static int kindPriority(String kind) {
        switch (kind) {
            case KIND_MCP_BRIDGE:
                return 0;
            case KIND_SECRET:
                return 1;
            case KIND_WASM_PLUGIN:
                return 2;
            case KIND_INGRESS:
                return 3;
            default:
                return -1;
        }
    }

    @SuppressWarnings("unchecked")
    private static String metadataName(Map<String, Object> document) {
        Object meta = document.get("metadata");
        if (meta instanceof Map) {
            return str(((Map<String, Object>)meta).get("name"));
        }
        return "";
    }

    private static Map<String, Object> failure(String kind, String name, String reason) {
        Map<String, Object> item = new LinkedHashMap<>();
        item.put("kind", StringUtils.defaultString(kind));
        item.put("name", StringUtils.defaultString(name));
        item.put("reason", reason);
        return item;
    }

    private static String errorMessage(Exception e) {
        if (e instanceof ApiException) {
            ApiException ae = (ApiException)e;
            String body = ae.getResponseBody();
            return "K8s API error " + ae.getCode()
                + (StringUtils.isNotBlank(body) ? ": " + StringUtils.abbreviate(body, 300) : "");
        }
        return e.getMessage() != null ? e.getMessage() : e.getClass().getSimpleName();
    }

    private static String str(Object value) {
        return value == null ? "" : String.valueOf(value);
    }
}
