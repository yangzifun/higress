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
package com.alibaba.higress.console.service;

import java.io.BufferedReader;
import java.io.File;
import java.io.IOException;
import java.io.InputStreamReader;
import java.io.RandomAccessFile;
import java.io.UnsupportedEncodingException;
import java.net.HttpURLConnection;
import java.net.URL;
import java.net.URLDecoder;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Paths;
import java.text.ParseException;
import java.text.SimpleDateFormat;
import java.util.ArrayList;
import java.util.HashMap;
import java.util.HashSet;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Set;
import java.util.TimeZone;
import java.util.TreeMap;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

import javax.annotation.PostConstruct;
import javax.annotation.Resource;

import org.apache.commons.lang3.StringUtils;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.scheduling.annotation.Scheduled;
import org.springframework.stereotype.Service;

import com.fasterxml.jackson.databind.ObjectMapper;

import lombok.extern.slf4j.Slf4j;

/**
 * Built-in native monitoring collector. Every 15s it scrapes the Envoy admin Prometheus endpoint, diffs counter
 * snapshots into per-second rates (gauges keep the last value, histogram buckets yield p50/p90/p99 estimates) and
 * upserts minute buckets into {@link MonitorStore}. On the same 15s cycle it reads cgroup memory/CPU counters
 * (v2 with a v1 fallback) to collect container resource metrics natively, replacing cadvisor. Every 5s it
 * incrementally tails the gateway access log (offset persisted in meta), inserts access rows and derives connection
 * open/close/fail/tls_fail events. Every hour it prunes expired data according to the configured retention.
 */
@Slf4j
@Service
public class MonitorCollector {

    private static final String HTTP_DOWNSTREAM_PREFIX = "envoy_http_downstream_";
    private static final String CLUSTER_UPSTREAM_PREFIX = "envoy_cluster_upstream_";
    private static final String CLUSTER_EXTERNAL_PREFIX = "envoy_cluster_external_upstream_";
    private static final int HTTP_TIMEOUT_MS = 5000;
    private static final long MAX_INGEST_BYTES = 8L * 1024L * 1024L;
    private static final String CGROUP_ROOT = "/sys/fs/cgroup";
    // cgroup v1 reports a value close to Long.MAX_VALUE when no memory limit is set.
    private static final long CGROUP_V1_UNLIMITED_MEMORY = Long.MAX_VALUE / 2;
    private static final long DEFAULT_CPU_PERIOD_US = 100000L;
    private static final Pattern LABEL_PATTERN = Pattern.compile("(\\w+)=\"((?:[^\"\\\\]|\\\\.)*)\"");
    private static final String[] START_TIME_PATTERNS = {
        "yyyy-MM-dd'T'HH:mm:ss.SSS'Z'",
        "yyyy-MM-dd'T'HH:mm:ss'Z'",
        "yyyy-MM-dd'T'HH:mm:ss.SSSXXX",
        "yyyy-MM-dd'T'HH:mm:ssXXX"
    };
    private static final ObjectMapper JSON_MAPPER = new ObjectMapper();

    @Value("${higress-console.monitor.scrape-url:http://127.0.0.1:15020/stats/prometheus}")
    private String scrapeUrl;

    @Value("${higress-console.monitor.access-log-path:/var/log/proxy/access.log}")
    private String accessLogPath;

    @Value("${higress-console.monitor.biz-listener-pattern:outbound_0.0.0.0_8080|outbound_0.0.0.0_8443}")
    private String bizListenerPattern;

    private MonitorStore monitorStore;

    private Pattern bizPattern;

    // Counter snapshot of the previous scrape, keyed by metric name + sorted labels.
    private final Map<String, Double> prevCounters = new HashMap<>();
    // Previous cumulative histogram bucket sums (le -> value) for business listeners.
    private final Map<String, Double> prevBuckets = new HashMap<>();
    private long prevScrapeTs;
    private long currentMinute = -1L;
    // key "metric|labels" -> [sum of per-scrape rates, number of scrapes]; averaged into the minute bucket.
    private final Map<String, double[]> minuteRateAccum = new HashMap<>();
    // key "metric|labels" -> accumulated counter delta within the minute (count metrics).
    private final Map<String, Double> minuteCountAccum = new HashMap<>();
    // Previous cgroup CPU snapshot (cumulative usage in microseconds) and its wall-clock time, kept in memory only.
    private long prevContainerCpuUsec = -1L;
    private long prevContainerTs;
    // Minute accumulator for container CPU percent, averaged into the minute bucket like the other rate metrics.
    private long containerCpuMinute = -1L;
    private double containerCpuSum;
    private int containerCpuSamples;

    @Resource
    public void setMonitorStore(MonitorStore monitorStore) {
        this.monitorStore = monitorStore;
    }

    @PostConstruct
    public void init() {
        try {
            bizPattern = Pattern.compile(bizListenerPattern);
        } catch (Exception e) {
            log.warn("Invalid biz listener pattern {}: {}", bizListenerPattern, e.getMessage());
            bizPattern = Pattern.compile("outbound_0.0.0.0_8080|outbound_0.0.0.0_8443");
        }
    }

