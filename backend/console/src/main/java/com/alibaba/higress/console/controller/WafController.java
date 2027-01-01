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

import java.io.BufferedReader;
import java.io.File;
import java.io.IOException;
import java.io.InputStreamReader;
import java.io.RandomAccessFile;
import java.nio.channels.Channels;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.HashSet;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Set;

import javax.annotation.Resource;

import org.apache.commons.lang3.StringUtils;
import org.apache.http.client.config.RequestConfig;
import org.apache.http.client.methods.CloseableHttpResponse;
import org.apache.http.client.methods.HttpEntityEnclosingRequestBase;
import org.apache.http.client.methods.HttpGet;
import org.apache.http.client.methods.HttpPost;
import org.apache.http.client.methods.HttpRequestBase;
import org.apache.http.entity.StringEntity;
import org.apache.http.impl.client.CloseableHttpClient;
import org.apache.http.impl.client.HttpClients;
import org.apache.http.util.EntityUtils;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.http.ResponseEntity;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.PutMapping;
import org.springframework.web.bind.annotation.RequestBody;
import org.springframework.web.bind.annotation.RequestMapping;
import org.springframework.web.bind.annotation.RequestParam;
import org.springframework.web.bind.annotation.RestController;

import com.alibaba.higress.console.controller.dto.Response;
import com.alibaba.higress.console.service.MonitorStore;
import com.alibaba.higress.sdk.exception.BusinessException;
import com.alibaba.higress.sdk.exception.ValidationException;
import com.alibaba.higress.sdk.model.WasmPluginInstance;
import com.alibaba.higress.sdk.model.WasmPluginInstanceScope;
import com.alibaba.higress.sdk.service.WasmPluginInstanceService;
import com.alibaba.higress.sdk.service.kubernetes.KubernetesClientService;
import com.alibaba.higress.sdk.service.kubernetes.crd.wasm.FailStrategy;
import com.alibaba.higress.sdk.service.kubernetes.crd.wasm.V1alpha1WasmPlugin;
import com.alibaba.higress.sdk.service.kubernetes.crd.wasm.V1alpha1WasmPluginSpec;

import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;

import io.kubernetes.client.openapi.ApiException;
import io.swagger.v3.oas.annotations.Operation;
import io.swagger.v3.oas.annotations.tags.Tag;

/**
 * WAF configuration APIs built on the waf WasmPlugin instance. Supports global / domain / route scopes and
 * provides structured read/update of useCRS / secRules / engine mode / enabled, SecLang validation, failStrategy
 * management, 403 stats and a real-request rule test probe.
 * Stats / top / logs are answered from the native monitor store when it is the active source and holds data;
 * otherwise the original Prometheus / gateway-log logic is used as a fallback.
 */
@RestController("WafController")
@RequestMapping("/v1/waf")
@Tag(name = "WAF APIs")
public class WafController {

    private static final String PLUGIN_NAME = "waf";
    private static final int TIMEOUT_MS = 8000;
    private static final String GATEWAY_LOG_PATH = "/var/log/higress/gateway.log";
    private static final int LOG_TAIL_LINES = 5000;
    private static final int LOG_LIMIT_DEFAULT = 50;
    private static final int LOG_LIMIT_MAX = 200;
    private static final ObjectMapper JSON_MAPPER = new ObjectMapper();

    @Value("${higress-console.metrics.prometheus-url:http://172.17.0.1:19090}")
    private String prometheusUrl;

    @Value("${higress-console.waf.gateway-url:http://172.17.0.1:80}")
    private String gatewayUrl;

    private WasmPluginInstanceService wasmPluginInstanceService;

    @Resource
    public void setWasmPluginInstanceService(WasmPluginInstanceService wasmPluginInstanceService) {
        this.wasmPluginInstanceService = wasmPluginInstanceService;
    }

    private KubernetesClientService kubernetesClientService;

    @Resource
    public void setKubernetesClientService(KubernetesClientService kubernetesClientService) {
        this.kubernetesClientService = kubernetesClientService;
    }

    private MonitorStore monitorStore;

    @Resource
    public void setMonitorStore(MonitorStore monitorStore) {
        this.monitorStore = monitorStore;
    }

    private final CloseableHttpClient httpClient = HttpClients.custom()
        .setDefaultRequestConfig(RequestConfig.custom()
            .setConnectTimeout(TIMEOUT_MS).setSocketTimeout(TIMEOUT_MS).setConnectionRequestTimeout(TIMEOUT_MS).build())
        .build();

