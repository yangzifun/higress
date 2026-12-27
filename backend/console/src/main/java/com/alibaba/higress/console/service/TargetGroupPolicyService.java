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

import java.util.ArrayList;
import java.util.Arrays;
import java.util.HashMap;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

import javax.annotation.Resource;

import org.apache.commons.collections4.MapUtils;
import org.apache.commons.lang3.StringUtils;
import org.springframework.stereotype.Service;

import com.alibaba.fastjson.JSON;
import com.alibaba.fastjson.JSONObject;
import com.alibaba.higress.console.model.TargetGroupPolicy;
import com.alibaba.higress.sdk.exception.BusinessException;
import com.alibaba.higress.sdk.exception.ResourceConflictException;
import com.alibaba.higress.sdk.exception.ValidationException;
import com.alibaba.higress.sdk.http.HttpStatus;
import com.alibaba.higress.sdk.service.kubernetes.KubernetesClientService;
import com.alibaba.higress.sdk.service.kubernetes.KubernetesUtil;
import com.alibaba.higress.sdk.service.kubernetes.crd.istio.V1DestinationRule;
import com.alibaba.higress.sdk.util.ValidateUtil;

import io.kubernetes.client.openapi.ApiException;
import io.kubernetes.client.openapi.models.V1ConfigMap;
import io.kubernetes.client.openapi.models.V1ObjectMeta;
import lombok.extern.slf4j.Slf4j;

/**
 * Applies target group (service source) traffic policies as istio DestinationRule resources in the controller
 * namespace. Real DestinationRule fields are used wherever the Istio API supports them:
 * <ul>
 * <li>outlierDetection (consecutive5xxErrors / interval / baseEjectionTime / maxEjectionPercent / minHealthPercent)</li>
 * <li>connectionPool.tcp / connectionPool.http and loadBalancer.simple (optional sections)</li>
 * <li>cookie session affinity via loadBalancer.consistentHash.httpCookie (DestinationRule has no sessionAffinity
 * field; simple and consistentHash are mutually exclusive). The affinity intent is also mirrored into the
 * alb-session ConfigMap keyed by target group name.</li>
 * <li>slow start window via loadBalancer.warmupDurationSecs when the cluster CRD schema supports it; otherwise the
 * window/aggression are stored in the higress.io/target-group-slow-start annotation as a placeholder. aggression has
 * no Istio field and is always annotation-only.</li>
 * </ul>
 * When the DestinationRule CRD is missing or the K8s API is unreachable, the APIs return writable=false with a
 * message instead of failing, so the frontend can fall back to local storage.
 */
@Slf4j
@Service
public class TargetGroupPolicyService {

    private static final String SESSION_CONFIG_MAP_NAME = "alb-session";
    private static final String SLOW_START_ANNOTATION_KEY = "higress.io/target-group-slow-start";
    private static final String SLOW_START_AGGRESSION_ANNOTATION_KEY = "higress.io/target-group-slow-start-aggression";
    private static final String DEFAULT_COOKIE_NAME = "alb-affinity";
    private static final String DEFAULT_LB_SIMPLE = "ROUND_ROBIN";
    private static final int DEFAULT_CONSECUTIVE_5XX = 5;
    private static final int DEFAULT_INTERVAL_SECONDS = 10;
    private static final int DEFAULT_BASE_EJECTION_TIME_SECONDS = 30;
    private static final int DEFAULT_MAX_EJECTION_PERCENT = 10;
    private static final int DEFAULT_SLOW_START_WINDOW_SECONDS = 60;
    private static final double DEFAULT_SLOW_START_AGGRESSION = 1.0;
    private static final List<String> ALLOWED_SIMPLE_LB =
        Arrays.asList("ROUND_ROBIN", "LEAST_CONN", "LEAST_REQUEST", "RANDOM", "PASSTHROUGH");
    private static final Pattern DURATION_PATTERN = Pattern.compile("^(\\d+(?:\\.\\d+)?)(ms|s|m|h)$");

    private KubernetesClientService kubernetesClientService;

    @Resource
    public void setKubernetesClientService(KubernetesClientService kubernetesClientService) {
        this.kubernetesClientService = kubernetesClientService;
    }