    @Scheduled(fixedDelay = 15000)
    public synchronized void scrapeMetrics() {
        if (!monitorStore.isAvailable()) {
            return;
        }
        String body = fetch(scrapeUrl);
        if (body == null) {
            return;
        }
        long now = System.currentTimeMillis();
        long tsMin = now / 60000L * 60000L;
        if (tsMin != currentMinute) {
            minuteRateAccum.clear();
            minuteCountAccum.clear();
            currentMinute = tsMin;
        }
        double elapsed = prevScrapeTs > 0 ? (now - prevScrapeTs) / 1000d : 0d;

        Map<String, Double> gaugeValues = new LinkedHashMap<>();
        Map<String, Double> rateDeltas = new LinkedHashMap<>();
        Map<String, Double> countDeltas = new LinkedHashMap<>();
        Map<String, Double> bucketSums = new LinkedHashMap<>();
        Map<String, Double> newPrevCounters = new HashMap<>();

        for (Sample sample : parsePrometheus(body)) {
            classify(sample, gaugeValues, rateDeltas, countDeltas, bucketSums, newPrevCounters);
        }
        applyBytesFallback(rateDeltas);
        preferExternalUpstream(rateDeltas);

        if (elapsed > 0) {
            for (Map.Entry<String, Double> entry : rateDeltas.entrySet()) {
                String key = entry.getKey();
                double rate = entry.getValue() / elapsed;
                double[] accum = minuteRateAccum.get(key);
                if (accum == null) {
                    accum = new double[2];
                    minuteRateAccum.put(key, accum);
                }
                accum[0] += rate;
                accum[1] += 1;
                String[] parts = splitKey(key);
                monitorStore.upsertMinute(tsMin, parts[0], parts[1], accum[0] / accum[1]);
            }
        }
        for (Map.Entry<String, Double> entry : countDeltas.entrySet()) {
            String key = entry.getKey();
            double total = minuteCountAccum.getOrDefault(key, 0d) + entry.getValue();
            minuteCountAccum.put(key, total);
            String[] parts = splitKey(key);
            monitorStore.upsertMinute(tsMin, parts[0], parts[1], total);
        }
        for (Map.Entry<String, Double> entry : gaugeValues.entrySet()) {
            monitorStore.upsertMinute(tsMin, entry.getKey(), "", entry.getValue());
        }
        collectHistogram(tsMin, bucketSums);

        prevCounters.clear();
        prevCounters.putAll(newPrevCounters);
        prevBuckets.clear();
        prevBuckets.putAll(bucketSums);
        prevScrapeTs = now;
        monitorStore.metaSet(MonitorStore.META_LAST_COLLECT_TS, String.valueOf(now));
    }

    /**
     * Native container resource collection (replaces cadvisor). Runs on the same 15s cycle as the Envoy scrape:
     * reads cgroup v2 files (memory.current / memory.max / cpu.stat usage_usec / cpu.max) with a cgroup v1 fallback
     * (memory.usage_in_bytes / memory.limit_in_bytes / cpuacct.usage / cpu.cfs_quota_us / cpu.cfs_period_us) and
     * upserts container_memory_bytes, container_memory_percent and container_cpu_percent (labels='') into the minute
     * store. CPU percent is diffed from the in-memory snapshot: delta_usec / 1e6 / delta_seconds / cores * 100.
     * Read failures (e.g. non-Linux hosts or missing cgroup files) are skipped silently at debug level.
     */
    @Scheduled(fixedDelay = 15000)
    public synchronized void collectContainerMetrics() {
        if (!monitorStore.isAvailable()) {
            return;
        }
        ContainerSnapshot snapshot = readContainerSnapshot();
        if (snapshot == null) {
            return;
        }
        long now = System.currentTimeMillis();
        long tsMin = now / 60000L * 60000L;
        monitorStore.upsertMinute(tsMin, "container_memory_bytes", "", snapshot.memoryBytes);
        if (snapshot.memoryLimitBytes > 0) {
            monitorStore.upsertMinute(tsMin, "container_memory_percent", "",
                snapshot.memoryBytes / (double)snapshot.memoryLimitBytes * 100d);
        }
        collectContainerCpu(tsMin, now, snapshot);
    }

