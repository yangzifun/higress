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

import java.io.ByteArrayInputStream;
import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.io.UnsupportedEncodingException;
import java.net.HttpURLConnection;
import java.net.URL;
import java.net.URLEncoder;
import java.nio.charset.StandardCharsets;
import java.security.cert.CertificateFactory;
import java.security.cert.X509Certificate;
import java.text.ParseException;
import java.text.SimpleDateFormat;
import java.time.Instant;
import java.time.LocalDateTime;
import java.time.OffsetDateTime;
import java.time.ZoneId;
import java.time.format.DateTimeFormatter;
import java.time.format.DateTimeParseException;
import java.util.ArrayList;
import java.util.Collection;
import java.util.Collections;
import java.util.Date;
import java.util.LinkedHashMap;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Map;
import java.util.Set;

import javax.naming.ldap.LdapName;

import org.apache.commons.lang3.StringUtils;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.stereotype.Service;

import com.fasterxml.jackson.databind.ObjectMapper;

import lombok.extern.slf4j.Slf4j;

/**
 * HTTP client for the certd ACME engine. Wraps login with token caching and 401 re-login, ACME account
 * initialization, pipeline save/detail/trigger, CNAME record management and the certificate monitor APIs.
 *
 * <p>
 * Every /api/pi, /api/cname and /api/monitor request carries the {@code projectId} header required by certd's
 * owner check; without it the server rejects the call with an "id must not be empty" or permission error.
 * </p>
 *
 * <p>
 * All failures (unreachable server, bad credentials, business error code) are reported as {@link CertdException}
 * so callers can degrade gracefully instead of returning HTTP 500.
 * </p>
 */
@Slf4j
@Service
public class CertdClientService {

    private static final int DEFAULT_TIMEOUT_MILLIS = 10000;
    private static final int ACCOUNT_INIT_TIMEOUT_MILLIS = 60000;
    private static final String PROJECT_ID_HEADER = "projectId";
    private static final String ACME_ACCOUNT_ACCESS_TYPE = "acmeAccount";
    private static final String[] CERT_FIELDS = {"crt", "cert", "certificate"};
    private static final String[] KEY_FIELDS = {"key", "privateKey"};
    private static final String[] MESSAGE_FIELDS = {"msg", "message", "ret"};
    /** Epoch values below this threshold are seconds, above are milliseconds. */
    private static final long EPOCH_SECONDS_THRESHOLD = 100000000000L;
    private static final ObjectMapper JSON_MAPPER = new ObjectMapper();
    private static final DateTimeFormatter NOT_AFTER_FORMATTER =
        DateTimeFormatter.ofPattern("yyyy-MM-dd'T'HH:mm:ss'Z'").withZone(ZoneId.of("UTC"));

    @Value("${higress.certd.url:http://172.17.0.1:7001}")
    private String baseUrl = "http://172.17.0.1:7001";

    @Value("${higress.certd.username:admin}")
    private String username = "admin";

    @Value("${higress.certd.password:${CERTD_PASSWORD:}}")
    private String password = "";

    @Value("${higress.certd.email:ops@sunglowsec.com}")
    private String email = "ops@sunglowsec.com";

    @Value("${higress.certd.target-secret:cert-ny5jx0l661p07m6p}")
    private String targetSecret = "cert-ny5jx0l661p07m6p";

    @Value("${higress.certd.project-id:1}")
    private String projectId = "1";

    private volatile String token;

    public String getBaseUrl() {
        return baseUrl;
    }

    public String getTargetSecret() {
        return targetSecret;
    }

    public boolean isPasswordConfigured() {
        return StringUtils.isNotBlank(password);
    }

    /**
     * Ensure a login token is cached. Doubles as the reachability probe for status endpoints.
     */
    public void ensureLoggedIn() {
        if (token == null) {
            login();
        }
    }

    public Object post(String path, Object payload) {
        return post(path, payload, DEFAULT_TIMEOUT_MILLIS);
    }

