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

import java.io.File;
import java.sql.Connection;
import java.sql.DriverManager;
import java.sql.PreparedStatement;
import java.sql.ResultSet;
import java.sql.SQLException;
import java.sql.Statement;
import java.sql.Types;
import java.text.SimpleDateFormat;
import java.util.ArrayList;
import java.util.Date;
import java.util.HashMap;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.TimeZone;

import javax.annotation.PostConstruct;
import javax.annotation.PreDestroy;

import org.apache.commons.lang3.StringUtils;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.stereotype.Service;

import lombok.extern.slf4j.Slf4j;

/**
 * Embedded SQLite store for native monitoring: minute-bucket metrics, access logs, connection events, alert state
 * and a meta key/value table (collector offset, retention settings, source switch). A single JDBC connection guarded
 * by synchronized methods keeps writes serialized (WAL mode, busy_timeout=5000). All queries use prepared statements.
 * When the database cannot be opened the store degrades to an unavailable no-op so callers can fall back to the
 * legacy Prometheus / log-file logic.
 */
@Slf4j
@Service
public class MonitorStore {

    public static final String META_SOURCE = "monitor.source";
    public static final String META_METRICS_RETENTION_DAYS = "monitor.metricsRetentionDays";
    public static final String META_LOG_RETENTION_DAYS = "monitor.logRetentionDays";
    public static final String META_LOG_OFFSET = "log_offset";
    public static final String META_LAST_COLLECT_TS = "last_collect_ts";
    public static final String SOURCE_NATIVE = "native";
    public static final String SOURCE_PROMETHEUS = "prometheus";

    private static final int DEFAULT_METRICS_RETENTION_DAYS = 30;
    private static final int DEFAULT_LOG_RETENTION_DAYS = 7;
    private static final int MAX_RETENTION_DAYS = 3650;
    private static final long DAY_MS = 24L * 3600L * 1000L;
    private static final long WINDOW_24H_MS = DAY_MS;
    private static final int GEO_CITY_TOP = 50;
    // Country name for China, written as a unicode escape to keep this source file ASCII.
    private static final String CHINA_COUNTRY_NAME = "\u4e2d\u56fd";

    private static final String[] SCHEMA_DDL = {
        "CREATE TABLE IF NOT EXISTS meta(k TEXT PRIMARY KEY, v TEXT)",
        "CREATE TABLE IF NOT EXISTS metrics_minute("
            + "ts_min INTEGER NOT NULL, metric TEXT NOT NULL, labels TEXT NOT NULL DEFAULT '', "
            + "value REAL NOT NULL, PRIMARY KEY(ts_min, metric, labels))",
        "CREATE INDEX IF NOT EXISTS idx_mm_ts ON metrics_minute(ts_min)",
        "CREATE INDEX IF NOT EXISTS idx_mm_metric_ts ON metrics_minute(metric, ts_min)",
        "CREATE TABLE IF NOT EXISTS access_log("
            + "id INTEGER PRIMARY KEY AUTOINCREMENT, ts INTEGER NOT NULL, host TEXT, path TEXT, method TEXT, "
            + "status INTEGER, route TEXT, duration_ms INTEGER, bytes_sent INTEGER, bytes_received INTEGER, "
            + "downstream_remote TEXT, upstream_host TEXT, connection_id TEXT, sni TEXT, protocol TEXT, "
            + "response_flags TEXT, termination_details TEXT, geo_country TEXT, geo_province TEXT, geo_city TEXT, "
            + "user_agent TEXT)",
        "CREATE INDEX IF NOT EXISTS idx_al_ts ON access_log(ts)",
        "CREATE INDEX IF NOT EXISTS idx_al_host ON access_log(host, ts)",
        "CREATE INDEX IF NOT EXISTS idx_al_status ON access_log(status, ts)",
        "CREATE TABLE IF NOT EXISTS connection_event("
            + "id INTEGER PRIMARY KEY AUTOINCREMENT, ts INTEGER NOT NULL, connection_id TEXT, "
            + "downstream_remote TEXT, sni TEXT, protocol TEXT, event TEXT, reason TEXT)",
        "CREATE INDEX IF NOT EXISTS idx_ce_ts ON connection_event(ts)",
        "CREATE TABLE IF NOT EXISTS alert_state(rule_id TEXT PRIMARY KEY, last_eval INTEGER, firing INTEGER, "
            + "value REAL)"
    };

    private static final String ACCESS_COLUMNS = "ts, host, path, method, status, route, duration_ms, bytes_sent, "
        + "bytes_received, downstream_remote, upstream_host, connection_id, sni, protocol, response_flags, "
        + "termination_details, geo_country, geo_province, geo_city, user_agent";
    private static final String ACCESS_PLACEHOLDERS = "(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)";
    private static final String CONNECTION_COLUMNS = "ts, connection_id, downstream_remote, sni, protocol, event, "
        + "reason";

    @Value("${higress-console.monitor.db-path:/data/monitor/higress-monitor.db}")
    private String dbPath;

    @Value("${higress-console.monitor.source:native}")
    private String defaultSource;

    private Connection connection;
    private File dbFile;