    @Scheduled(fixedDelay = 5000)
    public synchronized void ingestLogs() {
        if (!monitorStore.isAvailable()) {
            return;
        }
        File file = new File(accessLogPath);
        if (!file.isFile()) {
            return;
        }
        long length = file.length();
        long offset = parseLong(monitorStore.metaGet(MonitorStore.META_LOG_OFFSET), 0L);
        if (length < offset) {
            // Log rotated or truncated: restart from the beginning.
            offset = 0L;
        }
        if (length == offset) {
            return;
        }
        long toRead = Math.min(length - offset, MAX_INGEST_BYTES);
        byte[] buffer = new byte[(int)toRead];
        long newOffset = offset;
        List<Map<String, Object>> accessRows = new ArrayList<>();
        List<Map<String, Object>> connectionEvents = new ArrayList<>();
        try (RandomAccessFile raf = new RandomAccessFile(file, "r")) {
            raf.seek(offset);
            raf.readFully(buffer);
            int lastNewline = -1;
            for (int i = buffer.length - 1; i >= 0; i--) {
                if (buffer[i] == '\n') {
                    lastNewline = i;
                    break;
                }
            }
            if (lastNewline < 0) {
                // No complete line yet; keep the offset and retry on the next cycle.
                return;
            }
            newOffset = offset + lastNewline + 1;
            String text = new String(buffer, 0, lastNewline + 1, StandardCharsets.UTF_8);
            Set<String> openedInBatch = new HashSet<>();
            for (String line : text.split("\n")) {
                parseAccessLine(line, accessRows, connectionEvents, openedInBatch);
            }
        } catch (IOException e) {
            log.warn("Failed to read access log {}: {}", accessLogPath, e.getMessage());
            return;
        }
        monitorStore.insertAccessBatch(accessRows);
        monitorStore.insertConnectionBatch(connectionEvents);
        // Offset is persisted after the inserts: a crash in between re-ingests the batch (at-least-once).
        monitorStore.metaSet(MonitorStore.META_LOG_OFFSET, String.valueOf(newOffset));
    }

    @Scheduled(fixedDelay = 3600000)
    public synchronized void prune() {
        if (!monitorStore.isAvailable()) {
            return;
        }
        int metricsDays = monitorStore.getMetricsRetentionDays();
        int logDays = monitorStore.getLogRetentionDays();
        int deleted = monitorStore.prune(metricsDays, logDays);
        log.info("Monitor store pruned: {} expired rows removed (metrics {}d, logs {}d)", deleted, metricsDays,
            logDays);
    }

    private void classify(Sample sample, Map<String, Double> gaugeValues, Map<String, Double> rateDeltas,
        Map<String, Double> countDeltas, Map<String, Double> bucketSums, Map<String, Double> newPrevCounters) {
        String name = sample.name;
        if (name.startsWith(HTTP_DOWNSTREAM_PREFIX)) {
            if (!isBizListener(sample.labels)) {
                return;
            }
            String suffix = name.substring(HTTP_DOWNSTREAM_PREFIX.length());
            if ("cx_active".equals(suffix)) {
                gaugeValues.merge("cx_active", sample.value, Double::sum);
                return;
            }
            if ("rq_time_bucket".equals(suffix)) {
                String le = sample.labels.get("le");
                if (le != null) {
                    bucketSums.merge(le, sample.value, Double::sum);
                }
                return;
            }
            double delta = counterDelta(sample, newPrevCounters);
            if (delta < 0) {
                return;
            }
            String prefix = sample.labels.get("http_conn_manager_prefix");
            if ("rq_total".equals(suffix)) {
                addDelta(rateDeltas, "qps", "", delta);
                addDelta(countDeltas, "rq_total_count", "", delta);
                if (prefix != null) {
                    addDelta(rateDeltas, "qps", "listener=" + prefix, delta);
                }
            } else if ("rq_4xx".equals(suffix)) {
                addDelta(rateDeltas, "rq_4xx", "", delta);
                addDelta(countDeltas, "rq_4xx_count", "", delta);
            } else if ("rq_5xx".equals(suffix)) {
                addDelta(rateDeltas, "rq_5xx", "", delta);
                addDelta(countDeltas, "rq_5xx_count", "", delta);
            } else if ("rq_http1_total".equals(suffix)) {
                addDelta(rateDeltas, "rq_http1", "", delta);
            } else if ("rq_http2_total".equals(suffix)) {
                addDelta(rateDeltas, "rq_http2", "", delta);
            } else if ("rq_http3_total".equals(suffix)) {
                addDelta(rateDeltas, "rq_http3", "", delta);
            } else if ("cx_total".equals(suffix)) {
                addDelta(rateDeltas, "cx_total", "", delta);
            } else if ("bytes_sent".equals(suffix)) {
                addDelta(rateDeltas, "bytes_sent_ds", "", delta);
            } else if ("bytes_recv".equals(suffix)) {
                addDelta(rateDeltas, "bytes_recv_ds", "", delta);
            }
        } else if (name.startsWith(CLUSTER_EXTERNAL_PREFIX)) {
            String suffix = name.substring(CLUSTER_EXTERNAL_PREFIX.length());
            double delta = counterDelta(sample, newPrevCounters);
            if (delta < 0) {
                return;
            }
            String cluster = sample.labels.get("cluster_name");
            if ("rq_403".equals(suffix)) {
                addDelta(rateDeltas, "upstream_rq_403", "", delta);
                addDelta(countDeltas, "upstream_rq_403_count", "", delta);
            } else if ("rq_404".equals(suffix)) {
                addDelta(rateDeltas, "upstream_rq_404", "", delta);
            } else if ("rq_5xx".equals(suffix)) {
                addDelta(rateDeltas, "upstream_rq_5xx", "", delta);
            } else if ("rq_total".equals(suffix) || "rq".equals(suffix)) {
                addDelta(rateDeltas, "upstream_rq_ext", "", delta);
                if (cluster != null) {
                    addDelta(rateDeltas, "upstream_rq_ext", "cluster=" + cluster, delta);
                }
            }
        } else if (name.startsWith(CLUSTER_UPSTREAM_PREFIX)) {
            String suffix = name.substring(CLUSTER_UPSTREAM_PREFIX.length());
            if ("cx_active".equals(suffix)) {
                gaugeValues.merge("upstream_cx_active", sample.value, Double::sum);
                return;
            }
            double delta = counterDelta(sample, newPrevCounters);
            if (delta < 0) {
                return;
            }
            String cluster = sample.labels.get("cluster_name");
            if ("cx_total".equals(suffix)) {
                addDelta(rateDeltas, "upstream_cx_total", "", delta);
            } else if ("cx_connect_fail".equals(suffix)) {
                addDelta(rateDeltas, "cx_fail", "", delta);
            } else if ("rq_total".equals(suffix)) {
                addDelta(rateDeltas, "upstream_rq_reg", "", delta);
                if (cluster != null) {
                    addDelta(rateDeltas, "upstream_rq_reg", "cluster=" + cluster, delta);
                }
            } else if ("cx_tx_bytes_total".equals(suffix)) {
                addDelta(rateDeltas, "bytes_sent_up", "", delta);
            } else if ("cx_rx_bytes_total".equals(suffix)) {
                addDelta(rateDeltas, "bytes_recv_up", "", delta);
            }
        } else if ("envoy_listener_ssl_handshake".equals(name) || "envoy_server_ssl_handshake".equals(name)) {
            double delta = counterDelta(sample, newPrevCounters);
            if (delta >= 0) {
                addDelta(rateDeltas, "tls_handshake", "", delta);
            }
        } else if ("envoy_server_live".equals(name)) {
            gaugeValues.put("server_live", sample.value);
        } else if ("envoy_server_memory_allocated".equals(name)) {
            gaugeValues.put("server_memory_allocated", sample.value);
        }
    }