    public TargetGroupPolicy getPolicy(String name) {
        validateGroupName(name);
        TargetGroupPolicy policy = defaultPolicy(name);
        String detectedVersion;
        V1DestinationRule rule;
        try {
            detectedVersion = kubernetesClientService.getDestinationRuleApiVersion();
            rule = kubernetesClientService.readDestinationRule(crName(name));
        } catch (ApiException e) {
            log.warn("Failed to read DestinationRule for target group {}: {}", name, e.getMessage());
            policy.setWritable(false);
            policy.setMessage("读取 DestinationRule 失败：" + apiErrorMessage(e));
            return policy;
        }
        JSONObject sessionRecord = readSessionRecord(name);
        if (detectedVersion == null) {
            policy.setWritable(false);
            policy.setMessage("集群未安装 DestinationRule CRD（networking.istio.io），策略无法下发。");
            applySessionRecord(policy, sessionRecord);
            return policy;
        }
        policy.setWritable(true);
        policy.setApiVersion(V1DestinationRule.API_GROUP + "/" + detectedVersion);
        if (rule == null) {
            policy.getNotes().add("目标组 " + name + " 尚无 DestinationRule，返回默认空策略；PUT 将创建。");
            applySessionRecord(policy, sessionRecord);
            return policy;
        }
        policy.setExists(true);
        if (rule.getMetadata() != null) {
            policy.setVersion(rule.getMetadata().getResourceVersion());
        }
        if (StringUtils.isNotBlank(rule.getApiVersion())) {
            policy.setApiVersion(rule.getApiVersion());
        }
        Map<String, Object> spec = rule.getSpec() != null ? rule.getSpec() : new LinkedHashMap<String, Object>();
        policy.setHost(str(spec.get("host")));
        Map<String, Object> trafficPolicy = asMap(spec.get("trafficPolicy"));
        if (trafficPolicy == null) {
            trafficPolicy = new LinkedHashMap<>();
        }
        Map<String, Object> loadBalancer = asMap(trafficPolicy.get("loadBalancer"));
        fillOutlierDetection(policy, asMap(trafficPolicy.get("outlierDetection")));
        fillConnectionPool(policy, asMap(trafficPolicy.get("connectionPool")));
        fillLoadBalancerAndSession(policy, loadBalancer);
        fillSlowStart(policy, loadBalancer, rule.getMetadata());
        applySessionRecord(policy, sessionRecord);
        buildNotes(policy, name);
        return policy;
    }

    public TargetGroupPolicy updatePolicy(String name, TargetGroupPolicy input) {
        validateGroupName(name);
        if (input == null) {
            throw new ValidationException("Policy body is required.");
        }
        String detectedVersion;
        boolean warmupSupported;
        V1DestinationRule existing;
        try {
            detectedVersion = kubernetesClientService.getDestinationRuleApiVersion();
            if (detectedVersion == null) {
                return notWritable(name, input,
                    "集群未安装 DestinationRule CRD（networking.istio.io），策略无法下发。");
            }
            warmupSupported = kubernetesClientService.isDestinationRuleWarmupSupported();
            existing = kubernetesClientService.readDestinationRule(crName(name));
        } catch (ApiException e) {
            log.warn("Failed to read DestinationRule for target group {}: {}", name, e.getMessage());
            return notWritable(name, input, "读取 DestinationRule 失败：" + apiErrorMessage(e));
        }

        V1DestinationRule rule = existing != null ? existing : new V1DestinationRule();
        if (rule.getMetadata() == null) {
            rule.setMetadata(new V1ObjectMeta());
        }
        rule.getMetadata().setName(crName(name));

        Map<String, Object> spec =
            rule.getSpec() != null ? new LinkedHashMap<>(rule.getSpec()) : new LinkedHashMap<String, Object>();
        String existingHost = str(spec.get("host"));
        String host = StringUtils.isNotBlank(input.getHost()) ? input.getHost().trim()
            : (StringUtils.isNotBlank(existingHost) ? existingHost : "*." + name);
        spec.put("host", host);

        Map<String, Object> existedTrafficPolicy = asMap(spec.get("trafficPolicy"));
        Map<String, Object> trafficPolicy = existedTrafficPolicy != null ? new LinkedHashMap<>(existedTrafficPolicy)
            : new LinkedHashMap<String, Object>();

        applyOutlierDetection(trafficPolicy, input.getOutlierDetection());
        applyConnectionPool(trafficPolicy, input.getConnectionPool());
        boolean sessionEnabled = applyLoadBalancerAndSlowStart(trafficPolicy, rule.getMetadata(), input,
            warmupSupported);

        spec.put("trafficPolicy", trafficPolicy);
        rule.setSpec(spec);

        try {
            if (existing == null) {
                kubernetesClientService.createDestinationRule(rule);
            } else {
                kubernetesClientService.replaceDestinationRule(rule);
            }
        } catch (ApiException e) {
            if (e.getCode() == HttpStatus.CONFLICT) {
                throw new ResourceConflictException(
                    "DestinationRule for target group " + name + " was modified concurrently. Please retry.");
            }
            log.warn("Failed to apply DestinationRule for target group {}: {}", name, e.getMessage());
            return notWritable(name, input, "下发 DestinationRule 失败：" + apiErrorMessage(e));
        }

        updateSessionRecord(name, sessionEnabled ? input.getSession() : null);
        return getPolicy(name);
    }