    /**
     * POST a JSON payload to certd and return the envelope's {@code data} field. Re-login once on HTTP 401 or a
     * business code 401.
     */
    public Object post(String path, Object payload, int timeoutMillis) {
        String currentToken = token != null ? token : login();
        for (int attempt = 0;; attempt++) {
            HttpResponse response;
            try {
                response = doHttpPost(path, payload, currentToken, timeoutMillis);
            } catch (IOException e) {
                throw new CertdException("Failed to call certd " + path + ": " + e.getMessage(), e);
            }
            boolean unauthorized = response.status == HttpURLConnection.HTTP_UNAUTHORIZED;
            Map<String, Object> body = null;
            if (!unauthorized && response.status == HttpURLConnection.HTTP_OK) {
                body = parseJsonObject(response.body);
                Integer code = body != null ? intValue(body.get("code")) : null;
                unauthorized = code != null && code == HttpURLConnection.HTTP_UNAUTHORIZED;
            }
            if (unauthorized) {
                if (attempt >= 1) {
                    throw new CertdException("certd " + path + " keeps rejecting the token after re-login.");
                }
                token = null;
                currentToken = login();
                continue;
            }
            if (response.status != HttpURLConnection.HTTP_OK) {
                throw new CertdException("certd " + path + " returned HTTP " + response.status
                    + (StringUtils.isNotBlank(response.body) ? ": " + StringUtils.abbreviate(response.body, 300) : ""));
            }
            if (body == null) {
                throw new CertdException("certd " + path + " returned a non-JSON response.");
            }
            Integer code = intValue(body.get("code"));
            if (code == null || code != 0) {
                throw new CertdException(
                    "certd " + path + " failed: code=" + code + ", msg=" + responseMessage(body));
            }
            return body.get("data");
        }
    }

    /**
     * Return the id of an existing acmeAccount access, initializing the Let's Encrypt ACME account first when
     * none exists. accountInit is slow, so it uses the extended 60s timeout.
     */
    public Object ensureAcmeAccount() {
        Object accessId = findAcmeAccountAccessId();
        if (accessId != null) {
            return accessId;
        }
        log.info("No ACME account access found in certd; initializing account with email {}.", email);
        post("/api/mine/accountInit", Collections.singletonMap("email", email), ACCOUNT_INIT_TIMEOUT_MILLIS);
        accessId = findAcmeAccountAccessId();
        if (accessId == null) {
            throw new CertdException("certd accountInit finished but no acmeAccount access is available yet.");
        }
        return accessId;
    }

    public Object findAcmeAccountAccessId() {
        for (Map<String, Object> access : listAccesses()) {
            if (ACME_ACCOUNT_ACCESS_TYPE.equals(stringValue(access.get("type")))) {
                return access.get("id");
            }
        }
        return null;
    }

    public List<Map<String, Object>> listAccesses() {
        return asMapList(post("/api/pi/access/list", Collections.emptyMap()));
    }

    /**
     * Create (id == null) or update a cert pipeline. Returns the save result, typically {id, version}.
     */
    public Map<String, Object> savePipeline(Object pipelineId, String title, String content) {
        Map<String, Object> payload = new LinkedHashMap<>();
        if (pipelineId != null) {
            payload.put("id", pipelineId);
        }
        payload.put("title", title);
        payload.put("content", content);
        payload.put("type", "cert");
        payload.put("keepHistoryCount", 100);
        return asMap(post("/api/pi/pipeline/save", payload));
    }

    /**
     * Load a pipeline via /api/pi/pipeline/detail?id=...; returns data.pipeline, or null when absent.
     */
    @SuppressWarnings("unchecked")
    public Map<String, Object> getPipelineDetail(Object pipelineId) {
        Object data = post("/api/pi/pipeline/detail?id=" + encodeQueryValue(pipelineId), Collections.emptyMap());
        Map<String, Object> dataMap = asMap(data);
        if (dataMap == null) {
            return null;
        }
        Object pipeline = dataMap.get("pipeline");
        return pipeline instanceof Map ? (Map<String, Object>)pipeline : dataMap;
    }