    /**
     * Diff a counter sample against the previous scrape snapshot. Returns -1 when no previous value exists yet
     * (first scrape); a negative raw diff is treated as a counter reset and the current value is used as the delta.
     */
    private double counterDelta(Sample sample, Map<String, Double> newPrevCounters) {
        String key = sampleKey(sample);
        Double prev = prevCounters.get(key);
        newPrevCounters.put(key, sample.value);
        if (prev == null) {
            return -1d;
        }
        return sample.value >= prev ? sample.value - prev : sample.value;
    }

    private void collectHistogram(long tsMin, Map<String, Double> bucketSums) {
        if (prevBuckets.isEmpty() || bucketSums.isEmpty()) {
            return;
        }
        TreeMap<Double, Double> cumulative = new TreeMap<>();
        for (Map.Entry<String, Double> entry : bucketSums.entrySet()) {
            String le = entry.getKey();
            Double prev = prevBuckets.get(le);
            if (prev == null) {
                continue;
            }
            double delta = entry.getValue() >= prev ? entry.getValue() - prev : entry.getValue();
            double total = minuteCountAccum.getOrDefault("rq_time_bucket|le=" + le, 0d) + delta;
            minuteCountAccum.put("rq_time_bucket|le=" + le, total);
            monitorStore.upsertMinute(tsMin, "rq_time_bucket", "le=" + le, total);
            cumulative.put(parseLe(le), delta);
        }
        if (cumulative.isEmpty()) {
            return;
        }
        double total = cumulative.lastEntry().getValue();
        if (total <= 0) {
            return;
        }
        estimateAndStore(tsMin, cumulative, 0.5, "latency_p50");
        estimateAndStore(tsMin, cumulative, 0.9, "latency_p90");
        estimateAndStore(tsMin, cumulative, 0.99, "latency_p99");
    }

    private void estimateAndStore(long tsMin, TreeMap<Double, Double> cumulative, double quantile, String metric) {
        double estimate = estimateQuantile(cumulative, quantile);
        if (Double.isNaN(estimate)) {
            return;
        }
        String key = metric + "|";
        double[] accum = minuteRateAccum.get(key);
        if (accum == null) {
            accum = new double[2];
            minuteRateAccum.put(key, accum);
        }
        accum[0] += estimate;
        accum[1] += 1;
        monitorStore.upsertMinute(tsMin, metric, "", accum[0] / accum[1]);
    }