    private static TargetGroupPolicy notWritable(String name, TargetGroupPolicy input, String message) {
        TargetGroupPolicy policy = defaultPolicy(name);
        policy.setWritable(false);
        policy.setMessage(message);
        if (input.getOutlierDetection() != null) {
            policy.setOutlierDetection(input.getOutlierDetection());
        }
        if (input.getSession() != null) {
            policy.setSession(input.getSession());
        }
        if (input.getSlowStart() != null) {
            policy.setSlowStart(input.getSlowStart());
        }
        return policy;
    }

    private static void validateGroupName(String name) {
        if (StringUtils.isBlank(name) || !ValidateUtil.checkServiceName(name)) {
            throw new ValidationException("Invalid target group name: " + name
                + ". Name can only contain letters, numbers and hyphens, 1-63 characters.");
        }
    }

    // DestinationRule metadata.name must be a lowercase DNS label; source names may be capitalized.
    private static String crName(String name) {
        return name.toLowerCase(Locale.ROOT);
    }

    private static TargetGroupPolicy defaultPolicy(String name) {
        TargetGroupPolicy policy = new TargetGroupPolicy();
        policy.setName(name);
        policy.setExists(false);
        policy.setWritable(false);
        TargetGroupPolicy.OutlierDetection outlierDetection = new TargetGroupPolicy.OutlierDetection();
        outlierDetection.setEnabled(false);
        outlierDetection.setConsecutive5xx(DEFAULT_CONSECUTIVE_5XX);
        outlierDetection.setInterval(DEFAULT_INTERVAL_SECONDS);
        outlierDetection.setBaseEjectionTime(DEFAULT_BASE_EJECTION_TIME_SECONDS);
        outlierDetection.setMaxEjectionPercent(DEFAULT_MAX_EJECTION_PERCENT);
        policy.setOutlierDetection(outlierDetection);
        TargetGroupPolicy.LoadBalancer loadBalancer = new TargetGroupPolicy.LoadBalancer();
        loadBalancer.setSimple(DEFAULT_LB_SIMPLE);
        policy.setLoadBalancer(loadBalancer);
        TargetGroupPolicy.Session session = new TargetGroupPolicy.Session();
        session.setEnabled(false);
        session.setCookieName(DEFAULT_COOKIE_NAME);
        session.setTtl(0);
        policy.setSession(session);
        TargetGroupPolicy.SlowStart slowStart = new TargetGroupPolicy.SlowStart();
        slowStart.setEnabled(false);
        slowStart.setWindow(DEFAULT_SLOW_START_WINDOW_SECONDS);
        slowStart.setAggression(DEFAULT_SLOW_START_AGGRESSION);
        policy.setSlowStart(slowStart);
        policy.setNotes(new ArrayList<String>());
        return policy;
    }

