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

import java.net.URLEncoder;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

import javax.annotation.Resource;

import org.apache.http.client.config.RequestConfig;
import org.apache.http.client.methods.CloseableHttpResponse;
import org.apache.http.client.methods.HttpGet;
import org.apache.http.impl.client.CloseableHttpClient;
import org.apache.http.impl.client.HttpClients;
import org.apache.http.util.EntityUtils;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.http.MediaType;
import org.springframework.http.ResponseEntity;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.RequestMapping;
import org.springframework.web.bind.annotation.RequestParam;
import org.springframework.web.bind.annotation.RestController;

import com.alibaba.higress.console.controller.dto.Response;
import com.alibaba.higress.console.service.MonitorStore;
import com.fasterxml.jackson.core.JsonProcessingException;
import com.fasterxml.jackson.databind.ObjectMapper;

import io.swagger.v3.oas.annotations.Operation;
import io.swagger.v3.oas.annotations.tags.Tag;

/**
 * Built-in monitoring metrics APIs. Proxies Prometheus query/query_range so the monitoring page is fully same-origin
 * and does not depend on any external dashboard container. Also exposes a health endpoint that distinguishes gateway
 * readiness from metrics-source availability, avoiding false "abnormal" reports when Prometheus is down.
 * When the native monitor source is active and the embedded store holds data, the known dashboard/alert PromQL
 * queries are answered from {@link MonitorStore} in the same Prometheus response shape; otherwise the original
 * Prometheus proxy logic is used as a fallback.
 */
@RestController("MetricsController")
@RequestMapping("/v1/metrics")
@Tag(name = "Metrics APIs")
public class MetricsController {

    private static final int TIMEOUT_MS = 8000;
    private static final ObjectMapper JSON_MAPPER = new ObjectMapper();
    private static final Pattern HISTOGRAM_QUANTILE_PATTERN = Pattern.compile("histogram_quantile\\(([0-9.]+),");
    private static final Pattern PROTO_RATE_PATTERN =
        Pattern.compile("sum\\(rate\\(envoy_http_downstream_rq_(http[123])_total");
    private static final Pattern WINDOW_HOURS_PATTERN = Pattern.compile("\\[(\\d+)h\\]");
    // Timestamps below this bound are epoch seconds rather than epoch milliseconds.
    private static final long EPOCH_MS_BOUND = 100000000000L;

    @Value("${higress-console.metrics.prometheus-url:http://172.17.0.1:19090}")
    private String prometheusUrl;

    @Value("${higress-console.metrics.gateway-ready-url:http://127.0.0.1:15020/healthz/ready}")
    private String gatewayReadyUrl;

    private MonitorStore monitorStore;

    @Resource
    public void setMonitorStore(MonitorStore monitorStore) {
        this.monitorStore = monitorStore;
    }

    private final CloseableHttpClient httpClient = HttpClients.custom()
        .setDefaultRequestConfig(RequestConfig.custom()
            .setConnectTimeout(TIMEOUT_MS)
            .setSocketTimeout(TIMEOUT_MS)
            .setConnectionRequestTimeout(TIMEOUT_MS)
            .build())
        .build();

    @GetMapping("/query")
    @Operation(summary = "Instant query against Prometheus (same-origin proxy)")
    public ResponseEntity<String> query(@RequestParam("query") String query) {
        if (useNative()) {
            return ResponseEntity.ok().contentType(MediaType.APPLICATION_JSON).body(nativeInstant(query));
        }
        String url = prometheusUrl + "/api/v1/query?query=" + enc(query);
        return ResponseEntity.ok().contentType(MediaType.APPLICATION_JSON).body(fetchOrEmpty(url));
    }

    @GetMapping("/query_range")
    @Operation(summary = "Range query against Prometheus (same-origin proxy)")
    public ResponseEntity<String> queryRange(@RequestParam("query") String query, @RequestParam("start") String start,
        @RequestParam("end") String end, @RequestParam("step") String step) {
        if (useNative()) {
            return ResponseEntity.ok().contentType(MediaType.APPLICATION_JSON)
                .body(nativeRange(query, start, end, step));
        }
        String url = prometheusUrl + "/api/v1/query_range?query=" + enc(query) + "&start=" + enc(start) + "&end="
            + enc(end) + "&step=" + enc(step);
        return ResponseEntity.ok().contentType(MediaType.APPLICATION_JSON).body(fetchOrEmpty(url));
    }

    @GetMapping("/health")
    @Operation(summary = "Gateway readiness and metrics-source availability")
    public ResponseEntity<Response<Map<String, Object>>> health() {
        Map<String, Object> data = new LinkedHashMap<>();
        data.put("gatewayUp", probe(gatewayReadyUrl));
        data.put("metricsUp", useNative() || probe(prometheusUrl + "/-/ready"));
        return ResponseEntity.ok(Response.success(data));
    }

    private boolean useNative() {
        return monitorStore.isNativeSource() && monitorStore.hasData();
    }