    /**
     * Prometheus-style histogram quantile: interpolate within the bucket where the cumulative count crosses
     * q * total. When the target falls into the +Inf bucket, the highest finite boundary is returned.
     */
    private static double estimateQuantile(TreeMap<Double, Double> cumulative, double quantile) {
        double total = cumulative.lastEntry().getValue();
        if (total <= 0) {
            return Double.NaN;
        }
        double target = quantile * total;
        double prevLe = 0d;
        double prevCum = 0d;
        for (Map.Entry<Double, Double> entry : cumulative.entrySet()) {
            double le = entry.getKey();
            double cum = entry.getValue();
            if (cum >= target) {
                if (Double.isInfinite(le)) {
                    return prevLe;
                }
                if (cum <= prevCum) {
                    return le;
                }
                return prevLe + (le - prevLe) * (target - prevCum) / (cum - prevCum);
            }
            prevLe = le;
            prevCum = cum;
        }
        return prevLe;
    }

    private static double parseLe(String le) {
        if ("+Inf".equals(le)) {
            return Double.POSITIVE_INFINITY;
        }
        try {
            return Double.parseDouble(le);
        } catch (NumberFormatException e) {
            return Double.POSITIVE_INFINITY;
        }
    }

    /**
     * Prefer downstream byte counters; fall back to upstream connection byte counters when the Envoy build does
     * not expose downstream bytes.
     */
    private static void applyBytesFallback(Map<String, Double> rateDeltas) {
        renameIfAbsent(rateDeltas, "bytes_sent_ds|", "bytes_sent_up|", "bytes_sent|");
        renameIfAbsent(rateDeltas, "bytes_recv_ds|", "bytes_recv_up|", "bytes_recv|");
        rateDeltas.remove("bytes_sent_ds|");
        rateDeltas.remove("bytes_recv_ds|");
        rateDeltas.remove("bytes_sent_up|");
        rateDeltas.remove("bytes_recv_up|");
    }

    private static void renameIfAbsent(Map<String, Double> map, String preferred, String fallback, String target) {
        Double value = map.get(preferred);
        if (value == null) {
            value = map.get(fallback);
        }
        if (value != null) {
            map.put(target, value);
        }
    }

    /**
     * Prefer the external upstream request family when present; otherwise use the regular cluster family. The
     * losing family's keys are suppressed so upstream QPS is never double counted.
     */
    private static void preferExternalUpstream(Map<String, Double> rateDeltas) {
        boolean hasExternal = false;
        for (String key : rateDeltas.keySet()) {
            if (key.startsWith("upstream_rq_ext|")) {
                hasExternal = true;
                break;
            }
        }
        Map<String, Double> renamed = new LinkedHashMap<>();
        for (Map.Entry<String, Double> entry : rateDeltas.entrySet()) {
            String key = entry.getKey();
            if (key.startsWith("upstream_rq_ext|")) {
                renamed.put("upstream_rq|" + key.substring("upstream_rq_ext|".length()), entry.getValue());
            } else if (key.startsWith("upstream_rq_reg|") && !hasExternal) {
                renamed.put("upstream_rq|" + key.substring("upstream_rq_reg|".length()), entry.getValue());
            }
        }
        rateDeltas.keySet().removeIf(k -> k.startsWith("upstream_rq_ext|") || k.startsWith("upstream_rq_reg|"));
        rateDeltas.putAll(renamed);
    }

    private boolean isBizListener(Map<String, String> labels) {
        String prefix = labels.get("http_conn_manager_prefix");
        return prefix == null || bizPattern.matcher(prefix).matches();
    }

    private static void addDelta(Map<String, Double> deltas, String metric, String labels, double delta) {
        deltas.merge(metric + "|" + labels, delta, Double::sum);
    }

    private static String[] splitKey(String key) {
        int sep = key.indexOf('|');
        return new String[] {key.substring(0, sep), key.substring(sep + 1)};
    }

    private static String sampleKey(Sample sample) {
        StringBuilder sb = new StringBuilder(sample.name).append('{');
        TreeMap<String, String> sorted = new TreeMap<>(sample.labels);
        boolean first = true;
        for (Map.Entry<String, String> entry : sorted.entrySet()) {
            if (!first) {
                sb.append(',');
            }
            first = false;
            sb.append(entry.getKey()).append('=').append(entry.getValue());
        }
        return sb.append('}').toString();
    }

    private static List<Sample> parsePrometheus(String body) {
        List<Sample> samples = new ArrayList<>();
        for (String rawLine : body.split("\n")) {
            String line = rawLine.trim();
            if (line.isEmpty() || line.charAt(0) == '#') {
                continue;
            }
            String name;
            Map<String, String> labels = new HashMap<>();
            String valuePart;
            int brace = line.indexOf('{');
            if (brace >= 0) {
                int close = line.lastIndexOf('}');
                if (close < brace) {
                    continue;
                }
                name = line.substring(0, brace).trim();
                Matcher matcher = LABEL_PATTERN.matcher(line.substring(brace + 1, close));
                while (matcher.find()) {
                    labels.put(matcher.group(1), unescape(matcher.group(2)));
                }
                valuePart = line.substring(close + 1).trim();
            } else {
                int space = line.indexOf(' ');
                if (space < 0) {
                    continue;
                }
                name = line.substring(0, space).trim();
                valuePart = line.substring(space + 1).trim();
            }
            int space = valuePart.indexOf(' ');
            if (space > 0) {
                valuePart = valuePart.substring(0, space);
            }
            double value;
            try {
                value = Double.parseDouble(valuePart);
            } catch (NumberFormatException e) {
                continue;
            }
            if (Double.isFinite(value)) {
                samples.add(new Sample(name, labels, value));
            }
        }
        return samples;
    }