    @PostConstruct
    public synchronized void init() {
        try {
            dbFile = new File(dbPath).getAbsoluteFile();
            File parent = dbFile.getParentFile();
            if (parent != null && !parent.exists() && !parent.mkdirs()) {
                log.warn("Failed to create monitor store directory: {}", parent.getAbsolutePath());
            }
            connection = DriverManager.getConnection("jdbc:sqlite:" + dbFile.getAbsolutePath());
            try (Statement statement = connection.createStatement()) {
                statement.execute("PRAGMA journal_mode=WAL");
                statement.execute("PRAGMA synchronous=NORMAL");
                statement.execute("PRAGMA busy_timeout=5000");
                for (String ddl : SCHEMA_DDL) {
                    statement.execute(ddl);
                }
            }
            log.info("Native monitor store initialized at {}", dbFile.getAbsolutePath());
        } catch (Exception e) {
            log.error("Failed to initialize native monitor store at {}: {}", dbPath, e.getMessage());
            closeQuietly();
        }
    }

    @PreDestroy
    public synchronized void destroy() {
        closeQuietly();
    }

    public boolean isAvailable() {
        return connection != null;
    }

    /**
     * Effective monitoring source: the meta override (PUT /v1/monitor/settings) wins over the configured default.
     * Only an explicit "prometheus" switches away from native.
     */
    public synchronized String getEffectiveSource() {
        String source = StringUtils.trimToNull(metaGet(META_SOURCE));
        if (source == null) {
            source = defaultSource;
        }
        return SOURCE_PROMETHEUS.equalsIgnoreCase(source) ? SOURCE_PROMETHEUS : SOURCE_NATIVE;
    }

    public boolean isNativeSource() {
        return SOURCE_NATIVE.equals(getEffectiveSource());
    }

    public synchronized boolean hasData() {
        if (connection == null) {
            return false;
        }
        try (Statement statement = connection.createStatement()) {
            try (ResultSet rs = statement.executeQuery("SELECT 1 FROM metrics_minute LIMIT 1")) {
                if (rs.next()) {
                    return true;
                }
            }
            try (ResultSet rs = statement.executeQuery("SELECT 1 FROM access_log LIMIT 1")) {
                return rs.next();
            }
        } catch (SQLException e) {
            log.warn("Failed to check monitor store data: {}", e.getMessage());
            return false;
        }
    }

    public synchronized void upsertMinute(long tsMin, String metric, String labels, double value) {
        if (connection == null || StringUtils.isBlank(metric)) {
            return;
        }
        String sql = "INSERT INTO metrics_minute(ts_min, metric, labels, value) VALUES(?,?,?,?) "
            + "ON CONFLICT(ts_min, metric, labels) DO UPDATE SET value = excluded.value";
        try (PreparedStatement ps = connection.prepareStatement(sql)) {
            ps.setLong(1, tsMin);
            ps.setString(2, metric);
            ps.setString(3, labels == null ? "" : labels);
            ps.setDouble(4, value);
            ps.executeUpdate();
        } catch (SQLException e) {
            log.warn("Failed to upsert minute metric {}: {}", metric, e.getMessage());
        }
    }

    public synchronized void insertAccessBatch(List<Map<String, Object>> rows) {
        if (connection == null || rows == null || rows.isEmpty()) {
            return;
        }
        String sql = "INSERT INTO access_log(" + ACCESS_COLUMNS + ") VALUES" + ACCESS_PLACEHOLDERS;
        try {
            connection.setAutoCommit(false);
            try (PreparedStatement ps = connection.prepareStatement(sql)) {
                for (Map<String, Object> row : rows) {
                    bindAccessRow(ps, row);
                    ps.addBatch();
                }
                ps.executeBatch();
            }
            connection.commit();
        } catch (SQLException e) {
            rollbackQuietly();
            log.warn("Failed to insert access log batch ({} rows): {}", rows.size(), e.getMessage());
        } finally {
            setAutoCommitQuietly();
        }
    }

    public synchronized void insertConnectionBatch(List<Map<String, Object>> rows) {
        if (connection == null || rows == null || rows.isEmpty()) {
            return;
        }
        String sql = "INSERT INTO connection_event(" + CONNECTION_COLUMNS + ") VALUES(?,?,?,?,?,?,?)";
        try {
            connection.setAutoCommit(false);
            try (PreparedStatement ps = connection.prepareStatement(sql)) {
                for (Map<String, Object> row : rows) {
                    ps.setLong(1, asLong(row.get("ts"), System.currentTimeMillis()));
                    ps.setString(2, asString(row.get("connection_id")));
                    ps.setString(3, asString(row.get("downstream_remote")));
                    ps.setString(4, asString(row.get("sni")));
                    ps.setString(5, asString(row.get("protocol")));
                    ps.setString(6, asString(row.get("event")));
                    ps.setString(7, asString(row.get("reason")));
                    ps.addBatch();
                }
                ps.executeBatch();
            }
            connection.commit();
        } catch (SQLException e) {
            rollbackQuietly();
            log.warn("Failed to insert connection event batch ({} rows): {}", rows.size(), e.getMessage());
        } finally {
            setAutoCommitQuietly();
        }
    }

