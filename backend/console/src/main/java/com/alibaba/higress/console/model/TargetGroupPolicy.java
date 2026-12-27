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
package com.alibaba.higress.console.model;

import java.util.List;

import io.swagger.v3.oas.annotations.media.Schema;
import lombok.Data;

/**
 * Traffic policy of a target group (service source), backed by an istio DestinationRule named after the target group
 * in the controller namespace. Contract aligned with frontend services/alb.ts: durations are integer seconds, the
 * session affinity section is named {@code session}, and {@code writable=false} plus {@code message} tell the caller
 * that the policy could not be persisted to the cluster (e.g. DestinationRule CRD missing).
 *
 * <p>Mapping to the real Istio DestinationRule schema:
 * <ul>
 * <li>outlierDetection -> trafficPolicy.outlierDetection (consecutive5xxErrors / interval / baseEjectionTime /
 * maxEjectionPercent / minHealthPercent)</li>
 * <li>session (cookie affinity) -> trafficPolicy.loadBalancer.consistentHash.httpCookie; DestinationRule has no
 * sessionAffinity field. The intent is also mirrored into the alb-session ConfigMap keyed by target group name.</li>
 * <li>slowStart.window -> trafficPolicy.loadBalancer.warmupDurationSecs when the cluster CRD supports it; otherwise
 * window/aggression are stored in the higress.io/target-group-slow-start annotation as a placeholder. aggression has
 * no Istio field and is always annotation-only.</li>
 * <li>connectionPool / loadBalancer.simple are optional extra sections mapped to the real fields of the same
 * names.</li>
 * </ul>
 */
@Data
@Schema(description = "Target group traffic policy backed by an istio DestinationRule")
public class TargetGroupPolicy {

    public static final String SESSION_MODE_CONSISTENT_HASH = "consistent-hash-cookie";
    public static final String SESSION_MODE_CONFIGMAP_ONLY = "configmap-only";
    public static final String SLOW_START_MODE_WARMUP = "warmup-duration";
    public static final String SLOW_START_MODE_ANNOTATION = "annotation";

    @Schema(description = "Target group (service source) name")
    private String name;

    @Schema(description = "Whether the backing DestinationRule exists")
    private Boolean exists;

    @Schema(description = "Whether the policy can be persisted to the cluster")
    private Boolean writable;

    @Schema(description = "Explanation when writable=false, e.g. DestinationRule CRD missing")
    private String message;

    @Schema(description = "Resource version of the backing DestinationRule")
    private String version;

    @Schema(description = "API version of the backing DestinationRule, e.g. networking.istio.io/v1beta1")
    private String apiVersion;

    @Schema(description = "DestinationRule spec.host. Defaults to *.<targetGroupName> to cover all member services.")
    private String host;

    @Schema(description = "Passive health check (outlier detection)")
    private OutlierDetection outlierDetection;

    @Schema(description = "Cookie-based session affinity")
    private Session session;

    @Schema(description = "Slow start (warmup) settings")
    private SlowStart slowStart;

    @Schema(description = "Optional connection pool settings")
    private ConnectionPool connectionPool;

    @Schema(description = "Optional load balancer settings")
    private LoadBalancer loadBalancer;

    @Schema(description = "Human-readable notes about how the policy is applied")
    private List<String> notes;

    @Data
    @Schema(description = "Outlier detection. Mapped to real DestinationRule trafficPolicy.outlierDetection fields.")
    public static class OutlierDetection {

        @Schema(description = "Whether outlier detection is enabled")
        private Boolean enabled;

        @Schema(description = "Consecutive 5xx errors before ejection. Mapped to consecutive5xxErrors.")
        private Integer consecutive5xx;

        @Schema(description = "Ejection analysis interval in seconds")
        private Integer interval;

        @Schema(description = "Base ejection time in seconds")
        private Integer baseEjectionTime;

        @Schema(description = "Maximum percentage of hosts that can be ejected, 0-100")
        private Integer maxEjectionPercent;

        @Schema(description = "Minimum healthy percentage to keep outlier detection active, 0-100")
        private Integer minHealthPercent;
    }

    @Data
    @Schema(description = "Session affinity. DestinationRule has no sessionAffinity field; cookie affinity is "
        + "applied via trafficPolicy.loadBalancer.consistentHash.httpCookie and mirrored to ConfigMap alb-session.")
    public static class Session {

        @Schema(description = "Whether session affinity is enabled")
        private Boolean enabled;

        @Schema(description = "Cookie name used for affinity")
        private String cookieName;

        @Schema(description = "Cookie TTL in seconds. 0 means a session cookie.")
        private Integer ttl;

        @Schema(description = "How the affinity is applied: consistent-hash-cookie or configmap-only")
        private String mode;
    }

    @Data
    @Schema(description = "Slow start. window is applied via trafficPolicy.loadBalancer.warmupDurationSecs when the "
        + "cluster CRD supports it; otherwise window/aggression are stored in an annotation as a placeholder. "
        + "aggression has no Istio DestinationRule field and is annotation-only.")
    public static class SlowStart {

        @Schema(description = "Whether slow start is enabled")
        private Boolean enabled;

        @Schema(description = "Warmup window in seconds")
        private Integer window;

        @Schema(description = "Aggression factor (>=1). Annotation-only placeholder, not enforced by Istio.")
        private Double aggression;

        @Schema(description = "How the slow start is applied: warmup-duration or annotation")
        private String mode;
    }

    @Data
    @Schema(description = "Connection pool. Mapped to real DestinationRule trafficPolicy.connectionPool fields.")
    public static class ConnectionPool {

        private Tcp tcp;

        private Http http;

        @Data
        public static class Tcp {

            @Schema(description = "Maximum number of TCP connections")
            private Integer maxConnections;

            @Schema(description = "TCP connection timeout, e.g. 3s")
            private String connectTimeout;
        }

        @Data
        public static class Http {

            @Schema(description = "Maximum pending HTTP/1.1 requests")
            private Integer http1MaxPendingRequests;

            @Schema(description = "Maximum active HTTP/2 requests")
            private Integer http2MaxRequests;

            @Schema(description = "Maximum requests per connection")
            private Integer maxRequestsPerConnection;

            @Schema(description = "Maximum retries")
            private Integer maxRetries;
        }
    }

    @Data
    @Schema(description = "Load balancer. simple and consistentHash are mutually exclusive in the Istio API; when "
        + "session affinity is enabled, consistentHash takes precedence.")
    public static class LoadBalancer {

        @Schema(description = "Simple load balancing algorithm",
            allowableValues = {"ROUND_ROBIN", "LEAST_CONN", "LEAST_REQUEST", "RANDOM", "PASSTHROUGH"})
        private String simple;
    }
}