    private static void fillOutlierDetection(TargetGroupPolicy policy, Map<String, Object> outlier) {
        if (MapUtils.isEmpty(outlier)) {
            return;
        }
        TargetGroupPolicy.OutlierDetection od = policy.getOutlierDetection();
        od.setEnabled(true);
        Integer consecutive5xx = intOr(outlier.get("consecutive5xxErrors"), null);
        if (consecutive5xx != null) {
            od.setConsecutive5xx(consecutive5xx);
        }
        Integer interval = parseDurationSeconds(str(outlier.get("interval")));
        if (interval != null) {
            od.setInterval(interval);
        }
        Integer baseEjectionTime = parseDurationSeconds(str(outlier.get("baseEjectionTime")));
        if (baseEjectionTime != null) {
            od.setBaseEjectionTime(baseEjectionTime);
        }
        Integer maxEjectionPercent = intOr(outlier.get("maxEjectionPercent"), null);
        if (maxEjectionPercent != null) {
            od.setMaxEjectionPercent(maxEjectionPercent);
        }
        od.setMinHealthPercent(intOr(outlier.get("minHealthPercent"), null));
    }

    private static void fillConnectionPool(TargetGroupPolicy policy, Map<String, Object> pool) {
        if (MapUtils.isEmpty(pool)) {
            return;
        }
        TargetGroupPolicy.ConnectionPool connectionPool = new TargetGroupPolicy.ConnectionPool();
        Map<String, Object> tcp = asMap(pool.get("tcp"));
        if (MapUtils.isNotEmpty(tcp)) {
            TargetGroupPolicy.ConnectionPool.Tcp tcpConfig = new TargetGroupPolicy.ConnectionPool.Tcp();
            tcpConfig.setMaxConnections(intOr(tcp.get("maxConnections"), null));
            tcpConfig.setConnectTimeout(str(tcp.get("connectTimeout")));
            connectionPool.setTcp(tcpConfig);
        }
        Map<String, Object> http = asMap(pool.get("http"));
        if (MapUtils.isNotEmpty(http)) {
            TargetGroupPolicy.ConnectionPool.Http httpConfig = new TargetGroupPolicy.ConnectionPool.Http();
            httpConfig.setHttp1MaxPendingRequests(intOr(http.get("http1MaxPendingRequests"), null));
            httpConfig.setHttp2MaxRequests(intOr(http.get("http2MaxRequests"), null));
            httpConfig.setMaxRequestsPerConnection(intOr(http.get("maxRequestsPerConnection"), null));
            httpConfig.setMaxRetries(intOr(http.get("maxRetries"), null));
            connectionPool.setHttp(httpConfig);
        }
        policy.setConnectionPool(connectionPool);
    }

    private static void fillLoadBalancerAndSession(TargetGroupPolicy policy, Map<String, Object> loadBalancer) {
        if (MapUtils.isEmpty(loadBalancer)) {
            return;
        }
        String simple = str(loadBalancer.get("simple"));
        if (StringUtils.isNotBlank(simple)) {
            policy.getLoadBalancer().setSimple(simple);
        }
        Map<String, Object> consistentHash = asMap(loadBalancer.get("consistentHash"));
        Map<String, Object> cookie = consistentHash != null ? asMap(consistentHash.get("httpCookie")) : null;
        if (MapUtils.isNotEmpty(cookie)) {
            TargetGroupPolicy.Session session = policy.getSession();
            session.setEnabled(true);
            session.setCookieName(str(cookie.get("name")));
            Integer ttl = parseDurationSeconds(str(cookie.get("ttl")));
            session.setTtl(ttl != null ? ttl : 0);
            session.setMode(TargetGroupPolicy.SESSION_MODE_CONSISTENT_HASH);
            // simple and consistentHash are mutually exclusive (oneof lb_policy in the Istio API).
            policy.getLoadBalancer().setSimple(null);
        }
    }

