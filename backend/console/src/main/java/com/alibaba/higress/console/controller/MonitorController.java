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

import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.regex.Pattern;

import javax.annotation.Resource;

import org.apache.commons.lang3.StringUtils;
import org.springframework.http.ResponseEntity;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.PutMapping;
import org.springframework.web.bind.annotation.RequestBody;
import org.springframework.web.bind.annotation.RequestMapping;
import org.springframework.web.bind.annotation.RequestParam;
import org.springframework.web.bind.annotation.RestController;

import com.alibaba.higress.console.controller.dto.Response;
import com.alibaba.higress.console.service.MonitorStore;
import com.alibaba.higress.sdk.exception.ValidationException;

import io.swagger.v3.oas.annotations.Operation;
import io.swagger.v3.oas.annotations.tags.Tag;

/**
 * Native monitoring query APIs backed by the embedded SQLite store ({@link MonitorStore}). All endpoints reuse the
 * standard Response envelope and the existing session authentication. Settings (source switch and retention days)
 * are persisted in the meta table and take effect immediately, including for the legacy metrics / WAF /
 * observability endpoints that route to the native store when it holds data.
 */
@RestController("MonitorController")
@RequestMapping("/v1/monitor")
@Tag(name = "Monitor APIs")
public class MonitorController {

    private static final int LOG_LIMIT_DEFAULT = 50;
    private static final int LOG_LIMIT_MAX = 500;
    private static final int CONNECTION_LIMIT_DEFAULT = 50;
    private static final int CONNECTION_LIMIT_MAX = 500;
    private static final int TOP_LIMIT_DEFAULT = 10;
    private static final int TOP_LIMIT_MAX = 100;
    private static final long DEFAULT_STEP_SECONDS = 60L;
    private static final long MAX_STEP_SECONDS = 86400L;
    private static final int MAX_RETENTION_DAYS = 3650;
    // Timestamps below this bound are epoch seconds rather than epoch milliseconds.
    private static final long EPOCH_MS_BOUND = 100000000000L;
    private static final Pattern STATUS_CLASS_PATTERN = Pattern.compile("^[1-5][xX]{2}$");
    private static final Pattern STATUS_CODE_PATTERN = Pattern.compile("^\\d{3}$");

    private MonitorStore monitorStore;

    @Resource
    public void setMonitorStore(MonitorStore monitorStore) {
        this.monitorStore = monitorStore;
    }

    @GetMapping("/overview")
    @Operation(summary = "Latest minute-bucket overview (QPS / connections / error ratio / latency) plus store status")
    public ResponseEntity<Response<Map<String, Object>>> overview() {
        Map<String, Object> data = monitorStore.overview();
        data.put("source", monitorStore.getEffectiveSource());
        data.putAll(monitorStore.dbStatus());
        return ResponseEntity.ok(Response.success(data));
    }

    @GetMapping("/series")
    @Operation(summary = "Range series of a stored metric aggregated into step-sized buckets (epoch ms timestamps)")
    public ResponseEntity<Response<Map<String, Object>>> series(
        @RequestParam("metric") String metric,
        @RequestParam("from") String from,
        @RequestParam("to") String to,
        @RequestParam(value = "step", required = false, defaultValue = "60") long step,
        @RequestParam(value = "labels", required = false) String labels) {
        if (StringUtils.isBlank(metric)) {
            throw new ValidationException("metric is required.");
        }
        long fromMs = epochMs(from, "from");
        long toMs = epochMs(to, "to");
        if (fromMs > toMs) {
            throw new ValidationException("from must not be after to.");
        }
        long stepSeconds = Math.min(Math.max(step, 1L), MAX_STEP_SECONDS);
        List<Map<String, Object>> points = monitorStore.series(metric.trim(), fromMs, toMs, stepSeconds,
            StringUtils.trimToEmpty(labels));
        Map<String, Object> data = new LinkedHashMap<>();
        data.put("metric", metric.trim());
        data.put("from", fromMs);
        data.put("to", toMs);
        data.put("step", stepSeconds);
        data.put("points", points);
        return ResponseEntity.ok(Response.success(data));
    }