    @GetMapping("/status")
    @Operation(summary = "WAF status overview")
    public ResponseEntity<Response<Map<String, Object>>> status(
        @RequestParam(value = "scope", required = false) String scope,
        @RequestParam(value = "target", required = false) String target) {
        WasmPluginInstanceScope instanceScope = parseScope(scope);
        String instanceTarget = normalizeTarget(instanceScope, target);
        WasmPluginInstance instance = queryInstance(instanceScope, instanceTarget);
        Map<String, Object> data = baseConfig(instance, instanceScope, instanceTarget);
        data.put("ruleCount", secRules(instance).size());
        return ResponseEntity.ok(Response.success(data));
    }

    @GetMapping("/config")
    @Operation(summary = "Get WAF configuration")
    public ResponseEntity<Response<Map<String, Object>>> config(
        @RequestParam(value = "scope", required = false) String scope,
        @RequestParam(value = "target", required = false) String target) {
        WasmPluginInstanceScope instanceScope = parseScope(scope);
        String instanceTarget = normalizeTarget(instanceScope, target);
        return ResponseEntity.ok(
            Response.success(baseConfig(queryInstance(instanceScope, instanceTarget), instanceScope, instanceTarget)));
    }

    @PutMapping("/config")
    @Operation(summary = "Update WAF configuration (validated)")
    public ResponseEntity<Response<Map<String, Object>>> updateConfig(@RequestBody Map<String, Object> body) {
        WasmPluginInstanceScope scope = parseScope(str(body.get("scope"), null));
        String target = normalizeTarget(scope, str(body.get("target"), null));
        WasmPluginInstance instance = queryInstance(scope, target);
        boolean enabled = bool(body.get("enabled"), Boolean.TRUE.equals(instance.getEnabled()));
        String mode = str(body.get("mode"), modeOf(instance));
        boolean useCRS = bool(body.get("useCRS"), useCRSOf(instance));
        List<String> rules = rulesOf(body.get("secRules"));
        validateSecRules(rules);
        rules = withEngine(rules, mode);
        Map<String, Object> cfg = new LinkedHashMap<>();
        cfg.put("useCRS", useCRS);
        cfg.put("secRules", rules);
        instance.setConfigurations(cfg);
        instance.setEnabled(enabled);
        instance.setTarget(scope, target);
        wasmPluginInstanceService.addOrUpdate(instance);
        applyFailStrategy(str(body.get("failStrategy"), null));
        return ResponseEntity.ok(Response.success(baseConfig(queryInstance(scope, target), scope, target)));
    }

    @PostMapping("/toggle")
    @Operation(summary = "Toggle WAF enabled / mode")
    public ResponseEntity<Response<Map<String, Object>>> toggle(@RequestBody Map<String, Object> body) {
        WasmPluginInstanceScope scope = parseScope(str(body.get("scope"), null));
        String target = normalizeTarget(scope, str(body.get("target"), null));
        WasmPluginInstance instance = queryInstance(scope, target);
        boolean enabled = bool(body.get("enabled"), Boolean.TRUE.equals(instance.getEnabled()));
        String mode = str(body.get("mode"), modeOf(instance));
        List<String> rules = withEngine(secRules(instance), mode);
        Map<String, Object> cfg = instance.getConfigurations() == null ? new LinkedHashMap<>() : new LinkedHashMap<>(instance.getConfigurations());
        cfg.put("secRules", rules);
        instance.setConfigurations(cfg);
        instance.setEnabled(enabled);
        instance.setTarget(scope, target);
        wasmPluginInstanceService.addOrUpdate(instance);
        applyFailStrategy(str(body.get("failStrategy"), null));
        return ResponseEntity.ok(Response.success(baseConfig(queryInstance(scope, target), scope, target)));
    }