    private static String unescape(String value) {
        if (value.indexOf('\\') < 0) {
            return value;
        }
        StringBuilder sb = new StringBuilder();
        for (int i = 0; i < value.length(); i++) {
            char c = value.charAt(i);
            if (c == '\\' && i + 1 < value.length()) {
                char next = value.charAt(++i);
                sb.append(next == 'n' ? '\n' : next);
            } else {
                sb.append(c);
            }
        }
        return sb.toString();
    }

    private String fetch(String url) {
        HttpURLConnection connection = null;
        try {
            connection = (HttpURLConnection)new URL(url).openConnection();
            connection.setConnectTimeout(HTTP_TIMEOUT_MS);
            connection.setReadTimeout(HTTP_TIMEOUT_MS);
            connection.setRequestMethod("GET");
            int code = connection.getResponseCode();
            if (code < 200 || code >= 300) {
                log.debug("Monitor scrape returned HTTP {} from {}", code, url);
                return null;
            }
            StringBuilder sb = new StringBuilder();
            try (BufferedReader reader = new BufferedReader(
                new InputStreamReader(connection.getInputStream(), StandardCharsets.UTF_8))) {
                String line;
                while ((line = reader.readLine()) != null) {
                    sb.append(line).append('\n');
                }
            }
            return sb.toString();
        } catch (IOException e) {
            log.debug("Monitor scrape failed for {}: {}", url, e.getMessage());
            return null;
        } finally {
            if (connection != null) {
                connection.disconnect();
            }
        }
    }

    @SuppressWarnings("unchecked")
    private void parseAccessLine(String line, List<Map<String, Object>> accessRows,
        List<Map<String, Object>> connectionEvents, Set<String> openedInBatch) {
        if (StringUtils.isBlank(line)) {
            return;
        }
        Map<String, Object> node;
        try {
            node = JSON_MAPPER.readValue(line, Map.class);
        } catch (Exception e) {
            return;
        }
        if (node == null || (!node.containsKey("path") && !node.containsKey("response_code"))) {
            return;
        }
        long ts = parseStartTime(str(node.get("start_time")));
        String flags = dashToEmpty(str(node.get("response_flags")));
        String termination = dashToEmpty(str(node.get("connection_termination_details")));
        String tlsReason = dashToEmpty(str(node.get("upstream_transport_failure_reason")));
        String connectionId = dashToEmpty(str(node.get("connection_id")));
        String downstreamRemote = firstNonBlank(node.get("downstream_remote_address"), node.get("downstream_remote"));
        String sni = dashToEmpty(str(node.get("requested_server_name")));
        String protocol = str(node.get("protocol"));

        Map<String, Object> row = new LinkedHashMap<>();
        row.put("ts", ts);
        row.put("host", str(node.get("authority")));
        row.put("path", str(node.get("path")));
        row.put("method", str(node.get("method")));
        row.put("status", intOr(node.get("response_code"), 0));
        row.put("route", str(node.get("route_name")));
        row.put("duration_ms", longOrNull(node.get("duration")));
        row.put("bytes_sent", longOrNull(node.get("bytes_sent")));
        row.put("bytes_received", longOrNull(node.get("bytes_received")));
        row.put("downstream_remote", downstreamRemote);
        row.put("upstream_host", str(node.get("upstream_host")));
        row.put("connection_id", connectionId);
        row.put("sni", sni);
        row.put("protocol", protocol);
        row.put("response_flags", flags);
        row.put("termination_details", termination);
        row.put("geo_country", geoValue(node, "geo_country"));
        row.put("geo_province", geoValue(node, "geo_province"));
        row.put("geo_city", geoValue(node, "geo_city"));
        row.put("user_agent", str(node.get("user_agent")));
        accessRows.add(row);

        if (StringUtils.isBlank(connectionId)) {
            return;
        }
        if (!openedInBatch.contains(connectionId) && !monitorStore.hasConnection(connectionId)) {
            connectionEvents.add(connectionEvent(ts, connectionId, downstreamRemote, sni, protocol, "open", ""));
            openedInBatch.add(connectionId);
        }
        String reason = StringUtils.isNotBlank(tlsReason) ? tlsReason
            : StringUtils.isNotBlank(termination) ? termination : flags;
        if (StringUtils.isNotBlank(tlsReason) && tlsReason.toUpperCase(Locale.ROOT).contains("TLS")) {
            connectionEvents.add(connectionEvent(ts, connectionId, downstreamRemote, sni, protocol, "tls_fail",
                reason));
        } else if (flags.contains("UF") || flags.contains("UC")) {
            connectionEvents.add(connectionEvent(ts, connectionId, downstreamRemote, sni, protocol, "fail", reason));
        } else if (StringUtils.isNotBlank(tlsReason)) {
            connectionEvents.add(connectionEvent(ts, connectionId, downstreamRemote, sni, protocol, "fail", reason));
        } else if (flags.contains("DC") || StringUtils.isNotBlank(termination)) {
            connectionEvents.add(connectionEvent(ts, connectionId, downstreamRemote, sni, protocol, "close", reason));
        }
    }