    /**
     * Trigger a pipeline run; returns the historyId.
     */
    public Object triggerPipeline(Object pipelineId) {
        Object data = post("/api/pi/pipeline/trigger?id=" + encodeQueryValue(pipelineId), Collections.emptyMap());
        Map<String, Object> dataMap = asMap(data);
        return dataMap != null ? dataMap.get("historyId") : data;
    }

    public Map<String, Object> getCnameRecord(String domain, boolean createOnNotFound) {
        Map<String, Object> payload = new LinkedHashMap<>();
        payload.put("domain", domain);
        payload.put("createOnNotFound", createOnNotFound);
        return asMap(post("/api/cname/record/getByDomain", payload));
    }

    public Map<String, Object> verifyCnameRecord(Object recordId) {
        return asMap(post("/api/cname/record/verify", Collections.singletonMap("id", recordId)));
    }

    public List<Map<String, Object>> listCerts() {
        return asMapList(post("/api/monitor/cert/list", Collections.emptyMap()));
    }

    public Map<String, Object> getCert(Object certId) {
        return asMap(post("/api/monitor/cert/getCert", Collections.singletonMap("id", certId)));
    }

    public void deleteCert(Object certId) {
        post("/api/monitor/cert/delete", Collections.singletonMap("id", certId));
    }

    /**
     * Find the newest certd certificate covering all the given domains and return it normalized as
     * {id, crt, key, notAfter, domains, issuer}. Returns null when no certificate matches.
     */
    public Map<String, Object> findLatestMatchingCert(List<String> domains) {
        List<String> wanted = normalizeDomains(domains);
        if (wanted.isEmpty()) {
            return null;
        }
        Map<String, Object> best = null;
        Date bestNotAfter = null;
        for (Map<String, Object> cert : listCerts()) {
            List<String> certDomains = normalizeDomains(cert.get("domains"));
            if (certDomains.isEmpty()) {
                certDomains = extractPemDomains(firstNonBlank(cert, CERT_FIELDS));
            }
            if (!covers(certDomains, wanted)) {
                continue;
            }
            Date notAfter = resolveNotAfter(cert);
            if (best == null || (notAfter != null && (bestNotAfter == null || notAfter.after(bestNotAfter)))) {
                best = cert;
                bestNotAfter = notAfter;
            }
        }
        if (best == null) {
            return null;
        }
        Object certId = best.get("id");
        Map<String, Object> detail = null;
        if (certId != null) {
            try {
                detail = getCert(certId);
            } catch (CertdException e) {
                log.warn("Failed to load certd certificate {}: {}", certId, e.getMessage());
            }
        }
        return normalizeCert(detail != null ? detail : best, certId);
    }

    /**
     * Whether the certificate domains cover every wanted domain (exact or wildcard match, case-insensitive).
     */
    public static boolean covers(List<String> certDomains, List<String> wanted) {
        if (certDomains.isEmpty() || wanted.isEmpty()) {
            return false;
        }
        for (String domain : wanted) {
            if (!matches(domain, certDomains)) {
                return false;
            }
        }
        return true;
    }

    /**
     * Whether any certificate domain matches any wanted domain (exact or wildcard match, case-insensitive).
     */
    public static boolean matchesAny(List<String> certDomains, List<String> wanted) {
        for (String domain : wanted) {
            if (matches(domain, certDomains)) {
                return true;
            }
        }
        return false;
    }

    private static boolean matches(String domain, List<String> certDomains) {
        for (String certDomain : certDomains) {
            if (certDomain.equals(domain)) {
                return true;
            }
            if (certDomain.startsWith("*.") && domain.endsWith(certDomain.substring(1))
                && domain.length() > certDomain.length() - 1) {
                return true;
            }
        }
        return false;
    }

