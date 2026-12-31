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
package com.alibaba.higress.console.controller;

import java.security.cert.X509Certificate;
import java.time.ZoneId;
import java.util.ArrayList;
import java.util.Collections;
import java.util.Date;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.regex.Pattern;

import javax.annotation.Resource;

import org.apache.commons.lang3.StringUtils;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.http.ResponseEntity;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.PutMapping;
import org.springframework.web.bind.annotation.RequestBody;
import org.springframework.web.bind.annotation.RequestMapping;
import org.springframework.web.bind.annotation.RestController;

import com.alibaba.higress.console.controller.dto.Response;
import com.alibaba.higress.console.service.AcmeClientService;
import com.alibaba.higress.console.service.AcmeStateService;
import com.alibaba.higress.console.service.AcmeSyncService;
import com.alibaba.higress.console.util.CertificateUtil;
import com.alibaba.higress.sdk.exception.ValidationException;
import com.alibaba.higress.sdk.model.TlsCertificate;
import com.alibaba.higress.sdk.service.TlsCertificateService;

import io.swagger.v3.oas.annotations.Operation;
import io.swagger.v3.oas.annotations.tags.Tag;
import lombok.extern.slf4j.Slf4j;

/**
 * ACME auto-issuance APIs backed by the built-in native ACME engine (RFC 8555, Let's Encrypt) and the built-in
 * DNS-01 server: setup persists the configuration and registers the ACME account, verify checks the user's DNS
 * delegation through public resolvers, issue runs asynchronously and deploys into the target TLS Secret with
 * optional automatic HTTPS domain listeners (see {@link AcmeSyncService}).
 *
 * <p>
 * Backend failures never surface as HTTP 500: responses carry {@code writable=false} plus a human-readable
 * {@code message} instead. Input problems still throw {@link ValidationException} (400).
 * </p>
 */
@Slf4j
@RestController("AcmeController")
@RequestMapping("/v1/tls-certificates/acme")
@Tag(name = "ACME Certificate APIs")
public class AcmeController {

    private static final Pattern DOMAIN_PATTERN =
        Pattern.compile("^(\\*\\.)?([a-z0-9]([a-z0-9-]*[a-z0-9])?\\.)+[a-z]{2,}$", Pattern.CASE_INSENSITIVE);
    private static final int DOMAIN_MAX_LENGTH = 253;
    private static final String NOT_SET_UP_MESSAGE =
        "ACME is not set up yet; POST /v1/tls-certificates/acme/setup first.";
    private static final String ISSUING_MESSAGE = "Issuance is already in progress.";

    @Value("${higress.acme.target-secret:cert-ny5jx0l661p07m6p}")
    private String targetSecret = "cert-ny5jx0l661p07m6p";

    private AcmeStateService acmeStateService;

    private AcmeClientService acmeClientService;

    private AcmeSyncService acmeSyncService;

    private TlsCertificateService tlsCertificateService;

    @Resource
    public void setAcmeStateService(AcmeStateService acmeStateService) {
        this.acmeStateService = acmeStateService;
    }

    @Resource
    public void setAcmeClientService(AcmeClientService acmeClientService) {
        this.acmeClientService = acmeClientService;
    }

    @Resource
    public void setAcmeSyncService(AcmeSyncService acmeSyncService) {
        this.acmeSyncService = acmeSyncService;
    }

    @Resource
    public void setTlsCertificateService(TlsCertificateService tlsCertificateService) {
        this.tlsCertificateService = tlsCertificateService;
    }

    @GetMapping
    @Operation(summary = "Get ACME status: configured/enabled/autoListen/domains/ca/delegationZone/publicIp/"
        + "dnsRecords/cnameVerified/nsVerified/status/lastError/lastCert/targetSecret, plus writable/message")
    public ResponseEntity<Response<Map<String, Object>>> status() {
        return ResponseEntity.ok(Response.success(buildState()));
    }