    private static Map<String, Object> connectionEvent(long ts, String connectionId, String downstreamRemote,
        String sni, String protocol, String event, String reason) {
        Map<String, Object> row = new LinkedHashMap<>();
        row.put("ts", ts);
        row.put("connection_id", connectionId);
        row.put("downstream_remote", downstreamRemote);
        row.put("sni", sni);
        row.put("protocol", protocol);
        row.put("event", event);
        row.put("reason", reason);
        return row;
    }

    private static long parseStartTime(String value) {
        if (StringUtils.isNotBlank(value)) {
            String trimmed = value.trim();
            for (String pattern : START_TIME_PATTERNS) {
                SimpleDateFormat format = new SimpleDateFormat(pattern, Locale.ROOT);
                format.setTimeZone(TimeZone.getTimeZone("UTC"));
                format.setLenient(false);
                try {
                    return format.parse(trimmed).getTime();
                } catch (ParseException e) {
                    // Try the next known START_TIME layout.
                }
            }
        }
        return System.currentTimeMillis();
    }

    /**
     * Normalize a geo-ip field: URL-decode, trim, and map blank / "-" / "unknown" / unresolved Envoy command
     * operators to null (mirrors the legacy file-based geo aggregation).
     */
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
            decoded = value;
        }
        decoded = decoded.trim();
        if (decoded.isEmpty() || "-".equals(decoded) || "unknown".equalsIgnoreCase(decoded)) {
            return null;
        }
        if (decoded.startsWith("%") || decoded.contains("%REQ(") || decoded.contains("%FILTER_STATE(")) {
            return null;
        }
        return decoded;
    }

    private static String dashToEmpty(String value) {
        return "-".equals(value) ? "" : value;
    }

    private static String firstNonBlank(Object first, Object second) {
        String a = dashToEmpty(str(first));
        return StringUtils.isNotBlank(a) ? a : dashToEmpty(str(second));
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

    private static Long longOrNull(Object value) {
        if (value instanceof Number) {
            return ((Number)value).longValue();
        }
        if (value instanceof String) {
            try {
                return Long.parseLong(((String)value).trim());
            } catch (NumberFormatException e) {
                return null;
            }
        }
        return null;
    }

    private static long parseLong(String value, long defaultValue) {
        if (StringUtils.isBlank(value)) {
            return defaultValue;
        }
        try {
            return Long.parseLong(value.trim());
        } catch (NumberFormatException e) {
            return defaultValue;
        }
    }

    /**
     * Read the current cgroup memory/CPU snapshot, preferring the unified v2 hierarchy and falling back to v1.
     * Returns null when no cgroup memory accounting is readable (the collection cycle is then skipped).
     */
    private ContainerSnapshot readContainerSnapshot() {
        // cgroup v2 (unified hierarchy).
        Long memoryBytes = readCgroupLong(CGROUP_ROOT + "/memory.current");
        if (memoryBytes != null) {
            Long memoryLimit = readCgroupLong(CGROUP_ROOT + "/memory.max");
            Long cpuUsec = readCpuStatUsageUsec(CGROUP_ROOT + "/cpu.stat");
            double cores = readCpuMaxCores(CGROUP_ROOT + "/cpu.max");
            return new ContainerSnapshot(memoryBytes, memoryLimit == null ? 0L : memoryLimit,
                cpuUsec == null ? -1L : cpuUsec, cores);
        }
        // cgroup v1 fallback.
        memoryBytes = readCgroupLong(CGROUP_ROOT + "/memory/memory.usage_in_bytes");
        if (memoryBytes == null) {
            log.debug("Container metrics skipped: no cgroup memory accounting found under {}", CGROUP_ROOT);
            return null;
        }
        Long memoryLimit = readCgroupLong(CGROUP_ROOT + "/memory/memory.limit_in_bytes");
        if (memoryLimit != null && memoryLimit >= CGROUP_V1_UNLIMITED_MEMORY) {
            memoryLimit = null;
        }
        // v1 cpuacct.usage is cumulative nanoseconds; normalize to microseconds like v2 usage_usec.
        Long cpuUsageNs = readCgroupLong(CGROUP_ROOT + "/cpuacct/cpuacct.usage");
        if (cpuUsageNs == null) {
            cpuUsageNs = readCgroupLong(CGROUP_ROOT + "/cpu,cpuacct/cpuacct.usage");
        }
        double cores = readV1CpuCores();
        return new ContainerSnapshot(memoryBytes, memoryLimit == null ? 0L : memoryLimit,
            cpuUsageNs == null ? -1L : cpuUsageNs / 1000L, cores);
    }

    /**
     * Diff the cumulative CPU usage against the previous in-memory snapshot and upsert the averaged CPU percent
     * of the current minute bucket. The first snapshot only primes the baseline; counter resets are skipped.
     */
    private void collectContainerCpu(long tsMin, long now, ContainerSnapshot snapshot) {
        if (snapshot.cpuUsageUsec < 0 || snapshot.cpuCores <= 0) {
            return;
        }
        long prevUsec = prevContainerCpuUsec;
        long prevTs = prevContainerTs;
        prevContainerCpuUsec = snapshot.cpuUsageUsec;
        prevContainerTs = now;
        if (prevUsec < 0 || now <= prevTs) {
            return;
        }
        long deltaUsec = snapshot.cpuUsageUsec - prevUsec;
        if (deltaUsec < 0) {
            // Counter reset (e.g. the cgroup was recreated): skip this cycle.
            return;
        }
        double elapsedSeconds = (now - prevTs) / 1000d;
        double percent = deltaUsec / 1000000d / elapsedSeconds / snapshot.cpuCores * 100d;
        if (tsMin != containerCpuMinute) {
            containerCpuMinute = tsMin;
            containerCpuSum = 0d;
            containerCpuSamples = 0;
        }
        containerCpuSum += percent;
        containerCpuSamples++;
        monitorStore.upsertMinute(tsMin, "container_cpu_percent", "", containerCpuSum / containerCpuSamples);
    }

    private static String readCgroupFile(String path) {
        try {
            return new String(Files.readAllBytes(Paths.get(path)), StandardCharsets.UTF_8).trim();
        } catch (IOException e) {
            log.debug("Failed to read cgroup file {}: {}", path, e.getMessage());
            return null;
        }
    }

    private static Long readCgroupLong(String path) {
        String content = readCgroupFile(path);
        if (content == null) {
            return null;
        }
        try {
            return Long.parseLong(content.split("\\s+")[0]);
        } catch (NumberFormatException e) {
            // Non-numeric values such as the cgroup v2 "max" sentinel mean unlimited.
            return null;
        }
    }

    private static Long readCpuStatUsageUsec(String path) {
        String content = readCgroupFile(path);
        if (content == null) {
            return null;
        }
        for (String line : content.split("\n")) {
            String[] parts = line.trim().split("\\s+");
            if (parts.length >= 2 && "usage_usec".equals(parts[0])) {
                try {
                    return Long.parseLong(parts[1]);
                } catch (NumberFormatException e) {
                    return null;
                }
            }
        }
        return null;
    }

    private static double readCpuMaxCores(String path) {
        String content = readCgroupFile(path);
        if (content != null) {
            String[] parts = content.split("\\s+");
            if (parts.length >= 2) {
                // "max" (unlimited) parses to -1 and falls back to the JVM-visible processor count.
                return coresFromQuota(parseLong(parts[0], -1L), parseLong(parts[1], -1L));
            }
        }
        return Runtime.getRuntime().availableProcessors();
    }

    private static double readV1CpuCores() {
        Long quota = readCgroupLong(CGROUP_ROOT + "/cpu/cpu.cfs_quota_us");
        Long period = readCgroupLong(CGROUP_ROOT + "/cpu/cpu.cfs_period_us");
        if (quota == null) {
            quota = readCgroupLong(CGROUP_ROOT + "/cpu,cpuacct/cpu.cfs_quota_us");
            period = readCgroupLong(CGROUP_ROOT + "/cpu,cpuacct/cpu.cfs_period_us");
        }
        return coresFromQuota(quota == null ? -1L : quota, period == null ? DEFAULT_CPU_PERIOD_US : period);
    }

    private static double coresFromQuota(long quota, long period) {
        if (quota <= 0 || period <= 0) {
            return Runtime.getRuntime().availableProcessors();
        }
        return quota / (double)period;
    }

    private static final class Sample {

        private final String name;
        private final Map<String, String> labels;
        private final double value;

        private Sample(String name, Map<String, String> labels, double value) {
            this.name = name;
            this.labels = labels;
            this.value = value;
        }
    }

    private static final class ContainerSnapshot {

        private final long memoryBytes;
        // 0 when no memory limit is set (cgroup v2 "max" or the v1 unlimited sentinel).
        private final long memoryLimitBytes;
        // Cumulative CPU usage in microseconds; -1 when CPU accounting is unavailable.
        private final long cpuUsageUsec;
        private final double cpuCores;

        private ContainerSnapshot(long memoryBytes, long memoryLimitBytes, long cpuUsageUsec, double cpuCores) {
            this.memoryBytes = memoryBytes;
            this.memoryLimitBytes = memoryLimitBytes;
            this.cpuUsageUsec = cpuUsageUsec;
            this.cpuCores = cpuCores;
        }
    }
}