    /**
     * Normalize a certd certificate into {id, crt, key, notAfter, domains, issuer}, tolerating the field name
     * variants crt/cert/certificate and key/privateKey and falling back to PEM parsing.
     */
    private Map<String, Object> normalizeCert(Map<String, Object> source, Object certId) {
        String crt = firstNonBlank(source, CERT_FIELDS);
        String key = firstNonBlank(source, KEY_FIELDS);
        List<String> domains = normalizeDomains(source.get("domains"));
        String issuer = stringValue(source.get("issuer"));
        Date notAfter = resolveNotAfter(source);
        X509Certificate parsed = parsePem(crt);
        if (parsed != null) {
            if (domains.isEmpty()) {
                domains = extractDomains(parsed);
            }
            if (StringUtils.isBlank(issuer)) {
                issuer = parsed.getIssuerX500Principal().getName();
            }
            if (notAfter == null) {
                notAfter = parsed.getNotAfter();
            }
        }
        Map<String, Object> result = new LinkedHashMap<>();
        result.put("id", certId != null ? certId : source.get("id"));
        result.put("crt", crt);
        result.put("key", key);
        result.put("notAfter", notAfter != null ? NOT_AFTER_FORMATTER.format(notAfter.toInstant()) : null);
        result.put("domains", domains);
        result.put("issuer", StringUtils.trimToNull(issuer));
        return result;
    }

    /**
     * Resolve a certificate's notAfter from the notAfter field, falling back to parsing the PEM content.
     */
    public static Date resolveNotAfter(Map<String, Object> cert) {
        Date notAfter = parseNotAfter(cert.get("notAfter"));
        if (notAfter == null) {
            X509Certificate parsed = parsePem(firstNonBlank(cert, CERT_FIELDS));
            if (parsed != null) {
                notAfter = parsed.getNotAfter();
            }
        }
        return notAfter;
    }

    /**
     * Tolerant notAfter parser: epoch seconds/millis, ISO-8601 instants/offsets/local date-times and common
     * date-time patterns. Returns null when the value cannot be interpreted.
     */
    public static Date parseNotAfter(Object value) {
        if (value == null) {
            return null;
        }
        if (value instanceof Date) {
            return (Date)value;
        }
        if (value instanceof Number) {
            return fromEpoch(((Number)value).longValue());
        }
        String text = StringUtils.trimToNull(String.valueOf(value));
        if (text == null) {
            return null;
        }
        if (text.matches("\\d+")) {
            return fromEpoch(Long.parseLong(text));
        }
        try {
            return Date.from(Instant.parse(text));
        } catch (DateTimeParseException ignored) {
            // Try the next format.
        }
        try {
            return Date.from(OffsetDateTime.parse(text).toInstant());
        } catch (DateTimeParseException ignored) {
            // Try the next format.
        }
        try {
            return Date.from(LocalDateTime.parse(text).atZone(ZoneId.systemDefault()).toInstant());
        } catch (DateTimeParseException ignored) {
            // Try the next format.
        }
        String[] patterns = {"yyyy-MM-dd HH:mm:ss", "yyyy/MM/dd HH:mm:ss", "yyyy-MM-dd", "yyyy/MM/dd"};
        for (String pattern : patterns) {
            SimpleDateFormat format = new SimpleDateFormat(pattern);
            format.setLenient(false);
            try {
                return format.parse(text);
            } catch (ParseException ignored) {
                // Try the next format.
            }
        }
        return null;
    }

    private static Date fromEpoch(long value) {
        if (value <= 0) {
            return null;
        }
        return new Date(value < EPOCH_SECONDS_THRESHOLD ? value * 1000 : value);
    }

    public static X509Certificate parsePem(String pem) {
        if (StringUtils.isBlank(pem)) {
            return null;
        }
        try {
            CertificateFactory factory = CertificateFactory.getInstance("X509");
            return (X509Certificate)factory
                .generateCertificate(new ByteArrayInputStream(pem.getBytes(StandardCharsets.UTF_8)));
        } catch (Exception e) {
            log.debug("Failed to parse certificate PEM: {}", e.getMessage());
            return null;
        }
    }

    public static List<String> extractPemDomains(String pem) {
        X509Certificate certificate = parsePem(pem);
        return certificate != null ? extractDomains(certificate) : Collections.<String>emptyList();
    }