    /**
     * Range series aggregated into step-sized buckets. Rate / gauge / latency metrics use AVG (average value over
     * the bucket); per-minute count metrics (names ending with _count, plus rq_time_bucket) use SUM.
     */
    public synchronized List<Map<String, Object>> series(String metric, long from, long to, long stepSeconds,
        String labels) {
        List<Map<String, Object>> points = new ArrayList<>();
        if (connection == null || StringUtils.isBlank(metric)) {
            return points;
        }
        long stepMs = Math.max(stepSeconds, 1L) * 1000L;
        String aggregate = isSumMetric(metric) ? "SUM(value)" : "AVG(value)";
        String sql = "SELECT (ts_min / ?) * ? AS bucket, " + aggregate + " AS v FROM metrics_minute "
            + "WHERE metric = ? AND ts_min >= ? AND ts_min <= ? AND labels = ? GROUP BY bucket ORDER BY bucket";
        try (PreparedStatement ps = connection.prepareStatement(sql)) {
            ps.setLong(1, stepMs);
            ps.setLong(2, stepMs);
            ps.setString(3, metric);
            ps.setLong(4, from);
            ps.setLong(5, to);
            ps.setString(6, labels == null ? "" : labels);
            try (ResultSet rs = ps.executeQuery()) {
                while (rs.next()) {
                    Map<String, Object> point = new LinkedHashMap<>();
                    point.put("ts", rs.getLong(1));
                    point.put("value", rs.getDouble(2));
                    points.add(point);
                }
            }
        } catch (SQLException e) {
            log.warn("Failed to query series for metric {}: {}", metric, e.getMessage());
        }
        return points;
    }

    /**
     * Range series split by a label dimension (labels stored as "key=value"), aggregated with AVG per bucket and
     * label value. Returns rows of {ts, labels, value} ordered by bucket.
     */
    public synchronized List<Map<String, Object>> seriesLabeled(String metric, long from, long to, long stepSeconds,
        String labelKey) {
        List<Map<String, Object>> rows = new ArrayList<>();
        if (connection == null || StringUtils.isBlank(metric) || StringUtils.isBlank(labelKey)) {
            return rows;
        }
        long stepMs = Math.max(stepSeconds, 1L) * 1000L;
        String sql = "SELECT (ts_min / ?) * ? AS bucket, labels, AVG(value) AS v FROM metrics_minute "
            + "WHERE metric = ? AND ts_min >= ? AND ts_min <= ? AND labels LIKE ? "
            + "GROUP BY bucket, labels ORDER BY bucket, labels";
        try (PreparedStatement ps = connection.prepareStatement(sql)) {
            ps.setLong(1, stepMs);
            ps.setLong(2, stepMs);
            ps.setString(3, metric);
            ps.setLong(4, from);
            ps.setLong(5, to);
            ps.setString(6, labelKey + "=%");
            try (ResultSet rs = ps.executeQuery()) {
                while (rs.next()) {
                    Map<String, Object> row = new LinkedHashMap<>();
                    row.put("ts", rs.getLong(1));
                    row.put("labels", rs.getString(2));
                    row.put("value", rs.getDouble(3));
                    rows.add(row);
                }
            }
        } catch (SQLException e) {
            log.warn("Failed to query labeled series for metric {}: {}", metric, e.getMessage());
        }
        return rows;
    }

    /**
     * Metric values (labels='') of the latest minute bucket, keyed by metric name.
     */
    public synchronized Map<String, Double> latestMinute() {
        Map<String, Double> values = new LinkedHashMap<>();
        if (connection == null) {
            return values;
        }
        String sql = "SELECT metric, value FROM metrics_minute WHERE labels = '' "
            + "AND ts_min = (SELECT MAX(ts_min) FROM metrics_minute WHERE labels = '')";
        try (PreparedStatement ps = connection.prepareStatement(sql); ResultSet rs = ps.executeQuery()) {
            while (rs.next()) {
                values.put(rs.getString(1), rs.getDouble(2));
            }
        } catch (SQLException e) {
            log.warn("Failed to query latest minute metrics: {}", e.getMessage());
        }
        return values;
    }

    /**
     * Latest-bucket values split by a label dimension, keyed by label value.
     */
    public synchronized Map<String, Double> latestLabeled(String metric, String labelKey) {
        Map<String, Double> values = new LinkedHashMap<>();
        if (connection == null || StringUtils.isBlank(metric) || StringUtils.isBlank(labelKey)) {
            return values;
        }
        String prefix = labelKey + "=";
        String sql = "SELECT labels, value FROM metrics_minute WHERE metric = ? AND labels LIKE ? "
            + "AND ts_min = (SELECT MAX(ts_min) FROM metrics_minute WHERE metric = ? AND labels LIKE ?)";
        try (PreparedStatement ps = connection.prepareStatement(sql)) {
            ps.setString(1, metric);
            ps.setString(2, prefix + "%");
            ps.setString(3, metric);
            ps.setString(4, prefix + "%");
            try (ResultSet rs = ps.executeQuery()) {
                while (rs.next()) {
                    String labels = rs.getString(1);
                    if (labels != null && labels.startsWith(prefix)) {
                        values.put(labels.substring(prefix.length()), rs.getDouble(2));
                    }
                }
            }
        } catch (SQLException e) {
            log.warn("Failed to query latest labeled metrics for {}: {}", metric, e.getMessage());
        }
        return values;
    }

