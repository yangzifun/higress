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
import java.io.OutputStream;
import java.io.RandomAccessFile;
import java.io.UnsupportedEncodingException;
import java.net.HttpURLConnection;
import java.net.InetAddress;
import java.net.URI;
import java.net.URISyntaxException;
import java.net.URL;
import java.net.URLDecoder;
import java.net.UnknownHostException;
import java.nio.channels.Channels;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.HashMap;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.regex.Pattern;

import javax.annotation.Resource;

import org.apache.commons.collections4.MapUtils;
import org.apache.commons.lang3.StringUtils;
import org.springframework.http.ResponseEntity;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.PutMapping;
import org.springframework.web.bind.annotation.RequestBody;
import org.springframework.web.bind.annotation.RequestMapping;
import org.springframework.web.bind.annotation.RequestParam;
import org.springframework.web.bind.annotation.RestController;
import org.yaml.snakeyaml.DumperOptions;
import org.yaml.snakeyaml.Yaml;
import org.yaml.snakeyaml.constructor.SafeConstructor;

import com.alibaba.higress.console.controller.dto.Response;
import com.alibaba.higress.console.interceptor.AuditInterceptor;
import com.alibaba.higress.console.service.MonitorStore;
import com.alibaba.higress.sdk.constant.KubernetesConstants;
import com.alibaba.higress.sdk.exception.ValidationException;
import com.alibaba.higress.sdk.service.kubernetes.KubernetesClientService;
import com.fasterxml.jackson.core.JsonProcessingException;
import com.fasterxml.jackson.databind.ObjectMapper;

import io.kubernetes.client.openapi.ApiException;
import io.kubernetes.client.openapi.models.V1ConfigMap;
import io.swagger.v3.oas.annotations.Operation;
import io.swagger.v3.oas.annotations.tags.Tag;
import lombok.extern.slf4j.Slf4j;

/**
 * Observability APIs: access-log search and visitor geo aggregation over the gateway log, tracing switch/sampling
 * management backed by the higress-config ConfigMap, and the recent console write-operation audit trail.
 * Logs and geo are answered from the native monitor store when it is the active source and holds data; otherwise
 * the original log-file tail logic (resolveLogFile) is used as a fallback.
 */
@Slf4j
@RestController("ObservabilityController")
@RequestMapping("/v1/observability")
@Tag(name = "Observability APIs")
public class ObservabilityController {

    private static final String GATEWAY_LOG_PATH = "/var/log/higress/gateway.log";
    private static final String ACCESS_LOG_PATH = "/var/log/proxy/access.log";
    private static final int LOG_TAIL_LINES = 5000;
    private static final int LOG_LIMIT_DEFAULT = 50;
    private static final int LOG_LIMIT_MAX = 500;
    private static final int AUDIT_LIMIT_DEFAULT = 100;
    private static final int AUDIT_LIMIT_MAX = 1000;
    private static final int GEO_LIMIT_DEFAULT = 2000;
    private static final int GEO_LIMIT_MAX = 20000;
    private static final int GEO_CITY_TOP = 50;
    // Country name for China, written as a unicode escape to keep this source file ASCII.
    private static final String CHINA_COUNTRY_NAME = "\u4e2d\u56fd";
    private static final double DEFAULT_SAMPLING = 100.0;
    private static final String HIGRESS_CONFIG_KEY = "higress";
    private static final String MESH_CONFIG_KEY = "mesh";
    private static final int NOTIFY_TIMEOUT_MILLIS = 5000;
    private static final Pattern STATUS_CLASS_PATTERN = Pattern.compile("^[1-5][xX]{2}$");
    private static final Pattern STATUS_CODE_PATTERN = Pattern.compile("^\\d{3}$");
    private static final ObjectMapper JSON_MAPPER = new ObjectMapper();

    private KubernetesClientService kubernetesClientService;

    private AuditInterceptor auditInterceptor;

    @Resource
    public void setKubernetesClientService(KubernetesClientService kubernetesClientService) {
        this.kubernetesClientService = kubernetesClientService;
    }

    @Resource
    public void setAuditInterceptor(AuditInterceptor auditInterceptor) {
        this.auditInterceptor = auditInterceptor;
    }