    @GetMapping("/logs")
    @Operation(summary = "Access log search from the native store, newest first")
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
        List<Map<String, Object>> rows = monitorStore.logs(host, path, statusFilter, route, max);
        for (Map<String, Object> row : rows) {
            row.put("time", MonitorStore.isoTime((Long)row.get("ts")));
        }
        return ResponseEntity.ok(Response.success(rows));
    }

    @GetMapping("/connections")
    @Operation(summary = "Connection events (open/close/fail/tls_fail) from the native store, newest first")
    public ResponseEntity<Response<List<Map<String, Object>>>> connections(
        @RequestParam(value = "limit", required = false, defaultValue = "50") int limit,
        @RequestParam(value = "event", required = false) String event) {
        int max = limit <= 0 ? CONNECTION_LIMIT_DEFAULT : Math.min(limit, CONNECTION_LIMIT_MAX);
        String eventFilter = StringUtils.trimToNull(event);
        if (eventFilter != null) {
            eventFilter = eventFilter.toLowerCase();
            if (!"open".equals(eventFilter) && !"close".equals(eventFilter) && !"fail".equals(eventFilter)
                && !"tls_fail".equals(eventFilter)) {
                throw new ValidationException(
                    "Invalid event filter: " + event + ". Use open, close, fail or tls_fail.");
            }
        }
        List<Map<String, Object>> rows = monitorStore.connections(max, eventFilter);
        for (Map<String, Object> row : rows) {
            row.put("time", MonitorStore.isoTime((Long)row.get("ts")));
        }
        return ResponseEntity.ok(Response.success(rows));
    }

    @GetMapping("/top")
    @Operation(summary = "Service/route ranking over the last 24h of access logs (by=qps|errors|latency)")
    public ResponseEntity<Response<List<Map<String, Object>>>> top(
        @RequestParam(value = "by", required = false, defaultValue = "qps") String by,
        @RequestParam(value = "limit", required = false, defaultValue = "10") int limit) {
        String dimension = StringUtils.trimToEmpty(by).toLowerCase();
        if (!"qps".equals(dimension) && !"errors".equals(dimension) && !"latency".equals(dimension)) {
            throw new ValidationException("Invalid by dimension: " + by + ". Use qps, errors or latency.");
        }
        int max = limit <= 0 ? TOP_LIMIT_DEFAULT : Math.min(limit, TOP_LIMIT_MAX);
        return ResponseEntity.ok(Response.success(monitorStore.top(dimension, max)));
    }

    @GetMapping("/geo")
    @Operation(summary = "Visitor geography aggregated from the geo-ip fields of stored access logs (last 24h)")
    public ResponseEntity<Response<Map<String, Object>>> geo() {
        return ResponseEntity.ok(Response.success(monitorStore.geo()));
    }

    @GetMapping("/settings")
    @Operation(summary = "Monitoring settings (source switch, retention days) and read-only store status")
    public ResponseEntity<Response<Map<String, Object>>> settings() {
        return ResponseEntity.ok(Response.success(buildSettings()));
    }

    @PutMapping("/settings")
    @Operation(summary = "Update monitoring settings: source=native|prometheus and retention days (1..3650)")
    public ResponseEntity<Response<Map<String, Object>>> updateSettings(@RequestBody Map<String, Object> body) {
        if (body == null || body.isEmpty()) {
            throw new ValidationException("Nothing to update: provide source and/or retention days.");
        }
        boolean updated = false;
        if (body.containsKey("source")) {
            String source = StringUtils.trimToEmpty(String.valueOf(body.get("source"))).toLowerCase();
            if (!MonitorStore.SOURCE_NATIVE.equals(source) && !MonitorStore.SOURCE_PROMETHEUS.equals(source)) {
                throw new ValidationException("Invalid source: " + body.get("source")
                    + ". Use native or prometheus.");
            }
            monitorStore.metaSet(MonitorStore.META_SOURCE, source);
            updated = true;
        }
        if (body.containsKey("metricsRetentionDays")) {
            monitorStore.metaSet(MonitorStore.META_METRICS_RETENTION_DAYS,
                String.valueOf(retentionDays(body.get("metricsRetentionDays"), "metricsRetentionDays")));
            updated = true;
        }
        if (body.containsKey("logRetentionDays")) {
            monitorStore.metaSet(MonitorStore.META_LOG_RETENTION_DAYS,
                String.valueOf(retentionDays(body.get("logRetentionDays"), "logRetentionDays")));
            updated = true;
        }
        if (!updated) {
            throw new ValidationException(
                "Nothing to update: provide source, metricsRetentionDays and/or logRetentionDays.");
        }
        return ResponseEntity.ok(Response.success(buildSettings()));
    }

    private Map<String, Object> buildSettings() {
        Map<String, Object> data = new LinkedHashMap<>();
        data.put("source", monitorStore.getEffectiveSource());
        data.put("metricsRetentionDays", monitorStore.getMetricsRetentionDays());
        data.put("logRetentionDays", monitorStore.getLogRetentionDays());
        data.putAll(monitorStore.dbStatus());
        return data;
    }

    private static int retentionDays(Object value, String field) {
        long days;
        if (value instanceof Number) {
            double raw = ((Number)value).doubleValue();
            if (raw != Math.floor(raw)) {
                throw new ValidationException(field + " must be an integer between 1 and " + MAX_RETENTION_DAYS
                    + ".");
            }
            days = (long)raw;
        } else if (value instanceof String && StringUtils.isNotBlank((String)value)) {
            try {
                days = Long.parseLong(((String)value).trim());
            } catch (NumberFormatException e) {
                throw new ValidationException(field + " must be an integer between 1 and " + MAX_RETENTION_DAYS
                    + ".");
            }
        } else {
            throw new ValidationException(field + " must be an integer between 1 and " + MAX_RETENTION_DAYS + ".");
        }
        if (days < 1 || days > MAX_RETENTION_DAYS) {
            throw new ValidationException(field + " must be between 1 and " + MAX_RETENTION_DAYS + ".");
        }
        return (int)days;
    }

    private static long epochMs(String value, String field) {
        double raw;
        try {
            raw = Double.parseDouble(StringUtils.trimToEmpty(value));
        } catch (NumberFormatException e) {
            throw new ValidationException(field + " must be an epoch timestamp (ms or seconds).");
        }
        if (Double.isNaN(raw) || Double.isInfinite(raw) || raw < 0) {
            throw new ValidationException(field + " must be a non-negative epoch timestamp.");
        }
        long ts = (long)raw;
        return ts < EPOCH_MS_BOUND ? ts * 1000L : ts;
    }
}