    /**
     * Extract the CN and DNS SANs of a certificate, mirroring KubernetesModelConverter's domain extraction.
     */
    public static List<String> extractDomains(X509Certificate certificate) {
        Set<String> domains = new LinkedHashSet<>();
        try {
            LdapName subject = new LdapName(certificate.getSubjectX500Principal().getName());
            subject.getRdns().stream().filter(rdn -> "CN".equalsIgnoreCase(rdn.getType()) && rdn.getValue() != null)
                .map(rdn -> rdn.getValue().toString()).findFirst().ifPresent(domains::add);
        } catch (Exception e) {
            log.debug("Failed to parse certificate subject: {}", e.getMessage());
        }
        try {
            Collection<List<?>> sans = certificate.getSubjectAlternativeNames();
            if (sans != null) {
                for (List<?> san : sans) {
                    // GeneralName.dNSName == 2; avoid importing sun.security internals.
                    if (san != null && san.size() >= 2 && Integer.valueOf(2).equals(san.get(0))
                        && san.get(1) instanceof String) {
                        domains.add((String)san.get(1));
                    }
                }
            }
        } catch (Exception e) {
            log.debug("Failed to parse certificate subject alternative names: {}", e.getMessage());
        }
        return new ArrayList<>(domains);
    }

    /**
     * Normalize a domain list given as a collection, a JSON array string or a delimited string into a
     * deduplicated, lower-cased list.
     */
    public static List<String> normalizeDomains(Object value) {
        List<String> raw = new ArrayList<>();
        if (value instanceof Collection) {
            for (Object item : (Collection<?>)value) {
                if (item != null) {
                    raw.add(String.valueOf(item));
                }
            }
        } else if (value instanceof String) {
            String text = ((String)value).trim();
            if (text.startsWith("[")) {
                try {
                    List<?> parsed = JSON_MAPPER.readValue(text, List.class);
                    for (Object item : parsed) {
                        if (item != null) {
                            raw.add(String.valueOf(item));
                        }
                    }
                } catch (IOException e) {
                    log.debug("Failed to parse domains JSON: {}", e.getMessage());
                }
            } else {
                Collections.addAll(raw, text.split("[,;\\s]+"));
            }
        }
        Set<String> domains = new LinkedHashSet<>();
        for (String domain : raw) {
            String trimmed = StringUtils.trimToNull(domain);
            if (trimmed != null) {
                domains.add(trimmed.toLowerCase());
            }
        }
        return new ArrayList<>(domains);
    }

    public static Map<String, Object> parseJsonObject(String json) {
        if (StringUtils.isBlank(json)) {
            return null;
        }
        try {
            return asMap(JSON_MAPPER.readValue(json, Object.class));
        } catch (IOException e) {
            return null;
        }
    }

    private synchronized String login() {
        if (token != null) {
            return token;
        }
        if (!isPasswordConfigured()) {
            throw new CertdException("certd password is not configured (higress.certd.password / env CERTD_PASSWORD).");
        }
        Map<String, Object> payload = new LinkedHashMap<>();
        payload.put("username", username);
        payload.put("password", password);
        HttpResponse response;
        try {
            response = doHttpPost("/api/login", payload, null, DEFAULT_TIMEOUT_MILLIS);
        } catch (IOException e) {
            throw new CertdException("Failed to connect to certd at " + baseUrl + ": " + e.getMessage(), e);
        }
        if (response.status != HttpURLConnection.HTTP_OK) {
            throw new CertdException("certd login returned HTTP " + response.status
                + (StringUtils.isNotBlank(response.body) ? ": " + StringUtils.abbreviate(response.body, 300) : ""));
        }
        Map<String, Object> body = parseJsonObject(response.body);
        if (body == null) {
            throw new CertdException("certd login returned a non-JSON response.");
        }
        Integer code = intValue(body.get("code"));
        if (code == null || code != 0) {
            throw new CertdException("certd login failed: code=" + code + ", msg=" + responseMessage(body));
        }
        Object data = body.get("data");
        String newToken = null;
        if (data instanceof Map) {
            newToken = stringValue(((Map<?, ?>)data).get("token"));
        } else if (data instanceof String) {
            newToken = StringUtils.trimToNull((String)data);
        }
        if (newToken == null) {
            throw new CertdException("certd login succeeded but no token was returned.");
        }
        token = newToken;
        return token;
    }