    private MonitorStore monitorStore;

    @Resource
    public void setMonitorStore(MonitorStore monitorStore) {
        this.monitorStore = monitorStore;
    }

    @GetMapping("/logs")
    @Operation(summary = "Search recent gateway access logs (tail of /var/log/higress/gateway.log), newest first")
    public ResponseEntity<Response<List<Map<String, Object>>>> logs(
        @RequestParam(value = "limit", required = false, defaultValue = "50") int limit,
        @RequestParam(value = "host", required = false) String host,
        @RequestParam(value = "path", required = false) String path,
        @RequestParam(value = "status", required = false) String status,
        @RequestParam(value = "route", required = false) String route) {
        int max = limit <= 0 ? LOG_LIMIT_DEFAULT : Math.min(limit, LOG_LIMIT_MAX);
        String statusFilter = StringUtils.trimToNull(status);
        if (statusFilter != null && !STATUS_CODE_PATTERN.matcher(statusFilter).matches()
            && !STATUS_CLASS_PATTERN.matcher(statusFilter).matches()) {
            throw new ValidationException(
                "Invalid status filter: " + status + ". Use a 3-digit code (e.g. 403) or a class (e.g. 4xx).");
        }
        if (useNative()) {
            return ResponseEntity.ok(Response.success(nativeLogs(host, path, statusFilter, route, max)));
        }
        List<Map<String, Object>> matched = new ArrayList<>();
        File logFile = resolveLogFile();
        if (logFile.isFile()) {
            try (RandomAccessFile raf = new RandomAccessFile(logFile, "r")) {
                raf.seek(tailStart(raf, LOG_TAIL_LINES));
                try (BufferedReader reader = new BufferedReader(
                    new InputStreamReader(Channels.newInputStream(raf.getChannel()), StandardCharsets.UTF_8))) {
                    String line;
                    int lines = 0;
                    while (lines < LOG_TAIL_LINES && (line = reader.readLine()) != null) {
                        lines++;
                        Map<String, Object> entry = parseLogLine(line);
                        if (entry != null && matchesFilters(entry, host, path, route, statusFilter)) {
                            matched.add(entry);
                        }
                    }
                }
            } catch (Exception e) {
                log.warn("Failed to read gateway access log: {}", e.getMessage());
                matched.clear();
            }
        }
        List<Map<String, Object>> out = new ArrayList<>();
        for (int i = matched.size() - 1; i >= 0 && out.size() < max; i--) {
            out.add(matched.get(i));
        }
        return ResponseEntity.ok(Response.success(out));
    }

    /**
     * Aggregate visitor geography from the geo-ip fields (geo_country / geo_province / geo_city) that the geo-ip
     * plugin adds to recent gateway access logs. Values are URL-decoded; provinces and cities are counted for China
     * only, and cities are limited to the top 50. Returns empty lists with total=0 when no geo data is available.
     */
    @GetMapping("/geo")
    @Operation(summary = "Aggregate visitor geography (countries, and provinces/cities for China) from the geo-ip "
        + "fields of recent gateway access logs, newest lines first")
    public ResponseEntity<Response<Map<String, Object>>> geo(
        @RequestParam(value = "limit", required = false, defaultValue = "2000") int limit) {
        int max = limit <= 0 ? GEO_LIMIT_DEFAULT : Math.min(limit, GEO_LIMIT_MAX);
        if (useNative()) {
            return ResponseEntity.ok(Response.success(monitorStore.geo()));
        }
        List<String[]> geoLines = new ArrayList<>();
        File logFile = resolveLogFile();
        if (logFile.isFile()) {
            try (RandomAccessFile raf = new RandomAccessFile(logFile, "r")) {
                raf.seek(tailStart(raf, LOG_TAIL_LINES));
                try (BufferedReader reader = new BufferedReader(
                    new InputStreamReader(Channels.newInputStream(raf.getChannel()), StandardCharsets.UTF_8))) {
                    String line;
                    int lines = 0;
                    while (lines < LOG_TAIL_LINES && (line = reader.readLine()) != null) {
                        lines++;
                        if (parseLogLine(line) == null) {
                            continue;
                        }
                        String[] geo = parseGeoLine(line);
                        if (geo != null) {
                            geoLines.add(geo);
                        }
                    }
                }
            } catch (Exception e) {
                log.warn("Failed to read gateway access log: {}", e.getMessage());
                geoLines.clear();
            }
        }
        Map<String, Integer> countryCounts = new HashMap<>();
        Map<String, Integer> provinceCounts = new HashMap<>();
        Map<String, Integer> cityCounts = new HashMap<>();
        int total = 0;
        for (int i = geoLines.size() - 1; i >= 0 && total < max; i--) {
            String[] geo = geoLines.get(i);
            total++;
            String country = geo[0];
            if (country != null) {
                countryCounts.merge(country, 1, Integer::sum);
            }
            if (isChina(country)) {
                if (geo[1] != null) {
                    provinceCounts.merge(geo[1], 1, Integer::sum);
                }
                if (geo[2] != null) {
                    cityCounts.merge(geo[2], 1, Integer::sum);
                }
            }
        }
        Map<String, Object> result = new LinkedHashMap<>();
        result.put("total", total);
        result.put("provinces", topGeoCounts(provinceCounts, Integer.MAX_VALUE));
        result.put("countries", topGeoCounts(countryCounts, Integer.MAX_VALUE));
        result.put("cities", topGeoCounts(cityCounts, GEO_CITY_TOP));
        return ResponseEntity.ok(Response.success(result));
    }