    /**
     * Epoch ms of the latest minute bucket (labels=''), or null when no metrics exist.
     */
    public synchronized Long latestBucketTs() {
        if (connection == null) {
            return null;
        }
        String sql = "SELECT MAX(ts_min) FROM metrics_minute WHERE labels = ''";
        try (PreparedStatement ps = connection.prepareStatement(sql); ResultSet rs = ps.executeQuery()) {
            if (rs.next()) {
                long ts = rs.getLong(1);
                return rs.wasNull() ? null : ts;
            }
        } catch (SQLException e) {
            log.warn("Failed to query latest bucket timestamp: {}", e.getMessage());
        }
        return null;
    }

    /**
     * Sum of a count metric (labels='') over [from, to]; used for increase()-style totals such as 24h WAF blocks.
     */
    public synchronized double sumValues(String metric, long from, long to) {
        if (connection == null || StringUtils.isBlank(metric)) {
            return 0d;
        }
        String sql = "SELECT SUM(value) FROM metrics_minute WHERE metric = ? AND labels = '' "
            + "AND ts_min >= ? AND ts_min <= ?";
        try (PreparedStatement ps = connection.prepareStatement(sql)) {
            ps.setString(1, metric);
            ps.setLong(2, from);
            ps.setLong(3, to);
            try (ResultSet rs = ps.executeQuery()) {
                if (rs.next()) {
                    return rs.getDouble(1);
                }
            }
        } catch (SQLException e) {
            log.warn("Failed to sum metric {}: {}", metric, e.getMessage());
        }
        return 0d;
    }

    /**
     * Sum of a count metric over [from, to] split by a label dimension, keyed by label value.
     */
    public synchronized Map<String, Double> sumByLabel(String metric, long from, long to, String labelKey) {
        Map<String, Double> values = new LinkedHashMap<>();
        if (connection == null || StringUtils.isBlank(metric) || StringUtils.isBlank(labelKey)) {
            return values;
        }
        String prefix = labelKey + "=";
        String sql = "SELECT labels, SUM(value) FROM metrics_minute WHERE metric = ? AND labels LIKE ? "
            + "AND ts_min >= ? AND ts_min <= ? GROUP BY labels";
        try (PreparedStatement ps = connection.prepareStatement(sql)) {
            ps.setString(1, metric);
            ps.setString(2, prefix + "%");
            ps.setLong(3, from);
            ps.setLong(4, to);
            try (ResultSet rs = ps.executeQuery()) {
                while (rs.next()) {
                    String labels = rs.getString(1);
                    if (labels != null && labels.startsWith(prefix)) {
                        values.put(labels.substring(prefix.length()), rs.getDouble(2));
                    }
                }
            }
        } catch (SQLException e) {
            log.warn("Failed to sum metric {} by label: {}", metric, e.getMessage());
        }
        return values;
    }

    /**
     * Access log search, newest first. host/path/route are case-insensitive substring filters; status accepts a
     * 3-digit code or a class like 4xx.
     */
    public synchronized List<Map<String, Object>> logs(String host, String path, String status, String route,
        int limit) {
        List<Map<String, Object>> rows = new ArrayList<>();
        if (connection == null) {
            return rows;
        }
        StringBuilder sql = new StringBuilder("SELECT " + ACCESS_COLUMNS + " FROM access_log WHERE 1=1");
        List<Object> params = new ArrayList<>();
        if (StringUtils.isNotBlank(host)) {
            sql.append(" AND host LIKE ?");
            params.add("%" + host.trim() + "%");
        }
        if (StringUtils.isNotBlank(path)) {
            sql.append(" AND path LIKE ?");
            params.add("%" + path.trim() + "%");
        }
        if (StringUtils.isNotBlank(route)) {
            sql.append(" AND route LIKE ?");
            params.add("%" + route.trim() + "%");
        }
        String statusFilter = StringUtils.trimToNull(status);
        if (statusFilter != null) {
            if (statusFilter.matches("\\d{3}")) {
                sql.append(" AND status = ?");
                params.add(Integer.parseInt(statusFilter));
            } else if (statusFilter.matches("[1-5][xX]{2}")) {
                int base = (statusFilter.charAt(0) - '0') * 100;
                sql.append(" AND status >= ? AND status < ?");
                params.add(base);
                params.add(base + 100);
            }
        }
        sql.append(" ORDER BY ts DESC, id DESC LIMIT ?");
        params.add(Math.max(limit, 1));
        try (PreparedStatement ps = connection.prepareStatement(sql.toString())) {
            for (int i = 0; i < params.size(); i++) {
                ps.setObject(i + 1, params.get(i));
            }
            try (ResultSet rs = ps.executeQuery()) {
                while (rs.next()) {
                    rows.add(readAccessRow(rs));
                }
            }
        } catch (SQLException e) {
            log.warn("Failed to query access logs: {}", e.getMessage());
        }
        return rows;
    }

