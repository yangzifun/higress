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
import java.net.HttpURLConnection;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;

import javax.annotation.Resource;

import org.apache.commons.lang3.StringUtils;
import org.springframework.stereotype.Service;

import com.alibaba.higress.sdk.exception.BusinessException;
import com.fasterxml.jackson.core.JsonProcessingException;
import com.fasterxml.jackson.databind.ObjectMapper;

import lombok.extern.slf4j.Slf4j;

/**
 * DCV Worker API client for ACME DNS-01 worker-delegated issuance: the Cloudflare API token is held only by the
 * Cloudflare Worker, never by Higress. The primary domains' challenge names are CNAME-delegated to the random
 * per-domain names returned by /v1/register ({@code <domain>.<random>.dcv.yangzifun.org}), and this service asks
 * the Worker to publish/clear the DNS-01 TXT records at those names inside the Cloudflare-hosted zone,
 * authenticated with the shared key sent as the {@code x-dcv-key} header.
 *
 * <p>
 * Implemented directly on HttpURLConnection and Jackson (10s connect/read timeouts). Any API failure throws a
 * {@link BusinessException} whose message carries the HTTP status and the Worker errors array. The Worker URL
 * defaults to {@link AcmeStateService#DEFAULT_DCV_WORKER_URL} when unset; the shared key (dcvWorkerKey) must be
 * configured.
 * </p>
 */
@Slf4j
@Service
public class DcvWorkerService {

    private static final int HTTP_TIMEOUT_MILLIS = 10000;
    private static final String KEY_HEADER = "x-dcv-key";
    private static final ObjectMapper JSON_MAPPER = new ObjectMapper();

    private AcmeStateService acmeStateService;

    @Resource
    public void setAcmeStateService(AcmeStateService acmeStateService) {
        this.acmeStateService = acmeStateService;
    }

    /**
     * Register a random delegation subdomain for the given primary domain via POST /v1/register; returns the
     * Worker-generated name {@code <domain>.<random>.<base>} that {@code _acme-challenge.<domain>} is CNAME-ed to.
     */
    public String register(String domain) {
        if (StringUtils.isBlank(domain)) {
            throw new BusinessException("A domain is required to register a DCV worker subdomain.");
        }
        Map<String, Object> payload = new LinkedHashMap<>();
        payload.put("domain", StringUtils.lowerCase(domain.trim()));
        Map<String, Object> body = callAndParse("/v1/register", payload, "register " + domain);
        String subdomain = stringValue(body.get("subdomain"));
        if (subdomain == null) {
            throw new BusinessException("DCV worker register returned no subdomain for " + domain + ".");
        }
        log.info("DCV worker: registered subdomain {} for {}.", subdomain, domain);
        return StringUtils.lowerCase(subdomain);
    }

    /**
     * Replace the DNS-01 TXT records of the given delegation name via POST /v1/txt (the Worker clears any
     * existing TXT records of that name first, then creates one TXT record per value).
     */
    public void publishTxt(String name, List<String> values) {
        requireName(name);
        List<String> unique = new ArrayList<>();
        if (values != null) {
            for (String value : values) {
                if (StringUtils.isNotBlank(value) && !unique.contains(value)) {
                    unique.add(value);
                }
            }
        }
        if (unique.isEmpty()) {
            throw new BusinessException("No DNS-01 TXT values to publish to the DCV worker.");
        }
        Map<String, Object> payload = new LinkedHashMap<>();
        payload.put("name", StringUtils.lowerCase(name.trim()));
        payload.put("values", unique);
        callAndParse("/v1/txt", payload, "publish TXT records " + name);
        log.info("DCV worker: published {} TXT record(s) for {}.", unique.size(), name);
    }

    /**
     * Delete every TXT record of the given delegation name via POST /v1/clear (post-issuance cleanup).
     */
    public void clearTxt(String name) {
        requireName(name);
        Map<String, Object> payload = new LinkedHashMap<>();
        payload.put("name", StringUtils.lowerCase(name.trim()));
        callAndParse("/v1/clear", payload, "clear TXT records " + name);
        log.info("DCV worker: cleared the TXT records for {}.", name);
    }

    private static void requireName(String name) {
        if (StringUtils.isBlank(name)) {
            throw new BusinessException("A DNS name is required to manage DCV worker TXT records.");
        }
    }

    // ---------------------------------------------------------------------
    // HTTP helpers
    // ---------------------------------------------------------------------

    /**
     * Call the DCV Worker and require HTTP 200 plus success=true; the failure message carries the errors array.
     * The Worker URL/key are read from the persisted ACME state on every call.
     */
    private Map<String, Object> callAndParse(String path, Map<String, Object> payload, String action) {
        Map<String, Object> state = acmeStateService.readState();
        String workerKey = AcmeStateService.dcvWorkerKey(state);
        if (StringUtils.isBlank(workerKey)) {
            throw new BusinessException("DCV worker key (dcvWorkerKey) is not configured.");
        }
        String url = StringUtils.stripEnd(AcmeStateService.dcvWorkerUrl(state), "/") + path;
        HttpResponse response;
        try {
            response = httpPost(url, workerKey, toJson(payload));
        } catch (IOException e) {
            throw new BusinessException("DCV worker request failed (" + action + "): " + e.getMessage(), e);
        }
        Map<String, Object> body = parseJsonObject(response.body);
        boolean success = response.status == HttpURLConnection.HTTP_OK && body != null
            && Boolean.TRUE.equals(body.get("success"));
        if (!success) {
            String detail = body != null ? errorSummary(body) : StringUtils.abbreviate(response.body, 300);
            throw new BusinessException("DCV worker failed to " + action + ": HTTP " + response.status
                + (StringUtils.isNotBlank(detail) ? ", " + detail : ""));
        }
        return body;
    }

    private static HttpResponse httpPost(String url, String workerKey, String jsonBody) throws IOException {
        HttpURLConnection connection = (HttpURLConnection)new URL(url).openConnection();
        try {
            connection.setRequestMethod("POST");
            connection.setConnectTimeout(HTTP_TIMEOUT_MILLIS);
            connection.setReadTimeout(HTTP_TIMEOUT_MILLIS);
            connection.setDoOutput(true);
            connection.setRequestProperty(KEY_HEADER, workerKey);
            connection.setRequestProperty("Content-Type", "application/json");
            connection.setRequestProperty("Accept", "application/json");
            try (OutputStream out = connection.getOutputStream()) {
                out.write(jsonBody.getBytes(StandardCharsets.UTF_8));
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

    // ---------------------------------------------------------------------
    // JSON helpers
    // ---------------------------------------------------------------------

    private static String toJson(Object value) {
        try {
            return JSON_MAPPER.writeValueAsString(value);
        } catch (JsonProcessingException e) {
            throw new BusinessException("Failed to serialize the DCV worker request.", e);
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

    /**
     * Render the Worker errors array as "code: message" pairs for exception messages.
     */
    private static String errorSummary(Map<String, Object> body) {
        List<String> parts = new ArrayList<>();
        Object errors = body.get("errors");
        if (errors instanceof List) {
            for (Object item : (List<?>)errors) {
                if (!(item instanceof Map)) {
                    continue;
                }
                Map<?, ?> error = (Map<?, ?>)item;
                String code = stringValue(error.get("code"));
                String message = stringValue(error.get("message"));
                parts.add((code != null ? code + ": " : "") + (message != null ? message : "unknown error"));
            }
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