    private boolean useNative() {
        return monitorStore.isNativeSource() && monitorStore.hasData();
    }

    /**
     * Convert native store rows into the same entry shape as the file-based parseLogLine output so existing
     * frontend consumers keep working unchanged.
     */
    private List<Map<String, Object>> nativeLogs(String host, String path, String statusFilter, String route,
        int max) {
        List<Map<String, Object>> out = new ArrayList<>();
        for (Map<String, Object> row : monitorStore.logs(host, path, statusFilter, route, max)) {
            Map<String, Object> entry = new LinkedHashMap<>();
            entry.put("time", MonitorStore.isoTime((Long)row.get("ts")));
            entry.put("host", str(row.get("host")));
            entry.put("path", str(row.get("path")));
            entry.put("route", str(row.get("route")));
            entry.put("method", str(row.get("method")));
            entry.put("status", row.get("status") == null ? 0 : row.get("status"));
            entry.put("upstream", str(row.get("upstream_host")));
            entry.put("flags", str(row.get("response_flags")));
            if (row.get("duration_ms") != null) {
                entry.put("duration", row.get("duration_ms"));
            }
            if (row.get("bytes_sent") != null) {
                entry.put("bytesSent", row.get("bytes_sent"));
            }
            if (row.get("bytes_received") != null) {
                entry.put("bytesReceived", row.get("bytes_received"));
            }
            String userAgent = str(row.get("user_agent"));
            if (StringUtils.isNotEmpty(userAgent)) {
                entry.put("userAgent", userAgent);
            }
            out.add(entry);
        }
        return out;
    }

    @GetMapping("/tracing")
    @Operation(summary = "Get the tracing switch and sampling rate from higress-config")
    public ResponseEntity<Response<Map<String, Object>>> tracing() {
        return ResponseEntity.ok(Response.success(readTracingState()));
    }