    @GetMapping("/stats")
    @Operation(summary = "WAF 403 block stats from Prometheus")
    public ResponseEntity<String> stats() {
        if (useNative()) {
            Double rate = monitorStore.latestMinute().get("upstream_rq_403");
            long now = System.currentTimeMillis();
            double total = monitorStore.sumValues("upstream_rq_403_count", now - 24L * 3600000L, now);
            String rateBody = rate == null ? "{\"status\":\"error\",\"data\":{\"result\":[]}}" : promVector(rate);
            return ResponseEntity.ok().contentType(org.springframework.http.MediaType.APPLICATION_JSON)
                .body("{\"rate\":" + rateBody + ",\"total24h\":" + promVector(total) + "}");
        }
        String rate = fetch(prometheusUrl + "/api/v1/query?query="
            + enc("sum(rate(envoy_cluster_external_upstream_rq_403[5m]))"));
        String total = fetch(prometheusUrl + "/api/v1/query?query="
            + enc("sum(increase(envoy_cluster_external_upstream_rq_403[24h]))"));
        return ResponseEntity.ok().contentType(org.springframework.http.MediaType.APPLICATION_JSON)
            .body("{\"rate\":" + rate + ",\"total24h\":" + total + "}");
    }

    @PostMapping("/test")
    @Operation(summary = "Send a real probe request through the gateway and return status")
    public ResponseEntity<Response<Map<String, Object>>> test(@RequestBody Map<String, Object> body) {
        String host = str(body.get("host"), "");
        String path = str(body.get("path"), "/");
        String method = str(body.get("method"), "GET").toUpperCase();
        String payload = str(body.get("body"), "");
        if (StringUtils.isEmpty(host)) {
            throw new ValidationException("host is required for WAF test.");
        }
        if (!path.startsWith("/")) {
            path = "/" + path;
        }
        HttpRequestBase req;
        if ("POST".equals(method) || "PUT".equals(method)) {
            HttpEntityEnclosingRequestBase post = new HttpPost(gatewayUrl + path);
            post.setEntity(new StringEntity(payload, StandardCharsets.UTF_8));
            req = post;
        } else {
            req = new HttpGet(gatewayUrl + path);
        }
        req.setHeader("Host", host);
        int code;
        try (CloseableHttpResponse resp = httpClient.execute(req)) {
            code = resp.getStatusLine().getStatusCode();
            EntityUtils.consumeQuietly(resp.getEntity());
        } catch (Exception e) {
            throw new ValidationException("WAF test request failed: " + e.getMessage());
        }
        Map<String, Object> data = new LinkedHashMap<>();
        data.put("status", code);
        data.put("blocked", code == 403);
        return ResponseEntity.ok(Response.success(data));
    }

    @GetMapping("/logs")
    @Operation(summary = "Recent WAF 403 block entries from the gateway access log")
    public ResponseEntity<Response<List<Map<String, Object>>>> logs(
        @RequestParam(value = "limit", required = false, defaultValue = "50") int limit) {
        int max = limit <= 0 ? LOG_LIMIT_DEFAULT : Math.min(limit, LOG_LIMIT_MAX);
        if (useNative()) {
            List<Map<String, Object>> out = new ArrayList<>();
            for (Map<String, Object> row : monitorStore.logs(null, null, "403", null, max)) {
                Map<String, Object> entry = new LinkedHashMap<>();
                entry.put("time", MonitorStore.isoTime((Long)row.get("ts")));
                entry.put("host", str(row.get("host"), ""));
                entry.put("path", str(row.get("path"), ""));
                entry.put("route", str(row.get("route"), ""));
                entry.put("method", str(row.get("method"), ""));
                entry.put("status", row.get("status") == null ? 0 : row.get("status"));
                entry.put("upstream", str(row.get("upstream_host"), ""));
                entry.put("flags", str(row.get("response_flags"), ""));
                out.add(entry);
            }
            return ResponseEntity.ok(Response.success(out));
        }
        List<Map<String, Object>> blocks = new ArrayList<>();
        File logFile = new File(GATEWAY_LOG_PATH);
        if (logFile.isFile()) {
            try (RandomAccessFile raf = new RandomAccessFile(logFile, "r")) {
                raf.seek(tailStart(raf, LOG_TAIL_LINES));
                try (BufferedReader reader = new BufferedReader(
                    new InputStreamReader(Channels.newInputStream(raf.getChannel()), StandardCharsets.UTF_8))) {
                    String line;
                    int lines = 0;
                    while (lines < LOG_TAIL_LINES && (line = reader.readLine()) != null) {
                        lines++;
                        Map<String, Object> entry = parseBlockLine(line);
                        if (entry != null) {
                            blocks.add(entry);
                        }
                    }
                }
            } catch (Exception e) {
                blocks.clear();
            }
        }
        List<Map<String, Object>> out = new ArrayList<>();
        for (int i = blocks.size() - 1; i >= 0 && out.size() < max; i--) {
            out.add(blocks.get(i));
        }
        return ResponseEntity.ok(Response.success(out));
    }