    /**
     * Connection events, newest first, optionally filtered by event type (open/close/fail/tls_fail).
     */
    public synchronized List<Map<String, Object>> connections(int limit, String event) {
        List<Map<String, Object>> rows = new ArrayList<>();
        if (connection == null) {
            return rows;
        }
        String sql = "SELECT ts, connection_id, downstream_remote, sni, protocol, event, reason FROM connection_event"
            + (StringUtils.isNotBlank(event) ? " WHERE event = ?" : "") + " ORDER BY ts DESC, id DESC LIMIT ?";
        try (PreparedStatement ps = connection.prepareStatement(sql)) {
            int index = 1;
            if (StringUtils.isNotBlank(event)) {
                ps.setString(index++, event.trim());
            }
            ps.setInt(index, Math.max(limit, 1));
            try (ResultSet rs = ps.executeQuery()) {
                while (rs.next()) {
                    Map<String, Object> row = new LinkedHashMap<>();
                    row.put("ts", rs.getLong(1));
                    row.put("connection_id", rs.getString(2));
                    row.put("downstream_remote", rs.getString(3));
                    row.put("sni", rs.getString(4));
                    row.put("protocol", rs.getString(5));
                    row.put("event", rs.getString(6));
                    row.put("reason", rs.getString(7));
                    rows.add(row);
                }
            }
        } catch (SQLException e) {
            log.warn("Failed to query connection events: {}", e.getMessage());
        }
        return rows;
    }

    /**
     * True when an open event was already recorded for the connection id (first-seen detection for open events).
     */
    public synchronized boolean hasConnection(String connectionId) {
        if (connection == null || StringUtils.isBlank(connectionId)) {
            return false;
        }
        String sql = "SELECT 1 FROM connection_event WHERE connection_id = ? LIMIT 1";
        try (PreparedStatement ps = connection.prepareStatement(sql)) {
            ps.setString(1, connectionId);
            try (ResultSet rs = ps.executeQuery()) {
                return rs.next();
            }
        } catch (SQLException e) {
            log.warn("Failed to check connection {}: {}", connectionId, e.getMessage());
            return false;
        }
    }

    /**
     * Service/route ranking over the last 24h of access logs. by selects the sort dimension: qps (requests/sec),
     * errors (status >= 400 count) or latency (average duration_ms). Each row carries all aggregates.
     */
    public synchronized List<Map<String, Object>> top(String by, int limit) {
        List<Map<String, Object>> rows = new ArrayList<>();
        if (connection == null) {
            return rows;
        }
        long cutoff = System.currentTimeMillis() - WINDOW_24H_MS;
        String sql = "SELECT route, host, COUNT(*) AS cnt, SUM(CASE WHEN status >= 400 THEN 1 ELSE 0 END) AS errors, "
            + "SUM(duration_ms) AS dur_sum, COUNT(duration_ms) AS dur_cnt FROM access_log WHERE ts >= ? "
            + "GROUP BY route, host";
        // name -> [count, errors, durationSum, durationCount]
        Map<String, long[]> merged = new LinkedHashMap<>();
        try (PreparedStatement ps = connection.prepareStatement(sql)) {
            ps.setLong(1, cutoff);
            try (ResultSet rs = ps.executeQuery()) {
                while (rs.next()) {
                    String name = displayName(rs.getString(1), rs.getString(2));
                    long[] agg = merged.get(name);
                    if (agg == null) {
                        agg = new long[4];
                        merged.put(name, agg);
                    }
                    agg[0] += rs.getLong(3);
                    agg[1] += rs.getLong(4);
                    agg[2] += rs.getLong(5);
                    agg[3] += rs.getLong(6);
                }
            }
        } catch (SQLException e) {
            log.warn("Failed to query top ranking: {}", e.getMessage());
            return rows;
        }
        for (Map.Entry<String, long[]> entry : merged.entrySet()) {
            long[] agg = entry.getValue();
            double qps = agg[0] / (WINDOW_24H_MS / 1000d);
            double latency = agg[3] > 0 ? (double)agg[2] / agg[3] : 0d;
            Map<String, Object> row = new LinkedHashMap<>();
            row.put("name", entry.getKey());
            row.put("count", agg[0]);
            row.put("qps", qps);
            row.put("errors", agg[1]);
            row.put("latency", latency);
            row.put("value", rankValue(by, qps, agg[1], latency));
            rows.add(row);
        }
        rows.sort((a, b) -> {
            int byValue = Double.compare(((Number)b.get("value")).doubleValue(),
                ((Number)a.get("value")).doubleValue());
            return byValue != 0 ? byValue : ((String)a.get("name")).compareTo((String)b.get("name"));
        });
        return rows.size() > limit ? new ArrayList<>(rows.subList(0, Math.max(limit, 1))) : rows;
    }