    @PutMapping("/tracing")
    @Operation(summary = "Update the tracing switch and/or sampling rate in higress-config")
    public ResponseEntity<Response<Map<String, Object>>> updateTracing(@RequestBody Map<String, Object> body) {
        Boolean enabled = body.get("enabled") instanceof Boolean ? (Boolean)body.get("enabled") : null;
        Double sampling = parseSampling(body.get("sampling"));
        if (enabled == null && sampling == null) {
            throw new ValidationException("Nothing to update: provide enabled and/or sampling.");
        }
        V1ConfigMap configMap;
        try {
            configMap = kubernetesClientService.readConfigMap(KubernetesConstants.HIGRESS_CONFIG);
        } catch (ApiException e) {
            return ResponseEntity.ok(
                Response.success(readOnlyState("Failed to read higress-config: " + e.getMessage())));
        }
        if (configMap == null || MapUtils.isEmpty(configMap.getData())) {
            return ResponseEntity.ok(Response.success(
                readOnlyState("higress-config ConfigMap is missing or empty; tracing is read-only.")));
        }
        Map<String, String> data = configMap.getData();
        Map<String, Object> higress = parseYamlMap(data.get(HIGRESS_CONFIG_KEY));
        Map<String, Object> mesh = parseYamlMap(data.get(MESH_CONFIG_KEY));
        // Prefer the Higress-native tracing config (higress.tracing); fall back to the Istio-style mesh config
        // (mesh.enableTracing / mesh.tracing.sampling) when tracing is only defined there.
        boolean useMesh = !higress.containsKey("tracing")
            && (mesh.containsKey("enableTracing") || mesh.containsKey("tracing"));
        if (useMesh) {
            if (enabled != null) {
                mesh.put("enableTracing", enabled);
            }
            if (sampling != null) {
                Map<String, Object> tracing = asMap(mesh.get("tracing"));
                if (tracing == null) {
                    tracing = new LinkedHashMap<>();
                    mesh.put("tracing", tracing);
                }
                tracing.put("sampling", sampling);
            }
            data.put(MESH_CONFIG_KEY, dumpYaml(mesh));
        } else {
            Map<String, Object> tracing = asMap(higress.get("tracing"));
            if (tracing == null) {
                tracing = new LinkedHashMap<>();
                higress.put("tracing", tracing);
            }
            if (enabled != null) {
                tracing.put("enable", enabled);
            }
            if (sampling != null) {
                tracing.put("sampling", sampling);
            }
            data.put(HIGRESS_CONFIG_KEY, dumpYaml(higress));
        }
        try {
            kubernetesClientService.replaceConfigMap(configMap);
        } catch (ApiException e) {
            Map<String, Object> state = readTracingState();
            state.put("writable", false);
            state.put("message", "Failed to update higress-config: " + apiErrorMessage(e));
            return ResponseEntity.ok(Response.success(state));
        }
        return ResponseEntity.ok(Response.success(readTracingState()));
    }

    @GetMapping("/audit")
    @Operation(summary = "Recent console write operations (POST/PUT/DELETE), newest first")
    public ResponseEntity<Response<List<Map<String, Object>>>> audit(
        @RequestParam(value = "limit", required = false, defaultValue = "100") int limit) {
        int max = limit <= 0 ? AUDIT_LIMIT_DEFAULT : Math.min(limit, AUDIT_LIMIT_MAX);
        return ResponseEntity.ok(Response.success(auditInterceptor.getRecentRecords(max)));
    }