    private static void fillSlowStart(TargetGroupPolicy policy, Map<String, Object> loadBalancer,
        V1ObjectMeta metadata) {
        TargetGroupPolicy.SlowStart slowStart = policy.getSlowStart();
        String warmup = loadBalancer != null ? str(loadBalancer.get("warmupDurationSecs")) : null;
        if (StringUtils.isNotBlank(warmup)) {
            slowStart.setEnabled(true);
            Integer window = parseDurationSeconds(warmup);
            slowStart.setWindow(window != null ? window : DEFAULT_SLOW_START_WINDOW_SECONDS);
            slowStart.setMode(TargetGroupPolicy.SLOW_START_MODE_WARMUP);
            String aggression =
                metadata != null ? KubernetesUtil.getAnnotation(metadata, SLOW_START_AGGRESSION_ANNOTATION_KEY) : null;
            slowStart.setAggression(doubleOr(aggression, DEFAULT_SLOW_START_AGGRESSION));
            return;
        }
        String raw = metadata != null ? KubernetesUtil.getAnnotation(metadata, SLOW_START_ANNOTATION_KEY) : null;
        if (StringUtils.isBlank(raw)) {
            return;
        }
        try {
            JSONObject placeholder = JSON.parseObject(raw);
            slowStart.setEnabled(true);
            Integer window = placeholder.getInteger("window");
            slowStart.setWindow(window != null ? window : DEFAULT_SLOW_START_WINDOW_SECONDS);
            Double aggression = placeholder.getDouble("aggression");
            slowStart.setAggression(aggression != null ? aggression : DEFAULT_SLOW_START_AGGRESSION);
            slowStart.setMode(TargetGroupPolicy.SLOW_START_MODE_ANNOTATION);
        } catch (Exception e) {
            log.warn("Failed to parse slow start annotation for target group {}: {}", policy.getName(), e.getMessage());
        }
    }

    private static void applySessionRecord(TargetGroupPolicy policy, JSONObject record) {
        if (record == null) {
            return;
        }
        TargetGroupPolicy.Session session = policy.getSession();
        if (Boolean.TRUE.equals(session.getEnabled())) {
            // The DestinationRule already provides real cookie affinity; it takes precedence over the record.
            return;
        }
        if (!Boolean.TRUE.equals(record.getBoolean("enabled"))) {
            return;
        }
        session.setEnabled(true);
        session.setCookieName(record.getString("cookieName"));
        Integer ttl = record.getInteger("ttl");
        session.setTtl(ttl != null ? ttl : 0);
        session.setMode(TargetGroupPolicy.SESSION_MODE_CONFIGMAP_ONLY);
    }

    private static void buildNotes(TargetGroupPolicy policy, String name) {
        List<String> notes = policy.getNotes();
        if (Boolean.TRUE.equals(policy.getExists())) {
            notes.add("outlierDetection、connectionPool、loadBalancer.simple 为 Istio DestinationRule 真实支持字段，已直接下发。");
        }
        TargetGroupPolicy.Session session = policy.getSession();
        if (Boolean.TRUE.equals(session.getEnabled())) {
            if (TargetGroupPolicy.SESSION_MODE_CONSISTENT_HASH.equals(session.getMode())) {
                notes.add("DestinationRule 无 sessionAffinity 字段：cookie 会话保持通过 trafficPolicy.loadBalancer.consistentHash.httpCookie "
                    + "真实生效（与 loadBalancer.simple 互斥），并同步记录到 ConfigMap " + SESSION_CONFIG_MAP_NAME + "（键=" + name + "）。");
            } else {
                notes.add("会话保持仅记录在 ConfigMap " + SESSION_CONFIG_MAP_NAME + "（占位），未在 DestinationRule 中真实生效。");
            }
        }
        TargetGroupPolicy.SlowStart slowStart = policy.getSlowStart();
        if (Boolean.TRUE.equals(slowStart.getEnabled())) {
            if (TargetGroupPolicy.SLOW_START_MODE_WARMUP.equals(slowStart.getMode())) {
                notes.add("慢启动窗口通过 trafficPolicy.loadBalancer.warmupDurationSecs 真实下发；aggression 无对应 Istio 字段，"
                    + "存于注解 " + SLOW_START_AGGRESSION_ANNOTATION_KEY + "（占位，未真实生效）。");
            } else {
                notes.add("集群 DestinationRule CRD 不支持 warmupDurationSecs，慢启动 window/aggression 暂存于注解 "
                    + SLOW_START_ANNOTATION_KEY + "（占位，未真实生效）。");
            }
        }
    }