    @GetMapping("/top")
    @Operation(summary = "Top 10 services by WAF 403 blocks from Prometheus")
    public ResponseEntity<Response<List<Map<String, Object>>>> top(
        @RequestParam(value = "window", required = false, defaultValue = "24h") String window) {
        String win = "1h".equals(window) || "6h".equals(window) || "24h".equals(window) ? window : "24h";
        if (useNative()) {
            long windowMs = "1h".equals(win) ? 3600000L : "6h".equals(win) ? 21600000L : 86400000L;
            long now = System.currentTimeMillis();
            List<Map<String, Object>> rows = new ArrayList<>();
            for (Map<String, Object> blocked : monitorStore.topBlocked(now - windowMs, now, 10)) {
                Map<String, Object> row = new LinkedHashMap<>();
                row.put("cluster", "");
                row.put("service", blocked.get("service"));
                row.put("count", blocked.get("count"));
                rows.add(row);
            }
            return ResponseEntity.ok(Response.success(rows));
        }
        List<Map<String, Object>> rows = new ArrayList<>();
        String body = fetch(prometheusUrl + "/api/v1/query?query=" + enc(
            "topk(10, sum by (cluster_name)(increase(envoy_cluster_external_upstream_rq_403[" + win + "])))"));
        try {
            JsonNode result = JSON_MAPPER.readTree(body).path("data").path("result");
            if (result.isArray()) {
                for (JsonNode item : result) {
                    String cluster = item.path("metric").path("cluster_name").asText("");
                    JsonNode value = item.path("value");
                    double raw = value.isArray() && value.size() > 1 ? value.get(1).asDouble(0d) : 0d;
                    long count = Double.isNaN(raw) || raw < 0 ? 0L : Math.round(raw);
                    Map<String, Object> row = new LinkedHashMap<>();
                    row.put("cluster", cluster);
                    row.put("service", serviceName(cluster));
                    row.put("count", count);
                    rows.add(row);
                }
            }
        } catch (Exception e) {
            rows.clear();
        }
        rows.sort((a, b) -> Long.compare((Long) b.get("count"), (Long) a.get("count")));
        return ResponseEntity.ok(Response.success(rows));
    }

    private boolean useNative() {
        return monitorStore.isNativeSource() && monitorStore.hasData();
    }

    /**
     * Build a Prometheus-style instant vector envelope so the native stats response keeps the exact shape the
     * frontend scalar() helper expects ({@code data.result[0].value[1]}).
     */
    private static String promVector(double value) {
        long now = System.currentTimeMillis() / 1000L;
        return "{\"status\":\"success\",\"data\":{\"resultType\":\"vector\",\"result\":[{\"metric\":{},\"value\":["
            + now + ",\"" + value + "\"]}]}}";
    }

    private WasmPluginInstance queryInstance(WasmPluginInstanceScope scope, String target) {
        WasmPluginInstance instance = wasmPluginInstanceService.query(scope, target, PLUGIN_NAME, false);
        if (instance == null) {
            instance = WasmPluginInstance.builder().pluginName(PLUGIN_NAME).internal(false).enabled(false).build();
            instance.setTarget(scope, target);
        }
        return instance;
    }

    private Map<String, Object> baseConfig(WasmPluginInstance instance, WasmPluginInstanceScope scope, String target) {
        Map<String, Object> data = new LinkedHashMap<>();
        data.put("enabled", Boolean.TRUE.equals(instance.getEnabled()));
        data.put("mode", modeOf(instance));
        data.put("useCRS", useCRSOf(instance));
        data.put("secRules", secRules(instance));
        data.put("scope", scope.getId());
        data.put("target", target);
        data.put("failStrategy", readFailStrategy());
        return data;
    }

    private static WasmPluginInstanceScope parseScope(String scope) {
        if (StringUtils.isBlank(scope)) {
            return WasmPluginInstanceScope.GLOBAL;
        }
        WasmPluginInstanceScope parsed = WasmPluginInstanceScope.fromId(scope.trim());
        if (parsed == WasmPluginInstanceScope.GLOBAL || parsed == WasmPluginInstanceScope.DOMAIN
            || parsed == WasmPluginInstanceScope.ROUTE) {
            return parsed;
        }
        throw new ValidationException("Invalid WAF scope: " + scope + ". Supported values: global, domain, route.");
    }