    /**
     * Server-side proxy for alert notification webhooks, so the browser does not need direct access to the webhook
     * endpoint (CORS / intranet). Only http/https URLs are accepted; connect and read timeouts are both 5 seconds.
     * Intranet targets are allowed by default and can be rejected by passing allowIntranet=false.
     */
    @PostMapping("/notify")
    @Operation(summary = "Send an alert notification: server-side POST of the JSON payload to the given webhook URL "
        + "(http/https only, 5s timeout). Returns {ok, status}.")
    public ResponseEntity<Response<Map<String, Object>>> sendNotification(@RequestBody Map<String, Object> body) {
        if (body == null) {
            throw new ValidationException("Request body is required.");
        }
        String url = StringUtils.trimToNull(str(body.get("url")));
        if (url == null) {
            throw new ValidationException("url is required.");
        }
        URI uri;
        try {
            uri = new URI(url);
        } catch (URISyntaxException e) {
            throw new ValidationException("Invalid notification url: " + url);
        }
        String scheme = uri.getScheme();
        if (scheme == null || (!"http".equalsIgnoreCase(scheme) && !"https".equalsIgnoreCase(scheme))) {
            throw new ValidationException("Only http/https notification urls are allowed.");
        }
        if (StringUtils.isBlank(uri.getHost())) {
            throw new ValidationException("Notification url must contain a valid host.");
        }
        if (uri.getUserInfo() != null) {
            throw new ValidationException("Notification url must not contain user info.");
        }
        if (!body.containsKey("payload")) {
            throw new ValidationException("payload is required.");
        }
        String payloadJson;
        try {
            payloadJson = JSON_MAPPER.writeValueAsString(body.get("payload"));
        } catch (JsonProcessingException e) {
            throw new ValidationException("payload cannot be serialized to JSON: " + e.getMessage());
        }
        Object allowIntranetFlag = body.get("allowIntranet");
        boolean allowIntranet = !(allowIntranetFlag instanceof Boolean) || (Boolean)allowIntranetFlag;
        if (!allowIntranet) {
            try {
                InetAddress address = InetAddress.getByName(uri.getHost());
                if (address.isLoopbackAddress() || address.isSiteLocalAddress() || address.isLinkLocalAddress()
                    || address.isAnyLocalAddress()) {
                    throw new ValidationException(
                        "Intranet notification target is not allowed when allowIntranet=false: " + uri.getHost());
                }
            } catch (UnknownHostException e) {
                throw new ValidationException("Cannot resolve notification host: " + uri.getHost());
            }
        }

        HttpURLConnection connection = null;
        try {
            URL target = uri.toURL();
            connection = (HttpURLConnection)target.openConnection();
            connection.setRequestMethod("POST");
            connection.setConnectTimeout(NOTIFY_TIMEOUT_MILLIS);
            connection.setReadTimeout(NOTIFY_TIMEOUT_MILLIS);
            // Do not follow redirects, so a public URL cannot bounce the request to an unchecked internal target.
            connection.setInstanceFollowRedirects(false);
            connection.setDoOutput(true);
            connection.setRequestProperty("Content-Type", "application/json; charset=utf-8");
            connection.setRequestProperty("Accept", "application/json");
            byte[] payloadBytes = payloadJson.getBytes(StandardCharsets.UTF_8);
            connection.setFixedLengthStreamingMode(payloadBytes.length);
            try (OutputStream out = connection.getOutputStream()) {
                out.write(payloadBytes);
            }
            int status = connection.getResponseCode();
            Map<String, Object> result = new LinkedHashMap<>();
            result.put("ok", status >= 200 && status < 300);
            result.put("status", status);
            return ResponseEntity.ok(Response.success(result));
        } catch (IOException e) {
            log.warn("Alert notification to {} failed: {}", url, e.getMessage());
            Map<String, Object> result = new LinkedHashMap<>();
            result.put("ok", false);
            result.put("status", 0);
            result.put("message", "Notification request failed: " + e.getMessage());
            return ResponseEntity.ok(Response.success(result));
        } finally {
            if (connection != null) {
                connection.disconnect();
            }
        }
    }

    private Map<String, Object> readTracingState() {
        Map<String, Object> state = new LinkedHashMap<>();
        state.put("enabled", false);
        state.put("sampling", DEFAULT_SAMPLING);
        state.put("writable", false);
        state.put("source", null);
        state.put("message", null);
        V1ConfigMap configMap;
        try {
            configMap = kubernetesClientService.readConfigMap(KubernetesConstants.HIGRESS_CONFIG);
        } catch (ApiException e) {
            state.put("message", "Failed to read higress-config: " + e.getMessage());
            return state;
        }
        if (configMap == null || MapUtils.isEmpty(configMap.getData())) {
            state.put("message", "higress-config ConfigMap is missing or empty; tracing is read-only.");
            return state;
        }
        state.put("writable", true);
        Map<String, Object> higress = parseYamlMap(configMap.getData().get(HIGRESS_CONFIG_KEY));
        Map<String, Object> tracing = asMap(higress.get("tracing"));
        if (tracing != null) {
            state.put("source", HIGRESS_CONFIG_KEY);
            state.put("enabled", Boolean.TRUE.equals(tracing.get("enable")));
            state.put("sampling", doubleOr(tracing.get("sampling"), DEFAULT_SAMPLING));
            return state;
        }
        Map<String, Object> mesh = parseYamlMap(configMap.getData().get(MESH_CONFIG_KEY));
        if (mesh.containsKey("enableTracing") || mesh.containsKey("tracing")) {
            state.put("source", MESH_CONFIG_KEY);
            state.put("enabled", Boolean.TRUE.equals(mesh.get("enableTracing")));
            Map<String, Object> meshTracing = asMap(mesh.get("tracing"));
            state.put("sampling",
                meshTracing != null ? doubleOr(meshTracing.get("sampling"), DEFAULT_SAMPLING) : DEFAULT_SAMPLING);
        }
        return state;
    }

