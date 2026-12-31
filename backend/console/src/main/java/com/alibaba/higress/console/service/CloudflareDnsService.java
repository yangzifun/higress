/*
 * Copyright (c) 2022-2025 Alibaba Group Holding Ltd.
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

import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.io.UnsupportedEncodingException;
import java.net.HttpURLConnection;
import java.net.URL;
import java.net.URLEncoder;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;

import org.apache.commons.lang3.StringUtils;
import org.springframework.stereotype.Service;

import com.alibaba.higress.sdk.exception.BusinessException;
import com.fasterxml.jackson.core.JsonProcessingException;
import com.fasterxml.jackson.databind.ObjectMapper;

import lombok.extern.slf4j.Slf4j;

/**
 * Cloudflare DNS v4 API client for ACME DNS-01 proxy issuance: the primary domains' challenge names are
 * CNAME-delegated to {@code _acme-challenge.<cfProxyDomain>} and this service manages the TXT records of that
 * name in the Cloudflare-hosted zone, authenticated with an API token carrying Zone.DNS edit permission.
 *
 * <p>
 * Implemented directly on HttpURLConnection and Jackson (10s connect/read timeouts). Any API failure throws a
 * {@link BusinessException} whose message carries the HTTP status and the Cloudflare errors array.
 * </p>
 */
@Slf4j
@Service
public class CloudflareDnsService {

    private static final String API_BASE = "https://api.cloudflare.com/client/v4";
    private static final String CHALLENGE_PREFIX = "_acme-challenge.";
    private static final int HTTP_TIMEOUT_MILLIS = 10000;
    private static final int RECORD_TTL = 60;
    private static final int PAGE_SIZE = 100;
    private static final ObjectMapper JSON_MAPPER = new ObjectMapper();

    /**
     * Resolve the Cloudflare zone id of the proxy domain via GET /zones?name=... (first result).
     */
    public String zoneId(String token, String proxyDomain) {
        requireConfig(token, proxyDomain);
        // The proxy domain may be a subdomain of the Cloudflare zone (e.g. acme.example.com within zone
        // example.com); walk up the labels until a zone matches.
        String candidate = StringUtils.lowerCase(proxyDomain.trim());
        while (true) {
            String url = API_BASE + "/zones?name=" + urlEncode(candidate);
            Map<String, Object> body = callAndParse("GET", url, token, null, "list zones for " + candidate);
            List<Map<String, Object>> zones = mapList(body.get("result"));
            if (!zones.isEmpty()) {
                String zoneId = stringValue(zones.get(0).get("id"));
                if (zoneId != null) {
                    return zoneId;
                }
            }
            int dot = candidate.indexOf('.');
            if (dot < 0 || candidate.indexOf('.', dot + 1) < 0) {
                break;
            }
            candidate = candidate.substring(dot + 1);
        }
        throw new BusinessException("Cloudflare returned no zone for " + proxyDomain
            + "; check cfProxyDomain and the API token's zone access.");
    }

    /**
     * Replace the DNS-01 TXT records of {@code _acme-challenge.<proxyDomain>}: delete every existing TXT record
     * of that name, then create one TXT record (TTL 60) per value.
     */
    public void publishTxt(String token, String proxyDomain, List<String> values) {
        requireConfig(token, proxyDomain);
        List<String> unique = new ArrayList<>();
        if (values != null) {
            for (String value : values) {
                if (StringUtils.isNotBlank(value) && !unique.contains(value)) {
                    unique.add(value);
                }
            }
        }
        if (unique.isEmpty()) {
            throw new BusinessException("No DNS-01 TXT values to publish to Cloudflare.");
        }
        String zoneId = zoneId(token, proxyDomain);
        String name = challengeName(proxyDomain);
        deleteTxtRecords(token, zoneId, name);
        for (String value : unique) {
            Map<String, Object> payload = new LinkedHashMap<>();
            payload.put("type", "TXT");
            payload.put("name", name);
            payload.put("content", value);
            payload.put("ttl", RECORD_TTL);
            callAndParse("POST", API_BASE + "/zones/" + zoneId + "/dns_records", token, toJson(payload),
                "create TXT record " + name);
        }
        log.info("Cloudflare DNS: published {} TXT record(s) for {} in zone {}.", unique.size(), name,
            proxyDomain);
    }

    /**
     * Delete every TXT record of {@code _acme-challenge.<proxyDomain>} (post-issuance cleanup).
     */
    public void clearTxt(String token, String proxyDomain) {
        requireConfig(token, proxyDomain);
        String zoneId = zoneId(token, proxyDomain);
        String name = challengeName(proxyDomain);
        int deleted = deleteTxtRecords(token, zoneId, name);
        log.info("Cloudflare DNS: cleared {} TXT record(s) for {} in zone {}.", deleted, name, proxyDomain);
    }

    /**
     * List the TXT records of the given name and delete them one by one; returns the number of deletions.
     */
    private int deleteTxtRecords(String token, String zoneId, String name) {
        String url = API_BASE + "/zones/" + zoneId + "/dns_records?type=TXT&name=" + urlEncode(name)
            + "&per_page=" + PAGE_SIZE;
        Map<String, Object> body = callAndParse("GET", url, token, null, "list TXT records " + name);
        int deleted = 0;
        for (Map<String, Object> record : mapList(body.get("result"))) {
            String recordId = stringValue(record.get("id"));
            if (recordId == null) {
                continue;
            }
            callAndParse("DELETE", API_BASE + "/zones/" + zoneId + "/dns_records/" + recordId, token, null,
                "delete TXT record " + recordId);
            deleted++;
        }
        return deleted;
    }