    private static String normalizeTarget(WasmPluginInstanceScope scope, String target) {
        if (scope == WasmPluginInstanceScope.GLOBAL) {
            return null;
        }
        if (StringUtils.isBlank(target)) {
            throw new ValidationException("target is required when WAF scope is " + scope.getId() + ".");
        }
        return target.trim();
    }

    private String readFailStrategy() {
        V1alpha1WasmPlugin cr = findWafCr();
        if (cr == null || cr.getSpec() == null || StringUtils.isEmpty(cr.getSpec().getFailStrategy())) {
            return FailStrategy.FAIL_OPEN.getName();
        }
        return cr.getSpec().getFailStrategy();
    }

    private void applyFailStrategy(String failStrategy) {
        if (!FailStrategy.FAIL_OPEN.getName().equals(failStrategy)
            && !FailStrategy.FAIL_CLOSE.getName().equals(failStrategy)) {
            return;
        }
        V1alpha1WasmPlugin cr = findWafCr();
        if (cr == null) {
            return;
        }
        V1alpha1WasmPluginSpec spec = cr.getSpec();
        if (spec == null) {
            spec = new V1alpha1WasmPluginSpec();
            cr.setSpec(spec);
        }
        String current = StringUtils.isEmpty(spec.getFailStrategy()) ? FailStrategy.FAIL_OPEN.getName()
            : spec.getFailStrategy();
        if (failStrategy.equals(current)) {
            return;
        }
        spec.setFailStrategy(failStrategy);
        try {
            kubernetesClientService.replaceWasmPlugin(cr);
        } catch (ApiException e) {
            throw new BusinessException("Error occurs when updating WAF failStrategy.", e);
        }
    }

    private V1alpha1WasmPlugin findWafCr() {
        List<V1alpha1WasmPlugin> crs;
        try {
            crs = kubernetesClientService.listWasmPlugin(PLUGIN_NAME);
        } catch (ApiException e) {
            return null;
        }
        if (crs == null || crs.isEmpty()) {
            return null;
        }
        // Multiple CR versions may coexist; prefer the one whose name starts with "waf-".
        for (V1alpha1WasmPlugin cr : crs) {
            if (cr != null && cr.getMetadata() != null && cr.getMetadata().getName() != null
                && cr.getMetadata().getName().startsWith(PLUGIN_NAME + "-")) {
                return cr;
            }
        }
        return crs.get(0);
    }

    @SuppressWarnings("unchecked")
    private List<String> secRules(WasmPluginInstance instance) {
        Map<String, Object> cfg = instance.getConfigurations();
        List<String> out = new ArrayList<>();
        if (cfg != null && cfg.get("secRules") instanceof List) {
            for (Object o : (List<Object>) cfg.get("secRules")) {
                if (o != null) {
                    out.add(String.valueOf(o));
                }
            }
        }
        return out;
    }

    private boolean useCRSOf(WasmPluginInstance instance) {
        Map<String, Object> cfg = instance.getConfigurations();
        return cfg != null && Boolean.TRUE.equals(cfg.get("useCRS"));
    }

    private String modeOf(WasmPluginInstance instance) {
        for (String r : secRules(instance)) {
            String t = r.trim();
            if (t.startsWith("SecRuleEngine ")) {
                String v = t.substring("SecRuleEngine ".length()).trim();
                if ("DetectionOnly".equalsIgnoreCase(v)) {
                    return "detection";
                }
                if ("Off".equalsIgnoreCase(v)) {
                    return "off";
                }
                return "on";
            }
        }
        return "on";
    }

    private List<String> withEngine(List<String> rules, String mode) {
        String engine = "detection".equals(mode) ? "SecRuleEngine DetectionOnly" : "off".equals(mode) ? "SecRuleEngine Off" : "SecRuleEngine On";
        List<String> out = new ArrayList<>();
        boolean found = false;
        for (String r : rules) {
            if (r.trim().startsWith("SecRuleEngine ")) {
                if (!found) {
                    out.add(engine);
                    found = true;
                }
            } else {
                out.add(r);
            }
        }
        if (!found) {
            out.add(0, engine);
        }
        return out;
    }

    @SuppressWarnings("unchecked")
    private List<String> rulesOf(Object o) {
        List<String> out = new ArrayList<>();
        if (o instanceof List) {
            for (Object x : (List<Object>) o) {
                if (x != null && StringUtils.isNotBlank(String.valueOf(x))) {
                    out.add(String.valueOf(x).trim());
                }
            }
        }
        return out;
    }