    @PostMapping("/setup")
    @Operation(summary = "Set up native ACME issuance: save domains/CA/delegationZone/publicIp, detect the public "
        + "IP when omitted, and ensure the Let's Encrypt account Secret. Returns the GET structure")
    public ResponseEntity<Response<Map<String, Object>>> setup(@RequestBody Map<String, Object> body) {
        if (body == null) {
            throw new ValidationException("Request body is required.");
        }
        List<String> domains = parseDomains(body.get("domains"));
        String ca = parseCa(body.get("ca"));
        String delegationZone = parseDelegationZone(body.get("delegationZone"));
        String publicIp = parsePublicIp(body.get("publicIp"));
        if (publicIp == null) {
            publicIp = acmeStateService.detectPublicIp();
        }
        try {
            acmeStateService.saveConfig(domains, ca, delegationZone, publicIp != null ? publicIp : "");
            acmeStateService.setAccountSecret(acmeClientService.getAccountSecretName());
            acmeClientService.ensureAccount(ca);
            return ResponseEntity.ok(Response.success(buildState()));
        } catch (Exception e) {
            log.warn("ACME setup failed.", e);
            Map<String, Object> state = buildState();
            state.put("writable", false);
            appendMessage(state, "Setup failed: " + e.getMessage());
            return ResponseEntity.ok(Response.success(state));
        }
    }

    @PostMapping("/verify")
    @Operation(summary = "Verify the user-configured DNS records through public resolvers (challenge CNAME and NS "
        + "delegation); returns the GET structure with cnameVerified/nsVerified")
    public ResponseEntity<Response<Map<String, Object>>> verify() {
        Map<String, Object> state = buildState();
        if (!Boolean.TRUE.equals(state.get("configured"))) {
            return ResponseEntity.ok(Response.success(withMessage(state, NOT_SET_UP_MESSAGE)));
        }
        try {
            Map<String, Object> verified = acmeStateService.verify();
            Map<String, Object> result = buildState();
            if (!Boolean.TRUE.equals(verified.get("cnameVerified"))
                || !Boolean.TRUE.equals(verified.get("nsVerified"))) {
                appendMessage(result, "Some DNS records are not visible via public resolvers yet; create the listed "
                    + "dnsRecords at your DNS provider and retry.");
            }
            return ResponseEntity.ok(Response.success(result));
        } catch (Exception e) {
            log.warn("ACME DNS verification failed.", e);
            state.put("writable", false);
            appendMessage(state, "Verification failed: " + e.getMessage());
            return ResponseEntity.ok(Response.success(state));
        }
    }

    @PostMapping("/issue")
    @Operation(summary = "Issue/renew the certificate asynchronously via the native ACME engine; on success deploy "
        + "it into the target TLS Secret and ensure HTTPS domain listeners when autoListen is on. Returns immediately")
    public ResponseEntity<Response<Map<String, Object>>> issue() {
        Map<String, Object> state = buildState();
        if (!Boolean.TRUE.equals(state.get("configured"))) {
            return ResponseEntity.ok(Response.success(withMessage(state, NOT_SET_UP_MESSAGE)));
        }
        if (AcmeStateService.STATUS_ISSUING.equals(state.get("status")) || acmeSyncService.isIssuing()) {
            return ResponseEntity.ok(Response.success(withMessage(state, ISSUING_MESSAGE)));
        }
        try {
            boolean started = acmeSyncService.issueAsync();
            Map<String, Object> result = buildState();
            if (!started) {
                appendMessage(result, ISSUING_MESSAGE);
            }
            return ResponseEntity.ok(Response.success(result));
        } catch (Exception e) {
            log.warn("Failed to start ACME issuance.", e);
            state.put("writable", false);
            appendMessage(state, "Failed to start issuance: " + e.getMessage());
            return ResponseEntity.ok(Response.success(state));
        }
    }

    @PutMapping("/auto")
    @Operation(summary = "Enable/disable automatic renewal (10-minute sync, renew within 30 days of expiry) and "
        + "optionally update autoListen (automatic HTTPS domain listeners). Returns the GET structure")
    public ResponseEntity<Response<Map<String, Object>>> setAuto(@RequestBody Map<String, Object> body) {
        if (body == null) {
            throw new ValidationException("Request body is required.");
        }
        Object enabledValue = body.get("enabled");
        if (!(enabledValue instanceof Boolean)) {
            throw new ValidationException("enabled must be a boolean.");
        }
        boolean enabled = (Boolean)enabledValue;
        Boolean autoListen = parseOptionalBoolean(body.get("autoListen"), "autoListen");
        try {
            acmeStateService.setAutoFlags(enabled, autoListen);
            return ResponseEntity.ok(Response.success(buildState()));
        } catch (Exception e) {
            log.warn("Failed to update ACME auto-renewal flags.", e);
            Map<String, Object> state = buildState();
            state.put("writable", false);
            appendMessage(state, "Failed to update auto-renewal: " + e.getMessage());
            return ResponseEntity.ok(Response.success(state));
        }
    }