    private static void applyOutlierDetection(Map<String, Object> trafficPolicy,
        TargetGroupPolicy.OutlierDetection od) {
        if (od == null || !Boolean.TRUE.equals(od.getEnabled())) {
            trafficPolicy.remove("outlierDetection");
            return;
        }
        int consecutive5xx = od.getConsecutive5xx() != null ? od.getConsecutive5xx() : DEFAULT_CONSECUTIVE_5XX;
        if (consecutive5xx < 0) {
            throw new ValidationException("outlierDetection.consecutive5xx must be >= 0.");
        }
        int interval = od.getInterval() != null ? od.getInterval() : DEFAULT_INTERVAL_SECONDS;
        if (interval < 1) {
            throw new ValidationException("outlierDetection.interval must be >= 1 second.");
        }
        int baseEjectionTime =
            od.getBaseEjectionTime() != null ? od.getBaseEjectionTime() : DEFAULT_BASE_EJECTION_TIME_SECONDS;
        if (baseEjectionTime < 1) {
            throw new ValidationException("outlierDetection.baseEjectionTime must be >= 1 second.");
        }
        int maxEjectionPercent =
            od.getMaxEjectionPercent() != null ? od.getMaxEjectionPercent() : DEFAULT_MAX_EJECTION_PERCENT;
        if (maxEjectionPercent < 0 || maxEjectionPercent > 100) {
            throw new ValidationException("outlierDetection.maxEjectionPercent must be within [0, 100].");
        }
        Map<String, Object> outlier = new LinkedHashMap<>();
        outlier.put("consecutive5xxErrors", consecutive5xx);
        outlier.put("interval", interval + "s");
        outlier.put("baseEjectionTime", baseEjectionTime + "s");
        outlier.put("maxEjectionPercent", maxEjectionPercent);
        if (od.getMinHealthPercent() != null) {
            if (od.getMinHealthPercent() < 0 || od.getMinHealthPercent() > 100) {
                throw new ValidationException("outlierDetection.minHealthPercent must be within [0, 100].");
            }
            outlier.put("minHealthPercent", od.getMinHealthPercent());
        }
        trafficPolicy.put("outlierDetection", outlier);
    }

    private static void applyConnectionPool(Map<String, Object> trafficPolicy, TargetGroupPolicy.ConnectionPool cp) {
        if (cp == null || (cp.getTcp() == null && cp.getHttp() == null)) {
            trafficPolicy.remove("connectionPool");
            return;
        }
        Map<String, Object> pool = new LinkedHashMap<>();
        if (cp.getTcp() != null) {
            Map<String, Object> tcp = new LinkedHashMap<>();
            putNonNegative(tcp, "maxConnections", cp.getTcp().getMaxConnections(), "connectionPool.tcp.maxConnections");
            if (StringUtils.isNotBlank(cp.getTcp().getConnectTimeout())) {
                tcp.put("connectTimeout",
                    validateDuration(cp.getTcp().getConnectTimeout(), "connectionPool.tcp.connectTimeout"));
            }
            if (!tcp.isEmpty()) {
                pool.put("tcp", tcp);
            }
        }
        if (cp.getHttp() != null) {
            Map<String, Object> http = new LinkedHashMap<>();
            putNonNegative(http, "http1MaxPendingRequests", cp.getHttp().getHttp1MaxPendingRequests(),
                "connectionPool.http.http1MaxPendingRequests");
            putNonNegative(http, "http2MaxRequests", cp.getHttp().getHttp2MaxRequests(),
                "connectionPool.http.http2MaxRequests");
            putNonNegative(http, "maxRequestsPerConnection", cp.getHttp().getMaxRequestsPerConnection(),
                "connectionPool.http.maxRequestsPerConnection");
            putNonNegative(http, "maxRetries", cp.getHttp().getMaxRetries(), "connectionPool.http.maxRetries");
            if (!http.isEmpty()) {
                pool.put("http", http);
            }
        }
        if (pool.isEmpty()) {
            trafficPolicy.remove("connectionPool");
            return;
        }
        trafficPolicy.put("connectionPool", pool);
    }