    private static void requireConfig(String token, String proxyDomain) {
        if (StringUtils.isBlank(token)) {
            throw new BusinessException("Cloudflare API token (cfApiToken) is not configured.");
        }
        if (StringUtils.isBlank(proxyDomain)) {
            throw new BusinessException("Cloudflare proxy domain (cfProxyDomain) is not configured.");
        }
    }

    private static String challengeName(String proxyDomain) {
        return CHALLENGE_PREFIX + StringUtils.lowerCase(proxyDomain.trim());
    }

    // ---------------------------------------------------------------------
    // HTTP helpers
    // ---------------------------------------------------------------------

    /**
     * Call the Cloudflare API and require HTTP 200 plus success=true; the failure message carries the errors.
     */
    private Map<String, Object> callAndParse(String method, String url, String token, String jsonBody,
        String action) {
        HttpResponse response;
        try {
            response = http(method, url, token, jsonBody);
        } catch (IOException e) {
            throw new BusinessException("Cloudflare API request failed (" + action + "): " + e.getMessage(), e);
        }
        Map<String, Object> body = parseJsonObject(response.body);
        boolean success = response.status == HttpURLConnection.HTTP_OK && body != null
            && Boolean.TRUE.equals(body.get("success"));
        if (!success) {
            String detail = body != null ? errorSummary(body) : StringUtils.abbreviate(response.body, 300);
            throw new BusinessException("Cloudflare API failed to " + action + ": HTTP " + response.status
                + (StringUtils.isNotBlank(detail) ? ", " + detail : ""));
        }
        return body;
    }

    private static HttpResponse http(String method, String url, String token, String jsonBody) throws IOException {
        HttpURLConnection connection = (HttpURLConnection)new URL(url).openConnection();
        try {
            connection.setRequestMethod(method);
            connection.setConnectTimeout(HTTP_TIMEOUT_MILLIS);
            connection.setReadTimeout(HTTP_TIMEOUT_MILLIS);
            connection.setRequestProperty("Authorization", "Bearer " + token);
            connection.setRequestProperty("Accept", "application/json");
            if (jsonBody != null) {
                connection.setDoOutput(true);
                connection.setRequestProperty("Content-Type", "application/json");
                try (OutputStream out = connection.getOutputStream()) {
                    out.write(jsonBody.getBytes(StandardCharsets.UTF_8));
                }
            }
            return readResponse(connection);
        } finally {
            connection.disconnect();
        }
    }

    private static HttpResponse readResponse(HttpURLConnection connection) throws IOException {
        int status = connection.getResponseCode();
        InputStream stream = status >= HttpURLConnection.HTTP_BAD_REQUEST ? connection.getErrorStream()
            : connection.getInputStream();
        return new HttpResponse(status, readStream(stream));
    }

    private static String readStream(InputStream stream) throws IOException {
        if (stream == null) {
            return "";
        }
        try (InputStream in = stream) {
            ByteArrayOutputStream buffer = new ByteArrayOutputStream();
            byte[] chunk = new byte[4096];
            int read;
            while ((read = in.read(chunk)) != -1) {
                buffer.write(chunk, 0, read);
            }
            return new String(buffer.toByteArray(), StandardCharsets.UTF_8);
        }
    }

    private static String urlEncode(String value) {
        try {
            return URLEncoder.encode(value, StandardCharsets.UTF_8.name());
        } catch (UnsupportedEncodingException e) {
            // UTF-8 is guaranteed by the Java specification.
            throw new IllegalStateException("UTF-8 encoding is not available.", e);
        }
    }

    // ---------------------------------------------------------------------
    // JSON helpers
    // ---------------------------------------------------------------------

    private static String toJson(Object value) {
        try {
            return JSON_MAPPER.writeValueAsString(value);
        } catch (JsonProcessingException e) {
            throw new BusinessException("Failed to serialize the Cloudflare DNS request.", e);
        }
    }

    @SuppressWarnings("unchecked")
    private static Map<String, Object> parseJsonObject(String json) {
        if (StringUtils.isBlank(json)) {
            return null;
        }
        try {
            Object parsed = JSON_MAPPER.readValue(json, Object.class);
            return parsed instanceof Map ? (Map<String, Object>)parsed : null;
        } catch (IOException e) {
            return null;
        }
    }

    @SuppressWarnings("unchecked")
    private static List<Map<String, Object>> mapList(Object value) {
        List<Map<String, Object>> result = new ArrayList<>();
        if (value instanceof List) {
            for (Object item : (List<?>)value) {
                if (item instanceof Map) {
                    result.add((Map<String, Object>)item);
                }
            }
        }
        return result;
    }

    /**
     * Render the Cloudflare errors array as "code: message" pairs for exception messages.
     */
    private static String errorSummary(Map<String, Object> body) {
        List<String> parts = new ArrayList<>();
        for (Map<String, Object> error : mapList(body.get("errors"))) {
            String code = stringValue(error.get("code"));
            String message = stringValue(error.get("message"));
            parts.add((code != null ? code + ": " : "") + (message != null ? message : "unknown error"));
        }
        return parts.isEmpty() ? "no error detail provided" : "errors=[" + String.join("; ", parts) + "]";
    }

    private static String stringValue(Object value) {
        return value != null ? StringUtils.trimToNull(String.valueOf(value)) : null;
    }

    private static final class HttpResponse {

        private final int status;
        private final String body;

        private HttpResponse(int status, String body) {
            this.status = status;
            this.body = body;
        }
    }
}