    @GetMapping("/cert")
    @Operation(summary = "Get the certificate currently stored in the target TLS Secret, including crt/key")
    public ResponseEntity<Response<Map<String, Object>>> cert() {
        Map<String, Object> result = new LinkedHashMap<>();
        result.put("crt", null);
        result.put("key", null);
        result.put("notAfter", null);
        result.put("domains", Collections.emptyList());
        result.put("issuer", null);
        try {
            TlsCertificate certificate = tlsCertificateService.query(targetSecret);
            if (certificate == null) {
                result.put("writable", true);
                result.put("message",
                    "No certificate in secret " + targetSecret + " yet; trigger issuance first.");
                return ResponseEntity.ok(Response.success(result));
            }
            result.put("crt", certificate.getCert());
            result.put("key", certificate.getKey());
            result.put("domains",
                certificate.getDomains() != null ? certificate.getDomains() : Collections.emptyList());
            Date notAfter = certificate.getValidityEnd() != null
                ? Date.from(certificate.getValidityEnd().atZone(ZoneId.systemDefault()).toInstant()) : null;
            result.put("notAfter", CertificateUtil.formatNotAfter(notAfter));
            X509Certificate parsed = CertificateUtil.parsePem(certificate.getCert());
            if (parsed != null) {
                result.put("issuer", parsed.getIssuerX500Principal().getName());
            }
            result.put("writable", true);
            result.put("message", null);
            return ResponseEntity.ok(Response.success(result));
        } catch (Exception e) {
            log.warn("Failed to load the certificate from secret {}.", targetSecret, e);
            result.put("writable", false);
            result.put("message", "Failed to load certificate from secret " + targetSecret + ": " + e.getMessage());
            return ResponseEntity.ok(Response.success(result));
        }
    }

    /**
     * Assemble the full status structure. Read failures degrade to writable=false with a message instead of
     * propagating as HTTP 500.
     */
    private Map<String, Object> buildState() {
        Map<String, Object> state = new LinkedHashMap<>();
        try {
            Map<String, Object> saved = acmeStateService.readState();
            List<String> domains = AcmeStateService.domains(saved);
            boolean configured = !domains.isEmpty();
            String status = AcmeStateService.status(saved);
            if (acmeSyncService.isIssuing()) {
                status = AcmeStateService.STATUS_ISSUING;
            }
            state.put("configured", configured);
            state.put("enabled", AcmeStateService.isEnabled(saved));
            state.put("autoListen", AcmeStateService.isAutoListen(saved));
            state.put("domains", domains);
            state.put("ca", AcmeStateService.ca(saved));
            state.put("delegationZone", AcmeStateService.delegationZone(saved));
            state.put("publicIp", AcmeStateService.publicIp(saved));
            state.put("cnameVerified", AcmeStateService.boolValue(saved, "cnameVerified"));
            state.put("nsVerified", AcmeStateService.boolValue(saved, "nsVerified"));
            state.put("status", status);
            state.put("lastError", AcmeStateService.lastError(saved));
            state.put("lastCert", AcmeStateService.lastCert(saved));
            state.put("targetSecret", targetSecret);
            boolean writable = acmeStateService.isConfigAccessible();
            state.put("writable", writable);
            if (!writable) {
                appendMessage(state, "Console ConfigMap is not accessible; ACME state cannot be read or written.");
            }
            try {
                state.put("dnsRecords", acmeStateService.dnsRecords());
            } catch (Exception e) {
                state.put("dnsRecords", new ArrayList<>());
                appendMessage(state, "Failed to build the DNS record list: " + e.getMessage());
            }
            if (configured && StringUtils.isBlank(AcmeStateService.publicIp(saved))) {
                appendMessage(state, "Public IP is unknown; fill publicIp in setup so the ns1 glue record can be "
                    + "created.");
            }
            return state;
        } catch (Exception e) {
            log.warn("Failed to build the ACME status.", e);
            state.put("configured", false);
            state.put("enabled", false);
            state.put("autoListen", true);
            state.put("domains", Collections.emptyList());
            state.put("ca", AcmeStateService.DEFAULT_CA);
            state.put("delegationZone", AcmeStateService.DEFAULT_DELEGATION_ZONE);
            state.put("publicIp", "");
            state.put("dnsRecords", new ArrayList<>());
            state.put("cnameVerified", false);
            state.put("nsVerified", false);
            state.put("status", AcmeStateService.STATUS_IDLE);
            state.put("lastError", null);
            state.put("lastCert", null);
            state.put("targetSecret", targetSecret);
            state.put("writable", false);
            appendMessage(state, "Failed to read ACME state: " + e.getMessage());
            return state;
        }
    }