    private static Map<String, Object> readOnlyState(String message) {
        Map<String, Object> state = new LinkedHashMap<>();
        state.put("enabled", false);
        state.put("sampling", DEFAULT_SAMPLING);
        state.put("writable", false);
        state.put("source", null);
        state.put("message", message);
        return state;
    }

    private static Double parseSampling(Object raw) {
        if (raw == null) {
            return null;
        }
        double value;
        if (raw instanceof Number) {
            value = ((Number)raw).doubleValue();
        } else if (raw instanceof String && StringUtils.isNotBlank((String)raw)) {
            try {
                value = Double.parseDouble(((String)raw).trim());
            } catch (NumberFormatException e) {
                throw new ValidationException("sampling must be a number between 0 and 100.");
            }
        } else {
            throw new ValidationException("sampling must be a number between 0 and 100.");
        }
        if (Double.isNaN(value) || value < 0 || value > 100) {
            throw new ValidationException("sampling must be between 0 and 100.");
        }
        return value;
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

    private static String dumpYaml(Map<String, Object> map) {
        DumperOptions options = new DumperOptions();
        options.setDefaultFlowStyle(DumperOptions.FlowStyle.BLOCK);
        return new Yaml(options).dumpAsMap(map);
    }

    private static double doubleOr(Object value, double defaultValue) {
        if (value instanceof Number) {
            return ((Number)value).doubleValue();
        }
        if (value instanceof String) {
            try {
                return Double.parseDouble(((String)value).trim());
            } catch (NumberFormatException e) {
                return defaultValue;
            }
        }
        return defaultValue;
    }

    private static String apiErrorMessage(ApiException e) {
        String body = e.getResponseBody();
        return "K8s API error " + e.getCode()
            + (StringUtils.isNotBlank(body) ? ": " + StringUtils.abbreviate(body, 300) : "");
    }

    /**
     * Locate the byte offset where the last {@code maxLines} lines of the file begin, scanning backwards in blocks so
     * that a huge access log is never read in full. Returns 0 when the file has no more than maxLines lines.
     */
    private static File resolveLogFile() {
        File mounted = new File(ACCESS_LOG_PATH);
        if (mounted.isFile()) {
            return mounted;
        }
        return new File(GATEWAY_LOG_PATH);
    }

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
            int size = (int)Math.min(buf.length, pos);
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
     * Parse one JSON access-log line into a normalized entry, or return null when the line is blank or malformed.
     */
    @SuppressWarnings("unchecked")
    private static Map<String, Object> parseLogLine(String line) {
        if (StringUtils.isBlank(line)) {
            return null;
        }
        try {
            Map<String, Object> node = JSON_MAPPER.readValue(line, Map.class);
            if (!node.containsKey("path") && !node.containsKey("response_code")) {
                return null;
            }
            Map<String, Object> entry = new LinkedHashMap<>();
            entry.put("time", str(node.get("start_time")));
            entry.put("host", str(node.get("authority")));
            entry.put("path", str(node.get("path")));
            entry.put("route", str(node.get("route_name")));
            entry.put("method", str(node.get("method")));
            entry.put("status", intOr(node.get("response_code"), 0));
            entry.put("upstream", str(node.get("upstream_host")));
            entry.put("flags", str(node.get("response_flags")));
            if (node.containsKey("duration")) {
                entry.put("duration", longOr(node.get("duration")));
            }
            if (node.containsKey("bytes_sent")) {
                entry.put("bytesSent", longOr(node.get("bytes_sent")));
            }
            if (node.containsKey("bytes_received")) {
                entry.put("bytesReceived", longOr(node.get("bytes_received")));
            }
            if (node.containsKey("request_id")) {
                entry.put("requestId", str(node.get("request_id")));
            }
            if (node.containsKey("user_agent")) {
                entry.put("userAgent", str(node.get("user_agent")));
            }
            return entry;
        } catch (Exception e) {
            return null;
        }
    }

    private static boolean matchesFilters(Map<String, Object> entry, String host, String path, String route,
        String statusFilter) {
        if (StringUtils.isNotBlank(host)
            && !StringUtils.containsIgnoreCase(str(entry.get("host")), host.trim())) {
            return false;
        }
        if (StringUtils.isNotBlank(path)
            && !StringUtils.containsIgnoreCase(str(entry.get("path")), path.trim())) {
            return false;
        }
        if (StringUtils.isNotBlank(route)
            && !StringUtils.containsIgnoreCase(str(entry.get("route")), route.trim())) {
            return false;
        }
        if (statusFilter != null) {
            int code = (Integer)entry.get("status");
            if (STATUS_CODE_PATTERN.matcher(statusFilter).matches()) {
                return code == Integer.parseInt(statusFilter);
            }
            return code / 100 == statusFilter.charAt(0) - '0';
        }
        return true;
    }

    /**
     * Extract the geo-ip fields from one raw JSON access-log line. Each value is URL-decoded (keeping the original
     * value when decoding fails), trimmed, and normalized so that blank, "-" and "unknown" become null. Returns
     * null when the line carries no usable geo field.
     */
    @SuppressWarnings("unchecked")
    private static String[] parseGeoLine(String line) {
        Map<String, Object> node;
        try {
            node = JSON_MAPPER.readValue(line, Map.class);
        } catch (Exception e) {
            return null;
        }
        String country = geoValue(node, "geo_country");
        String province = geoValue(node, "geo_province");
        String city = geoValue(node, "geo_city");
        if (country == null && province == null && city == null) {
            return null;
        }
        return new String[] {country, province, city};
    }

    private static String geoValue(Map<String, Object> node, String key) {
        Object raw = node.get(key);
        if (raw == null) {
            return null;
        }
        String value = String.valueOf(raw);
        String decoded;
        try {
            decoded = URLDecoder.decode(value, StandardCharsets.UTF_8.name());
        } catch (IllegalArgumentException | UnsupportedEncodingException e) {
            // Not valid URL-encoded text: keep the original value.
            decoded = value;
        }
        decoded = decoded.trim();
        if (decoded.isEmpty() || "-".equals(decoded) || "unknown".equalsIgnoreCase(decoded)) {
            return null;
        }
        // Skip unresolved Envoy command operators (logged when the geo-ip plugin did not run for a request).
        if (decoded.startsWith("%") || decoded.contains("%REQ(") || decoded.contains("%FILTER_STATE(")) {
            return null;
        }
        return decoded;
    }

    private static boolean isChina(String country) {
        return CHINA_COUNTRY_NAME.equals(country) || "china".equalsIgnoreCase(country)
            || "cn".equalsIgnoreCase(country);
    }

    /**
     * Turn a name-to-count map into a list of {name, value} items sorted by count descending (name ascending on
     * ties), keeping at most {@code top} items.
     */
    private static List<Map<String, Object>> topGeoCounts(Map<String, Integer> counts, int top) {
        List<Map.Entry<String, Integer>> entries = new ArrayList<>(counts.entrySet());
        entries.sort((a, b) -> {
            int byValue = Integer.compare(b.getValue(), a.getValue());
            return byValue != 0 ? byValue : a.getKey().compareTo(b.getKey());
        });
        List<Map<String, Object>> out = new ArrayList<>();
        for (int i = 0; i < entries.size() && i < top; i++) {
            Map<String, Object> item = new LinkedHashMap<>();
            item.put("name", entries.get(i).getKey());
            item.put("value", entries.get(i).getValue());
            out.add(item);
        }
        return out;
    }

    private static String str(Object value) {
        return value == null ? "" : String.valueOf(value);
    }

    private static int intOr(Object value, int defaultValue) {
        if (value instanceof Number) {
            return ((Number)value).intValue();
        }
        if (value instanceof String) {
            try {
                return Integer.parseInt(((String)value).trim());
            } catch (NumberFormatException e) {
                return defaultValue;
            }
        }
        return defaultValue;
    }

    private static Object longOr(Object value) {
        if (value instanceof Number) {
            return ((Number)value).longValue();
        }
        if (value instanceof String) {
            try {
                return Long.parseLong(((String)value).trim());
            } catch (NumberFormatException e) {
                return value;
            }
        }
        return value;
    }
}