    /**
     * WAF 403 block ranking over [from, to], grouped by route (falling back to host). Rows: {service, count}.
     */
    public synchronized List<Map<String, Object>> topBlocked(long from, long to, int limit) {
        List<Map<String, Object>> rows = new ArrayList<>();
        if (connection == null) {
            return rows;
        }
        String sql = "SELECT route, host, COUNT(*) AS cnt FROM access_log WHERE ts >= ? AND ts <= ? AND status = 403 "
            + "GROUP BY route, host";
        Map<String, Long> merged = new LinkedHashMap<>();
        try (PreparedStatement ps = connection.prepareStatement(sql)) {
            ps.setLong(1, from);
            ps.setLong(2, to);
            try (ResultSet rs = ps.executeQuery()) {
                while (rs.next()) {
                    String name = displayName(rs.getString(1), rs.getString(2));
                    Long count = merged.get(name);
                    merged.put(name, (count == null ? 0L : count) + rs.getLong(3));
                }
            }
        } catch (SQLException e) {
            log.warn("Failed to query WAF block ranking: {}", e.getMessage());
            return rows;
        }
        for (Map.Entry<String, Long> entry : merged.entrySet()) {
            Map<String, Object> row = new LinkedHashMap<>();
            row.put("service", entry.getKey());
            row.put("count", entry.getValue());
            rows.add(row);
        }
        rows.sort((a, b) -> Long.compare((Long)b.get("count"), (Long)a.get("count")));
        return rows.size() > limit ? new ArrayList<>(rows.subList(0, Math.max(limit, 1))) : rows;
    }

    /**
     * Visitor geography aggregated from the geo-ip fields of the last 24h of access logs. Same shape as the legacy
     * file-based aggregation: {total, provinces, countries, cities}; provinces/cities are counted for China only and
     * cities are limited to the top 50.
     */
    public synchronized Map<String, Object> geo() {
        Map<String, Object> result = new LinkedHashMap<>();
        result.put("total", 0);
        result.put("provinces", new ArrayList<Map<String, Object>>());
        result.put("countries", new ArrayList<Map<String, Object>>());
        result.put("cities", new ArrayList<Map<String, Object>>());
        if (connection == null) {
            return result;
        }
        long cutoff = System.currentTimeMillis() - WINDOW_24H_MS;
        String sql = "SELECT geo_country, geo_province, geo_city, COUNT(*) AS cnt FROM access_log "
            + "WHERE ts >= ? AND (geo_country IS NOT NULL OR geo_province IS NOT NULL OR geo_city IS NOT NULL) "
            + "GROUP BY geo_country, geo_province, geo_city";
        Map<String, Integer> countryCounts = new HashMap<>();
        Map<String, Integer> provinceCounts = new HashMap<>();
        Map<String, Integer> cityCounts = new HashMap<>();
        int total = 0;
        try (PreparedStatement ps = connection.prepareStatement(sql)) {
            ps.setLong(1, cutoff);
            try (ResultSet rs = ps.executeQuery()) {
                while (rs.next()) {
                    String country = rs.getString(1);
                    String province = rs.getString(2);
                    String city = rs.getString(3);
                    int count = rs.getInt(4);
                    total += count;
                    if (country != null) {
                        countryCounts.merge(country, count, Integer::sum);
                    }
                    if (isChina(country)) {
                        if (province != null) {
                            provinceCounts.merge(province, count, Integer::sum);
                        }
                        if (city != null) {
                            cityCounts.merge(city, count, Integer::sum);
                        }
                    }
                }
            }
        } catch (SQLException e) {
            log.warn("Failed to query geo aggregation: {}", e.getMessage());
            return result;
        }
        result.put("total", total);
        result.put("provinces", topGeoCounts(provinceCounts, Integer.MAX_VALUE));
        result.put("countries", topGeoCounts(countryCounts, Integer.MAX_VALUE));
        result.put("cities", topGeoCounts(cityCounts, GEO_CITY_TOP));
        return result;
    }

    /**
     * Overview built from the latest minute bucket: qps, active connections, error ratio (0~1), memory and the
     * remaining headline metrics. Values are null when the corresponding metric has not been collected yet.
     */
    public synchronized Map<String, Object> overview() {
        Map<String, Object> data = new LinkedHashMap<>();
        Map<String, Double> latest = latestMinute();
        Double qps = latest.get("qps");
        Double rq4xx = latest.get("rq_4xx");
        Double rq5xx = latest.get("rq_5xx");
        data.put("ts", latestBucketTs());
        data.put("qps", qps);
        data.put("activeConnections", latest.get("cx_active"));
        data.put("errorRate", errorRate(qps, rq4xx, rq5xx));
        data.put("memoryBytes", latest.get("server_memory_allocated"));
        data.put("rq4xx", rq4xx);
        data.put("rq5xx", rq5xx);
        data.put("latencyP50", latest.get("latency_p50"));
        data.put("latencyP90", latest.get("latency_p90"));
        data.put("latencyP99", latest.get("latency_p99"));
        data.put("bytesSent", latest.get("bytes_sent"));
        data.put("bytesRecv", latest.get("bytes_recv"));
        data.put("cxTotal", latest.get("cx_total"));
        data.put("cxFail", latest.get("cx_fail"));
        data.put("upstreamCxActive", latest.get("upstream_cx_active"));
        data.put("tlsHandshake", latest.get("tls_handshake"));
        return data;
    }

    /**
     * Read-only store status for the system settings card: availability, file path/size, row counts and the last
     * successful collector scrape timestamp.
     */
    public synchronized Map<String, Object> dbStatus() {
        Map<String, Object> status = new LinkedHashMap<>();
        status.put("dbAvailable", connection != null);
        status.put("dbPath", dbFile == null ? dbPath : dbFile.getAbsolutePath());
        status.put("dbSizeBytes", dbSizeBytes());
        status.put("metricsRows", countRows("metrics_minute"));
        status.put("accessLogRows", countRows("access_log"));
        status.put("connectionEventRows", countRows("connection_event"));
        status.put("lastCollectTs", parseLongOrNull(metaGet(META_LAST_COLLECT_TS)));
        return status;
    }