    private static List<String> parseDomains(Object value) {
        if (!(value instanceof List) || ((List<?>)value).isEmpty()) {
            throw new ValidationException("domains must be a non-empty array of domain names.");
        }
        List<String> domains = new ArrayList<>();
        for (Object item : (List<?>)value) {
            if (!(item instanceof String)) {
                throw new ValidationException("domains must be a non-empty array of domain names.");
            }
            String domain = StringUtils.trimToNull(((String)item).toLowerCase());
            if (domain == null || domain.length() > DOMAIN_MAX_LENGTH || !DOMAIN_PATTERN.matcher(domain).matches()) {
                throw new ValidationException("Invalid domain name: " + item);
            }
            if (!domains.contains(domain)) {
                domains.add(domain);
            }
        }
        return domains;
    }

    private static String parseCa(Object value) {
        if (value == null) {
            return AcmeStateService.DEFAULT_CA;
        }
        if (!(value instanceof String)) {
            throw new ValidationException("ca must be a string.");
        }
        String ca = StringUtils.trimToNull((String)value);
        if (ca == null) {
            return AcmeStateService.DEFAULT_CA;
        }
        if (!AcmeStateService.DEFAULT_CA.equals(ca) && !AcmeStateService.STAGING_CA.equals(ca)) {
            throw new ValidationException("ca must be one of [letsencrypt, letsencrypt_staging].");
        }
        return ca;
    }

    private static String parseDelegationZone(Object value) {
        if (value == null) {
            return AcmeStateService.DEFAULT_DELEGATION_ZONE;
        }
        if (!(value instanceof String)) {
            throw new ValidationException("delegationZone must be a string.");
        }
        String zone = StringUtils.trimToNull(((String)value).toLowerCase());
        if (zone == null) {
            return AcmeStateService.DEFAULT_DELEGATION_ZONE;
        }
        if (zone.startsWith("*.") || zone.length() > DOMAIN_MAX_LENGTH
            || !DOMAIN_PATTERN.matcher(zone).matches()) {
            throw new ValidationException("Invalid delegationZone: " + value);
        }
        return zone;
    }

    private static String parsePublicIp(Object value) {
        if (value == null) {
            return null;
        }
        if (!(value instanceof String)) {
            throw new ValidationException("publicIp must be a string.");
        }
        String ip = StringUtils.trimToNull((String)value);
        if (ip == null) {
            return null;
        }
        if (!AcmeStateService.isIpv4(ip)) {
            throw new ValidationException("publicIp must be a valid IPv4 address.");
        }
        return ip;
    }

    private static Boolean parseOptionalBoolean(Object value, String field) {
        if (value == null) {
            return null;
        }
        if (!(value instanceof Boolean)) {
            throw new ValidationException(field + " must be a boolean.");
        }
        return (Boolean)value;
    }

    private static Map<String, Object> withMessage(Map<String, Object> state, String message) {
        appendMessage(state, message);
        return state;
    }

    private static void appendMessage(Map<String, Object> state, String message) {
        Object existing = state.get("message");
        state.put("message",
            existing == null || StringUtils.isBlank(String.valueOf(existing)) ? message : existing + " " + message);
    }
}