    private HttpResponse doHttpPost(String path, Object payload, String authToken, int timeoutMillis)
        throws IOException {
        URL url = new URL(StringUtils.removeEnd(baseUrl.trim(), "/") + path);
        HttpURLConnection connection = (HttpURLConnection)url.openConnection();
        try {
            connection.setRequestMethod("POST");
            connection.setConnectTimeout(timeoutMillis);
            connection.setReadTimeout(timeoutMillis);
            connection.setDoOutput(true);
            connection.setRequestProperty("Content-Type", "application/json; charset=utf-8");
            connection.setRequestProperty("Accept", "application/json");
            if (StringUtils.isNotBlank(authToken)) {
                connection.setRequestProperty("Authorization", "Bearer " + authToken);
            }
            if (requiresProjectId(path)) {
                connection.setRequestProperty(PROJECT_ID_HEADER, projectId);
            }
            byte[] requestBody = JSON_MAPPER.writeValueAsBytes(payload != null ? payload : Collections.emptyMap());
            try (OutputStream out = connection.getOutputStream()) {
                out.write(requestBody);
            }
            int status = connection.getResponseCode();
            InputStream stream = status >= HttpURLConnection.HTTP_BAD_REQUEST ? connection.getErrorStream()
                : connection.getInputStream();
            return new HttpResponse(status, readStream(stream));
        } finally {
            connection.disconnect();
        }
    }

    private static boolean requiresProjectId(String path) {
        return path.startsWith("/api/pi/") || path.startsWith("/api/cname/") || path.startsWith("/api/monitor/");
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

    private static String encodeQueryValue(Object value) {
        try {
            return URLEncoder.encode(String.valueOf(value), StandardCharsets.UTF_8.name());
        } catch (UnsupportedEncodingException e) {
            // UTF-8 is always supported.
            return String.valueOf(value);
        }
    }

    @SuppressWarnings("unchecked")
    private static Map<String, Object> asMap(Object value) {
        return value instanceof Map ? (Map<String, Object>)value : null;
    }

    @SuppressWarnings("unchecked")
    private static List<Map<String, Object>> asMapList(Object value) {
        List<Map<String, Object>> result = new ArrayList<>();
        if (value instanceof Collection) {
            for (Object item : (Collection<?>)value) {
                if (item instanceof Map) {
                    result.add((Map<String, Object>)item);
                }
            }
        }
        return result;
    }

    private static String firstNonBlank(Map<String, Object> map, String[] fields) {
        for (String field : fields) {
            String value = stringValue(map.get(field));
            if (value != null) {
                return value;
            }
        }
        return null;
    }

    private static Integer intValue(Object value) {
        if (value instanceof Number) {
            return ((Number)value).intValue();
        }
        if (value instanceof String) {
            try {
                return Integer.parseInt(((String)value).trim());
            } catch (NumberFormatException e) {
                return null;
            }
        }
        return null;
    }

    private static String stringValue(Object value) {
        return value != null ? StringUtils.trimToNull(String.valueOf(value)) : null;
    }

    private static String responseMessage(Map<String, Object> body) {
        for (String field : MESSAGE_FIELDS) {
            String value = stringValue(body.get(field));
            if (value != null) {
                return value;
            }
        }
        return "unknown error";
    }

    /**
     * Raised when certd is unreachable, rejects credentials or returns a business error.
     */
    public static class CertdException extends RuntimeException {

        private static final long serialVersionUID = 1L;

        public CertdException(String message) {
            super(message);
        }

        public CertdException(String message, Throwable cause) {
            super(message, cause);
        }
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