    /**
     * Delete expired minute metrics / access logs / connection events and truncate the WAL. Returns deleted rows.
     */
    public synchronized int prune(int metricsDays, int logDays) {
        if (connection == null) {
            return 0;
        }
        long now = System.currentTimeMillis();
        int deleted = 0;
        try (PreparedStatement ps = connection.prepareStatement("DELETE FROM metrics_minute WHERE ts_min < ?")) {
            ps.setLong(1, now - metricsDays * DAY_MS);
            deleted += ps.executeUpdate();
        } catch (SQLException e) {
            log.warn("Failed to prune minute metrics: {}", e.getMessage());
        }
        try (PreparedStatement ps = connection.prepareStatement("DELETE FROM access_log WHERE ts < ?")) {
            ps.setLong(1, now - logDays * DAY_MS);
            deleted += ps.executeUpdate();
        } catch (SQLException e) {
            log.warn("Failed to prune access logs: {}", e.getMessage());
        }
        try (PreparedStatement ps = connection.prepareStatement("DELETE FROM connection_event WHERE ts < ?")) {
            ps.setLong(1, now - logDays * DAY_MS);
            deleted += ps.executeUpdate();
        } catch (SQLException e) {
            log.warn("Failed to prune connection events: {}", e.getMessage());
        }
        try (Statement statement = connection.createStatement()) {
            statement.execute("PRAGMA wal_checkpoint(TRUNCATE)");
        } catch (SQLException e) {
            log.warn("Failed to checkpoint monitor store WAL: {}", e.getMessage());
        }
        return deleted;
    }

    public synchronized String metaGet(String key) {
        if (connection == null || StringUtils.isBlank(key)) {
            return null;
        }
        String sql = "SELECT v FROM meta WHERE k = ?";
        try (PreparedStatement ps = connection.prepareStatement(sql)) {
            ps.setString(1, key);
            try (ResultSet rs = ps.executeQuery()) {
                return rs.next() ? rs.getString(1) : null;
            }
        } catch (SQLException e) {
            log.warn("Failed to read meta key {}: {}", key, e.getMessage());
            return null;
        }
    }

    public synchronized void metaSet(String key, String value) {
        if (connection == null || StringUtils.isBlank(key)) {
            return;
        }
        String sql = "INSERT INTO meta(k, v) VALUES(?,?) ON CONFLICT(k) DO UPDATE SET v = excluded.v";
        try (PreparedStatement ps = connection.prepareStatement(sql)) {
            ps.setString(1, key);
            ps.setString(2, value);
            ps.executeUpdate();
        } catch (SQLException e) {
            log.warn("Failed to write meta key {}: {}", key, e.getMessage());
        }
    }

    public synchronized int getMetricsRetentionDays() {
        return retentionDays(META_METRICS_RETENTION_DAYS, DEFAULT_METRICS_RETENTION_DAYS);
    }

    public synchronized int getLogRetentionDays() {
        return retentionDays(META_LOG_RETENTION_DAYS, DEFAULT_LOG_RETENTION_DAYS);
    }

    /**
     * Format an epoch-ms timestamp as ISO-8601 UTC (millisecond precision), mirroring Envoy %START_TIME% output.
     */
    public static String isoTime(long epochMs) {
        SimpleDateFormat format = new SimpleDateFormat("yyyy-MM-dd'T'HH:mm:ss.SSS'Z'");
        format.setTimeZone(TimeZone.getTimeZone("UTC"));
        return format.format(new Date(epochMs));
    }

    private int retentionDays(String key, int defaultValue) {
        Long value = parseLongOrNull(metaGet(key));
        if (value == null) {
            return defaultValue;
        }
        return (int)Math.min(Math.max(value, 1L), MAX_RETENTION_DAYS);
    }

    private static boolean isSumMetric(String metric) {
        return metric.endsWith("_count") || "rq_time_bucket".equals(metric);
    }

    private static Double errorRate(Double qps, Double rq4xx, Double rq5xx) {
        if (qps == null) {
            return null;
        }
        if (qps <= 0) {
            return 0d;
        }
        double errors = (rq4xx == null ? 0d : rq4xx) + (rq5xx == null ? 0d : rq5xx);
        return errors / qps;
    }

    private static double rankValue(String by, double qps, long errors, double latency) {
        if ("errors".equals(by)) {
            return errors;
        }
        if ("latency".equals(by)) {
            return latency;
        }
        return qps;
    }

    private static String displayName(String route, String host) {
        if (StringUtils.isNotBlank(route)) {
            return route;
        }
        return StringUtils.isNotBlank(host) ? host : "-";
    }

    private static boolean isChina(String country) {
        return CHINA_COUNTRY_NAME.equals(country) || "china".equalsIgnoreCase(country)
            || "cn".equalsIgnoreCase(country);
    }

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