    private static boolean applyLoadBalancerAndSlowStart(Map<String, Object> trafficPolicy, V1ObjectMeta metadata,
        TargetGroupPolicy input, boolean warmupSupported) {
        TargetGroupPolicy.Session session = input.getSession();
        boolean sessionEnabled = session != null && Boolean.TRUE.equals(session.getEnabled());
        Map<String, Object> loadBalancer = new LinkedHashMap<>();
        if (sessionEnabled) {
            Map<String, Object> cookie = new LinkedHashMap<>();
            cookie.put("name", StringUtils.isNotBlank(session.getCookieName()) ? session.getCookieName().trim()
                : DEFAULT_COOKIE_NAME);
            int ttl = session.getTtl() != null ? session.getTtl() : 0;
            if (ttl < 0) {
                throw new ValidationException("session.ttl must be >= 0 seconds (0 means a session cookie).");
            }
            // A present-and-zero TTL makes Istio generate a session cookie; a positive TTL generates a persistent one.
            cookie.put("ttl", ttl + "s");
            Map<String, Object> consistentHash = new LinkedHashMap<>();
            consistentHash.put("httpCookie", cookie);
            loadBalancer.put("consistentHash", consistentHash);
        } else {
            String simple =
                input.getLoadBalancer() != null ? StringUtils.trimToNull(input.getLoadBalancer().getSimple()) : null;
            if (simple == null) {
                simple = DEFAULT_LB_SIMPLE;
            }
            simple = simple.toUpperCase(Locale.ROOT);
            if (!ALLOWED_SIMPLE_LB.contains(simple)) {
                throw new ValidationException(
                    "Unsupported loadBalancer.simple: " + simple + ". Allowed values: " + ALLOWED_SIMPLE_LB);
            }
            loadBalancer.put("simple", simple);
        }

        TargetGroupPolicy.SlowStart slowStart = input.getSlowStart();
        boolean slowStartEnabled = slowStart != null && Boolean.TRUE.equals(slowStart.getEnabled());
        if (slowStartEnabled) {
            int window = slowStart.getWindow() != null ? slowStart.getWindow() : DEFAULT_SLOW_START_WINDOW_SECONDS;
            if (window < 1) {
                throw new ValidationException("slowStart.window must be >= 1 second.");
            }
            double aggression =
                slowStart.getAggression() != null ? slowStart.getAggression() : DEFAULT_SLOW_START_AGGRESSION;
            if (aggression < 1) {
                throw new ValidationException("slowStart.aggression must be >= 1.");
            }
            if (warmupSupported) {
                loadBalancer.put("warmupDurationSecs", window + "s");
                KubernetesUtil.setAnnotation(metadata, SLOW_START_AGGRESSION_ANNOTATION_KEY,
                    formatAggression(aggression));
                removeAnnotation(metadata, SLOW_START_ANNOTATION_KEY);
            } else {
                Map<String, Object> placeholder = new LinkedHashMap<>();
                placeholder.put("window", window);
                placeholder.put("aggression", aggression);
                KubernetesUtil.setAnnotation(metadata, SLOW_START_ANNOTATION_KEY, JSON.toJSONString(placeholder));
                removeAnnotation(metadata, SLOW_START_AGGRESSION_ANNOTATION_KEY);
            }
        } else {
            removeAnnotation(metadata, SLOW_START_ANNOTATION_KEY);
            removeAnnotation(metadata, SLOW_START_AGGRESSION_ANNOTATION_KEY);
        }
        trafficPolicy.put("loadBalancer", loadBalancer);
        return sessionEnabled;
    }

    private JSONObject readSessionRecord(String name) {
        try {
            V1ConfigMap configMap = kubernetesClientService.readConfigMap(SESSION_CONFIG_MAP_NAME);
            if (configMap == null || MapUtils.isEmpty(configMap.getData())) {
                return null;
            }
            String raw = configMap.getData().get(name);
            if (StringUtils.isBlank(raw)) {
                return null;
            }
            return JSON.parseObject(raw);
        } catch (ApiException e) {
            log.warn("Failed to read ConfigMap {}: {}", SESSION_CONFIG_MAP_NAME, e.getMessage());
            return null;
        } catch (Exception e) {
            log.warn("Failed to parse session record for target group {}: {}", name, e.getMessage());
            return null;
        }
    }