    /**
     * Answer the known instant PromQL queries from the native store, preserving the Prometheus vector response
     * shape. Unrecognized queries (e.g. container_* resource metrics that Envoy does not expose) degrade to an
     * empty result, exactly like an upstream failure.
     */
    private String nativeInstant(String query) {
        String q = normalize(query);
        long now = System.currentTimeMillis();
        Map<String, Double> latest = monitorStore.latestMinute();
        if ("envoy_server_live".equals(q)) {
            return instantScalar(now, latest.get("server_live"));
        }
        Matcher quantile = HISTOGRAM_QUANTILE_PATTERN.matcher(q);
        if (quantile.find() && q.contains("envoy_http_downstream_rq_time_bucket")) {
            String metric = "latency_p" + Math.round(Double.parseDouble(quantile.group(1)) * 100);
            return instantScalar(now, latest.get(metric));
        }
        if (q.contains("sumby(http_conn_manager_prefix)") && q.contains("envoy_http_downstream_rq_total")) {
            return instantLabeled(now, monitorStore.latestLabeled("qps", "listener"), "http_conn_manager_prefix");
        }
        if (q.contains("sumby(cluster_name)") && (q.contains("envoy_cluster_external_upstream_rq[")
            || q.contains("envoy_cluster_external_upstream_rq_total["))) {
            return instantLabeled(now, monitorStore.latestLabeled("upstream_rq", "cluster"), "cluster_name");
        }
        if (q.contains("sumby(le)") && q.contains("increase(envoy_http_downstream_rq_time_bucket")) {
            Matcher window = WINDOW_HOURS_PATTERN.matcher(q);
            long hours = window.find() ? Long.parseLong(window.group(1)) : 1L;
            Map<String, Double> sums = monitorStore.sumByLabel("rq_time_bucket", now - hours * 3600000L, now, "le");
            return instantLabeled(now, sums, "le");
        }
        if (q.contains("sum(rate(envoy_http_downstream_rq_total")) {
            return instantScalar(now, latest.get("qps"));
        }
        if (q.contains("sum(envoy_http_downstream_cx_active")) {
            return instantScalar(now, latest.get("cx_active"));
        }
        Matcher proto = PROTO_RATE_PATTERN.matcher(q);
        if (proto.find()) {
            return instantScalar(now, latest.get("rq_" + proto.group(1)));
        }
        if (q.contains("sum(rate(envoy_cluster_external_upstream_rq_403")) {
            return instantScalar(now, latest.get("upstream_rq_403"));
        }
        if (q.contains("sum(rate(envoy_cluster_external_upstream_rq_404")) {
            return instantScalar(now, latest.get("upstream_rq_404"));
        }
        if (q.contains("envoy_cluster_external_upstream_rq_5")) {
            return instantScalar(now, latest.get("upstream_rq_5xx"));
        }
        return emptyResult();
    }

    /**
     * Answer the known range PromQL queries from the native store, preserving the Prometheus matrix response shape.
     */
    private String nativeRange(String query, String start, String end, String step) {
        String q = normalize(query);
        long fromMs = parseEpochMs(start);
        long toMs = parseEpochMs(end);
        long stepSeconds = parseStep(step);
        if (fromMs < 0 || toMs < 0 || fromMs > toMs) {
            return emptyMatrix();
        }
        Matcher quantile = HISTOGRAM_QUANTILE_PATTERN.matcher(q);
        if (quantile.find() && q.contains("envoy_http_downstream_rq_time_bucket")) {
            String metric = "latency_p" + Math.round(Double.parseDouble(quantile.group(1)) * 100);
            return rangeSingle(metric, fromMs, toMs, stepSeconds);
        }
        if (q.contains("sumby(http_conn_manager_prefix)") && q.contains("envoy_http_downstream_rq_total")) {
            return rangeLabeled("qps", "listener", "http_conn_manager_prefix", fromMs, toMs, stepSeconds);
        }
        Matcher proto = PROTO_RATE_PATTERN.matcher(q);
        if (proto.find()) {
            return rangeSingle("rq_" + proto.group(1), fromMs, toMs, stepSeconds);
        }
        if (q.contains("sum(rate(envoy_cluster_external_upstream_rq_403")) {
            return rangeSingle("upstream_rq_403", fromMs, toMs, stepSeconds);
        }
        if (q.contains("sum(rate(envoy_cluster_external_upstream_rq_404")) {
            return rangeSingle("upstream_rq_404", fromMs, toMs, stepSeconds);
        }
        if (q.contains("envoy_cluster_external_upstream_rq_5")) {
            return rangeSingle("upstream_rq_5xx", fromMs, toMs, stepSeconds);
        }
        return emptyMatrix();
    }

    private String instantScalar(long now, Double value) {
        if (value == null) {
            return emptyResult();
        }
        List<Map<String, Object>> result = new ArrayList<>();
        result.add(instantItem(new LinkedHashMap<>(), now, value));
        return promResponse("vector", result);
    }

