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
import java.util.LinkedHashMap;
import java.util.Map;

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

import io.swagger.v3.oas.annotations.Operation;
import io.swagger.v3.oas.annotations.tags.Tag;

/**
 * Built-in monitoring metrics APIs. Proxies Prometheus query/query_range so the monitoring page is fully same-origin
 * and does not depend on any external dashboard container. Also exposes a health endpoint that distinguishes gateway
 * readiness from metrics-source availability, avoiding false "abnormal" reports when Prometheus is down.
 */
@RestController("MetricsController")
@RequestMapping("/v1/metrics")
@Tag(name = "Metrics APIs")
public class MetricsController {

    private static final int TIMEOUT_MS = 8000;

    @Value("${higress-console.metrics.prometheus-url:http://172.17.0.1:19090}")
    private String prometheusUrl;

    @Value("${higress-console.metrics.gateway-ready-url:http://127.0.0.1:15020/healthz/ready}")
    private String gatewayReadyUrl;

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
        String url = prometheusUrl + "/api/v1/query?query=" + enc(query);
        return ResponseEntity.ok().contentType(MediaType.APPLICATION_JSON).body(fetchOrEmpty(url));
    }

    @GetMapping("/query_range")
    @Operation(summary = "Range query against Prometheus (same-origin proxy)")
    public ResponseEntity<String> queryRange(@RequestParam("query") String query, @RequestParam("start") String start,
        @RequestParam("end") String end, @RequestParam("step") String step) {
        String url = prometheusUrl + "/api/v1/query_range?query=" + enc(query) + "&start=" + enc(start) + "&end="
            + enc(end) + "&step=" + enc(step);
        return ResponseEntity.ok().contentType(MediaType.APPLICATION_JSON).body(fetchOrEmpty(url));
    }

    @GetMapping("/health")
    @Operation(summary = "Gateway readiness and metrics-source availability")
    public ResponseEntity<Response<Map<String, Object>>> health() {
        Map<String, Object> data = new LinkedHashMap<>();
        data.put("gatewayUp", probe(gatewayReadyUrl));
        data.put("metricsUp", probe(prometheusUrl + "/-/ready"));
        return ResponseEntity.ok(Response.success(data));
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