    private void updateSessionRecord(String name, TargetGroupPolicy.Session session) {
        boolean enabled = session != null && Boolean.TRUE.equals(session.getEnabled());
        try {
            V1ConfigMap configMap = kubernetesClientService.readConfigMap(SESSION_CONFIG_MAP_NAME);
            if (!enabled) {
                if (configMap == null || MapUtils.isEmpty(configMap.getData())
                    || !configMap.getData().containsKey(name)) {
                    return;
                }
                configMap.getData().remove(name);
                if (configMap.getData().isEmpty()) {
                    kubernetesClientService.deleteConfigMap(SESSION_CONFIG_MAP_NAME);
                } else {
                    kubernetesClientService.replaceConfigMap(configMap);
                }
                return;
            }
            Map<String, Object> record = new LinkedHashMap<>();
            record.put("enabled", true);
            record.put("cookieName", StringUtils.isNotBlank(session.getCookieName()) ? session.getCookieName().trim()
                : DEFAULT_COOKIE_NAME);
            record.put("ttl", session.getTtl() != null ? session.getTtl() : 0);
            record.put("mode", TargetGroupPolicy.SESSION_MODE_CONSISTENT_HASH);
            String json = JSON.toJSONString(record);
            if (configMap == null) {
                configMap = new V1ConfigMap();
                configMap.setMetadata(new V1ObjectMeta());
                configMap.getMetadata().setName(SESSION_CONFIG_MAP_NAME);
                configMap.setData(new HashMap<String, String>());
                configMap.getData().put(name, json);
                kubernetesClientService.createConfigMap(configMap);
            } else {
                if (configMap.getData() == null) {
                    configMap.setData(new HashMap<String, String>());
                }
                configMap.getData().put(name, json);
                kubernetesClientService.replaceConfigMap(configMap);
            }
        } catch (ApiException e) {
            throw new BusinessException("Error occurs when updating ConfigMap " + SESSION_CONFIG_MAP_NAME, e);
        }
    }

    private static void removeAnnotation(V1ObjectMeta metadata, String key) {
        if (metadata.getAnnotations() != null) {
            metadata.getAnnotations().remove(key);
        }
    }

    private static String formatAggression(double aggression) {
        if (aggression == Math.floor(aggression)) {
            return String.valueOf((long)aggression);
        }
        return String.valueOf(aggression);
    }

    private static String validateDuration(String value, String field) {
        String trimmed = StringUtils.trimToEmpty(value);
        if (!DURATION_PATTERN.matcher(trimmed).matches()) {
            throw new ValidationException(field + " must be a duration like 10s/500ms/1m/1h, got: " + value);
        }
        return trimmed;
    }

    private static Integer parseDurationSeconds(String duration) {
        if (StringUtils.isBlank(duration)) {
            return null;
        }
        Matcher matcher = DURATION_PATTERN.matcher(duration.trim());
        if (!matcher.matches()) {
            return null;
        }
        double value = Double.parseDouble(matcher.group(1));
        String unit = matcher.group(2);
        if ("ms".equals(unit)) {
            value /= 1000;
        } else if ("m".equals(unit)) {
            value *= 60;
        } else if ("h".equals(unit)) {
            value *= 3600;
        }
        return (int)Math.round(value);
    }

    private static void putNonNegative(Map<String, Object> map, String key, Integer value, String field) {
        if (value == null) {
            return;
        }
        if (value < 0) {
            throw new ValidationException(field + " must be >= 0.");
        }
        map.put(key, value);
    }

    private static String apiErrorMessage(ApiException e) {
        String body = e.getResponseBody();
        return "K8s API error " + e.getCode()
            + (StringUtils.isNotBlank(body) ? ": " + StringUtils.abbreviate(body, 300) : "");
    }

    @SuppressWarnings("unchecked")
    private static Map<String, Object> asMap(Object value) {
        return value instanceof Map ? (Map<String, Object>)value : null;
    }

    private static String str(Object value) {
        return value == null ? null : String.valueOf(value);
    }

    private static Integer intOr(Object value, Integer defaultValue) {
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

    private static double doubleOr(String value, double defaultValue) {
        if (StringUtils.isBlank(value)) {
            return defaultValue;
        }
        try {
            return Double.parseDouble(value.trim());
        } catch (NumberFormatException e) {
            return defaultValue;
        }
    }
}