    private String instantLabeled(long now, Map<String, Double> values, String labelName) {
        if (values.isEmpty()) {
            return emptyResult();
        }
        List<Map<String, Object>> result = new ArrayList<>();
        for (Map.Entry<String, Double> entry : values.entrySet()) {
            Map<String, String> metric = new LinkedHashMap<>();
            metric.put(labelName, entry.getKey());
            result.add(instantItem(metric, now, entry.getValue()));
        }
        return promResponse("vector", result);
    }

    private String rangeSingle(String metric, long fromMs, long toMs, long stepSeconds) {
        List<Map<String, Object>> points = monitorStore.series(metric, fromMs, toMs, stepSeconds, "");
        List<Map<String, Object>> result = new ArrayList<>();
        result.add(rangeItem(new LinkedHashMap<>(), points));
        return promResponse("matrix", result);
    }

    private String rangeLabeled(String metric, String labelKey, String labelName, long fromMs, long toMs,
        long stepSeconds) {
        List<Map<String, Object>> rows = monitorStore.seriesLabeled(metric, fromMs, toMs, stepSeconds, labelKey);
        Map<String, List<Map<String, Object>>> grouped = new LinkedHashMap<>();
        String prefix = labelKey + "=";
        for (Map<String, Object> row : rows) {
            String labels = (String)row.get("labels");
            String value = labels != null && labels.startsWith(prefix) ? labels.substring(prefix.length()) : "";
            grouped.computeIfAbsent(value, k -> new ArrayList<>()).add(row);
        }
        List<Map<String, Object>> result = new ArrayList<>();
        for (Map.Entry<String, List<Map<String, Object>>> entry : grouped.entrySet()) {
            Map<String, String> itemMetric = new LinkedHashMap<>();
            itemMetric.put(labelName, entry.getKey());
            result.add(rangeItem(itemMetric, entry.getValue()));
        }
        return promResponse("matrix", result);
    }

    private static Map<String, Object> instantItem(Map<String, String> metric, long nowMs, double value) {
        Map<String, Object> item = new LinkedHashMap<>();
        item.put("metric", metric);
        item.put("value", new Object[] {nowMs / 1000d, String.valueOf(value)});
        return item;
    }

    private static Map<String, Object> rangeItem(Map<String, String> metric, List<Map<String, Object>> points) {
        List<Object[]> values = new ArrayList<>();
        for (Map<String, Object> point : points) {
            values.add(new Object[] {(Long)point.get("ts") / 1000d, String.valueOf(point.get("value"))});
        }
        Map<String, Object> item = new LinkedHashMap<>();
        item.put("metric", metric);
        item.put("values", values);
        return item;
    }

    private static String promResponse(String resultType, List<Map<String, Object>> result) {
        Map<String, Object> data = new LinkedHashMap<>();
        data.put("resultType", resultType);
        data.put("result", result);
        Map<String, Object> body = new LinkedHashMap<>();
        body.put("status", "success");
        body.put("data", data);
        try {
            return JSON_MAPPER.writeValueAsString(body);
        } catch (JsonProcessingException e) {
            return emptyResult();
        }
    }

    private static String normalize(String query) {
        return query == null ? "" : query.replaceAll("\\s+", "");
    }

    private static long parseEpochMs(String value) {
        try {
            double raw = Double.parseDouble(value.trim());
            if (Double.isNaN(raw) || Double.isInfinite(raw) || raw < 0) {
                return -1L;
            }
            long ts = (long)raw;
            return ts < EPOCH_MS_BOUND ? ts * 1000L : ts;
        } catch (Exception e) {
            return -1L;
        }
    }

    private static long parseStep(String step) {
        try {
            long seconds = (long)Double.parseDouble(step.trim());
            return Math.max(seconds, 1L);
        } catch (Exception e) {
            return 60L;
        }
    }

    private static String emptyMatrix() {
        return "{\"status\":\"error\",\"data\":{\"resultType\":\"matrix\",\"result\":[]}}";
    }

    private boolean probe(String url) {
        HttpGet get = new HttpGet(url);
        try (CloseableHttpResponse resp = httpClient.execute(get)) {
            int code = resp.getStatusLine().getStatusCode();
            EntityUtils.consumeQuietly(resp.getEntity());
            return code >= 200 && code < 300;
        } catch (Exception e) {
            return false;
        }
    }

    private String fetchOrEmpty(String url) {
        HttpGet get = new HttpGet(url);
        try (CloseableHttpResponse resp = httpClient.execute(get)) {
            String body = resp.getEntity() == null ? "" : EntityUtils.toString(resp.getEntity(), StandardCharsets.UTF_8);
            int code = resp.getStatusLine().getStatusCode();
            if (code >= 200 && code < 300 && !body.isEmpty()) {
                return body;
            }
            return emptyResult();
        } catch (Exception e) {
            return emptyResult();
        }
    }

    private static String emptyResult() {
        return "{\"status\":\"error\",\"data\":{\"resultType\":\"vector\",\"result\":[]}}";
    }

    private static String enc(String v) {
        try {
            return URLEncoder.encode(v, StandardCharsets.UTF_8.name());
        } catch (Exception e) {
            return v;
        }
    }
}