    private void validateSecRules(List<String> rules) {
        Set<String> ids = new HashSet<>();
        for (int i = 0; i < rules.size(); i++) {
            String r = rules.get(i);
            if (!r.startsWith("Sec")) {
                throw new ValidationException("Rule #" + (i + 1) + " must start with a Sec directive (SecRule/SecAction/...).");
            }
            long quotes = r.chars().filter(c -> c == '"').count();
            if (quotes % 2 != 0) {
                throw new ValidationException("Rule #" + (i + 1) + " has unbalanced double quotes.");
            }
            java.util.regex.Matcher m = java.util.regex.Pattern.compile("\\bid:(\\d+)").matcher(r);
            if (m.find()) {
                String id = m.group(1);
                if (!ids.add(id)) {
                    throw new ValidationException("Duplicate rule id " + id + " at rule #" + (i + 1) + ".");
                }
            }
        }
    }

    /**
     * Locate the byte offset where the last {@code maxLines} lines of the file begin, scanning backwards in blocks so
     * that a huge access log is never read in full. Returns 0 when the file has no more than maxLines lines.
     */
    private static long tailStart(RandomAccessFile raf, int maxLines) throws IOException {
        long length = raf.length();
        if (length == 0) {
            return 0L;
        }
        raf.seek(length - 1);
        int seen = raf.read() == '\n' ? 0 : 1;
        long pos = length;
        byte[] buf = new byte[8192];
        while (pos > 0) {
            int size = (int) Math.min(buf.length, pos);
            pos -= size;
            raf.seek(pos);
            raf.readFully(buf, 0, size);
            for (int i = size - 1; i >= 0; i--) {
                if (buf[i] == '\n') {
                    seen++;
                    if (seen > maxLines) {
                        return pos + i + 1;
                    }
                }
            }
        }
        return 0L;
    }

    /**
     * Parse one JSON access-log line into a block entry, or return null when the line is blank, malformed or not a 403
     * record.
     */
    @SuppressWarnings("unchecked")
    private static Map<String, Object> parseBlockLine(String line) {
        if (StringUtils.isBlank(line)) {
            return null;
        }
        try {
            Map<String, Object> node = JSON_MAPPER.readValue(line, Map.class);
            Object code = node.get("response_code");
            if (!"403".equals(str(code, null))) {
                return null;
            }
            Map<String, Object> entry = new LinkedHashMap<>();
            entry.put("time", str(node.get("start_time"), ""));
            entry.put("host", str(node.get("authority"), ""));
            entry.put("path", str(node.get("path"), ""));
            entry.put("route", str(node.get("route_name"), ""));
            entry.put("method", str(node.get("method"), ""));
            entry.put("status", Integer.parseInt(String.valueOf(code)));
            entry.put("upstream", str(node.get("upstream_host"), ""));
            entry.put("flags", str(node.get("response_flags"), ""));
            return entry;
        } catch (Exception e) {
            return null;
        }
    }

    /**
     * Derive the service name from an Envoy cluster name: the 4th '|'-separated segment without the .static suffix,
     * falling back to the original cluster name when it has fewer than 4 segments.
     */
    private static String serviceName(String cluster) {
        if (StringUtils.isEmpty(cluster)) {
            return "";
        }
        String[] parts = cluster.split("\\|");
        String name = parts.length >= 4 ? parts[3] : cluster;
        return name.endsWith(".static") ? name.substring(0, name.length() - ".static".length()) : name;
    }

    private String fetch(String url) {
        HttpGet get = new HttpGet(url);
        try (CloseableHttpResponse resp = httpClient.execute(get)) {
            String body = resp.getEntity() == null ? "" : EntityUtils.toString(resp.getEntity(), StandardCharsets.UTF_8);
            int code = resp.getStatusLine().getStatusCode();
            if (code >= 200 && code < 300 && !body.isEmpty()) {
                return body;
            }
            return "{\"status\":\"error\",\"data\":{\"result\":[]}}";
        } catch (Exception e) {
            return "{\"status\":\"error\",\"data\":{\"result\":[]}}";
        }
    }

    private static boolean bool(Object o, boolean def) {
        return o instanceof Boolean ? (Boolean) o : def;
    }

    private static String str(Object o, String def) {
        return o == null ? def : String.valueOf(o);
    }

    private static String enc(String v) {
        try {
            return java.net.URLEncoder.encode(v, StandardCharsets.UTF_8.name());
        } catch (Exception e) {
            return v;
        }
    }
}