    private Long dbSizeBytes() {
        if (dbFile == null) {
            return null;
        }
        long size = 0L;
        String base = dbFile.getAbsolutePath();
        for (String suffix : new String[] {"", "-wal", "-shm"}) {
            File file = new File(base + suffix);
            if (file.isFile()) {
                size += file.length();
            }
        }
        return size;
    }

    private Long countRows(String table) {
        if (connection == null) {
            return null;
        }
        // Table names come from fixed constants only; never from user input.
        String sql = "SELECT COUNT(*) FROM " + table;
        try (PreparedStatement ps = connection.prepareStatement(sql); ResultSet rs = ps.executeQuery()) {
            return rs.next() ? rs.getLong(1) : 0L;
        } catch (SQLException e) {
            log.warn("Failed to count rows of {}: {}", table, e.getMessage());
            return null;
        }
    }

    private static Map<String, Object> readAccessRow(ResultSet rs) throws SQLException {
        Map<String, Object> row = new LinkedHashMap<>();
        row.put("ts", rs.getLong(1));
        row.put("host", rs.getString(2));
        row.put("path", rs.getString(3));
        row.put("method", rs.getString(4));
        int status = rs.getInt(5);
        row.put("status", rs.wasNull() ? null : status);
        row.put("route", rs.getString(6));
        row.put("duration_ms", nullableLong(rs, 7));
        row.put("bytes_sent", nullableLong(rs, 8));
        row.put("bytes_received", nullableLong(rs, 9));
        row.put("downstream_remote", rs.getString(10));
        row.put("upstream_host", rs.getString(11));
        row.put("connection_id", rs.getString(12));
        row.put("sni", rs.getString(13));
        row.put("protocol", rs.getString(14));
        row.put("response_flags", rs.getString(15));
        row.put("termination_details", rs.getString(16));
        row.put("geo_country", rs.getString(17));
        row.put("geo_province", rs.getString(18));
        row.put("geo_city", rs.getString(19));
        row.put("user_agent", rs.getString(20));
        return row;
    }

    private static Long nullableLong(ResultSet rs, int index) throws SQLException {
        long value = rs.getLong(index);
        return rs.wasNull() ? null : value;
    }

    private static void bindAccessRow(PreparedStatement ps, Map<String, Object> row) throws SQLException {
        ps.setLong(1, asLong(row.get("ts"), System.currentTimeMillis()));
        ps.setString(2, asString(row.get("host")));
        ps.setString(3, asString(row.get("path")));
        ps.setString(4, asString(row.get("method")));
        setNullableInt(ps, 5, row.get("status"));
        ps.setString(6, asString(row.get("route")));
        setNullableLong(ps, 7, row.get("duration_ms"));
        setNullableLong(ps, 8, row.get("bytes_sent"));
        setNullableLong(ps, 9, row.get("bytes_received"));
        ps.setString(10, asString(row.get("downstream_remote")));
        ps.setString(11, asString(row.get("upstream_host")));
        ps.setString(12, asString(row.get("connection_id")));
        ps.setString(13, asString(row.get("sni")));
        ps.setString(14, asString(row.get("protocol")));
        ps.setString(15, asString(row.get("response_flags")));
        ps.setString(16, asString(row.get("termination_details")));
        ps.setString(17, asString(row.get("geo_country")));
        ps.setString(18, asString(row.get("geo_province")));
        ps.setString(19, asString(row.get("geo_city")));
        ps.setString(20, asString(row.get("user_agent")));
    }

    private static void setNullableInt(PreparedStatement ps, int index, Object value) throws SQLException {
        if (value == null) {
            ps.setNull(index, Types.INTEGER);
        } else {
            ps.setInt(index, (int)asLong(value, 0L));
        }
    }

    private static void setNullableLong(PreparedStatement ps, int index, Object value) throws SQLException {
        if (value == null) {
            ps.setNull(index, Types.INTEGER);
        } else {
            ps.setLong(index, asLong(value, 0L));
        }
    }

    private static long asLong(Object value, long defaultValue) {
        if (value instanceof Number) {
            return ((Number)value).longValue();
        }
        if (value instanceof String) {
            try {
                return Long.parseLong(((String)value).trim());
            } catch (NumberFormatException e) {
                return defaultValue;
            }
        }
        return defaultValue;
    }

    private static String asString(Object value) {
        return value == null ? null : String.valueOf(value);
    }

    private static Long parseLongOrNull(String value) {
        if (StringUtils.isBlank(value)) {
            return null;
        }
        try {
            return Long.parseLong(value.trim());
        } catch (NumberFormatException e) {
            return null;
        }
    }

    private void rollbackQuietly() {
        try {
            connection.rollback();
        } catch (SQLException e) {
            log.warn("Failed to rollback monitor store transaction: {}", e.getMessage());
        }
    }

    private void setAutoCommitQuietly() {
        try {
            connection.setAutoCommit(true);
        } catch (SQLException e) {
            log.warn("Failed to restore auto-commit on monitor store: {}", e.getMessage());
        }
    }

    private void closeQuietly() {
        if (connection != null) {
            try {
                connection.close();
            } catch (SQLException e) {
                log.warn("Failed to close monitor store connection: {}", e.getMessage());
            }
            connection = null;
        }
    }
}