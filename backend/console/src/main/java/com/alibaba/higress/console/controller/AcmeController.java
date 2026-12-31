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

import java.util.ArrayList;
import java.util.Collections;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.regex.Pattern;

import javax.annotation.Resource;

import org.apache.commons.lang3.StringUtils;
import org.springframework.http.ResponseEntity;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.PutMapping;
import org.springframework.web.bind.annotation.RequestBody;
import org.springframework.web.bind.annotation.RequestMapping;
import org.springframework.web.bind.annotation.RestController;

import com.alibaba.higress.console.controller.dto.Response;
import com.alibaba.higress.console.service.AcmeStateService;
import com.alibaba.higress.console.service.AcmeSyncService;
import com.alibaba.higress.console.service.CertdClientService;
import com.alibaba.higress.sdk.exception.ValidationException;

import io.swagger.v3.oas.annotations.Operation;
import io.swagger.v3.oas.annotations.tags.Tag;
import lombok.extern.slf4j.Slf4j;

/**
 * ACME auto-issuance APIs backed by a certd engine: one console-managed pipeline applying Let's Encrypt
 * certificates via CNAME-01 challenges, optional daily auto-renewal, automatic deployment of the newest
 * certificate into the target TLS Secret and automatic HTTPS domain listeners (see {@link AcmeSyncService}).
 *
 * <p>
 * certd outages or a missing password never surface as HTTP 500: responses carry {@code writable=false} plus a
 * human-readable {@code message} instead. Input problems still throw {@link ValidationException} (400).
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
    private static final String CHALLENGE_TYPE = "cname";
    private static final String CNAME_HOST_RECORD = "_acme-challenge";
    private static final String CNAME_STATUS_VERIFIED = "verified";
    private static final String PASSWORD_MISSING_MESSAGE =
        "certd password is not configured. Set higress.certd.password (env CERTD_PASSWORD recommended).";
    private static final String NOT_SET_UP_MESSAGE =
        "ACME is not set up yet; POST /v1/tls-certificates/acme/setup first.";

    private CertdClientService certdClientService;

    private AcmeStateService acmeStateService;

    private AcmeSyncService acmeSyncService;

    @Resource
    public void setCertdClientService(CertdClientService certdClientService) {
        this.certdClientService = certdClientService;
    }

    @Resource
    public void setAcmeStateService(AcmeStateService acmeStateService) {
        this.acmeStateService = acmeStateService;
    }

    @Resource
    public void setAcmeSyncService(AcmeSyncService acmeSyncService) {
        this.acmeSyncService = acmeSyncService;
    }

    @GetMapping
    @Operation(summary = "Get ACME auto-issuance status: configured/enabled/autoListen/domains/ca/cname/pipelineId/"
        + "lastCert/targetSecret, plus writable/message when certd is unreachable or unconfigured")
    public ResponseEntity<Response<Map<String, Object>>> status() {
        return ResponseEntity.ok(Response.success(buildState()));
    }

    @PostMapping("/setup")
    @Operation(summary = "Set up ACME issuance: ensure the certd ACME account, create/update the cert pipeline for "
        + "the given domains and CA (with domainsVerifyPlan), and ensure CNAME records. Returns the GET structure")
    public ResponseEntity<Response<Map<String, Object>>> setup(@RequestBody Map<String, Object> body) {
        if (body == null) {
            throw new ValidationException("Request body is required.");
        }
        List<String> domains = parseDomains(body.get("domains"));
        String ca = parseCa(body.get("ca"));
        Boolean autoListenParam = parseOptionalBoolean(body.get("autoListen"), "autoListen");
        if (!certdClientService.isPasswordConfigured()) {
            return ResponseEntity.ok(Response.success(buildState()));
        }
        try {
            Object acmeAccountAccessId = certdClientService.ensureAcmeAccount();
            Map<String, Object> saved = acmeStateService.readState();
            boolean autoListen = autoListenParam != null ? autoListenParam : AcmeStateService.isAutoListen(saved);
            Object pipelineId = saved != null ? saved.get("pipelineId") : null;
            Map<String, Object> pipeline = null;
            if (pipelineId != null) {
                try {
                    pipeline = certdClientService.getPipelineDetail(pipelineId);
                } catch (CertdClientService.CertdException e) {
                    log.warn("Failed to load certd pipeline {}; a new one will be created. {}", pipelineId,
                        e.getMessage());
                }
            }
            Map<String, Object> contentMap =
                pipeline != null ? acmeStateService.parseContent(stringValue(pipeline.get("content"))) : null;
            String content;
            if (contentMap != null) {
                Map<String, Object> input = acmeStateService.getCertApplyInput(contentMap);
                if (input != null) {
                    input.put("domains", domains);
                    input.put("challengeType", CHALLENGE_TYPE);
                    input.put("sslProvider", ca);
                    input.put("acmeAccountAccessId", acmeAccountAccessId);
                    input.put("domainsVerifyPlan", acmeStateService.buildDomainsVerifyPlan(domains));
                    content = acmeStateService.toJson(contentMap);
                } else {
                    content = acmeStateService.buildContent(domains, ca, acmeAccountAccessId,
                        acmeStateService.isAutoEnabled(contentMap));
                }
            } else {
                content = acmeStateService.buildContent(domains, ca, acmeAccountAccessId, true);
            }
            Map<String, Object> saveResult = certdClientService.savePipeline(pipeline != null ? pipelineId : null,
                AcmeStateService.PIPELINE_TITLE, content);
            Object newPipelineId = saveResult != null && saveResult.get("id") != null ? saveResult.get("id")
                : pipelineId;
            if (newPipelineId == null) {
                throw new CertdClientService.CertdException("certd pipeline save returned no id.");
            }
            List<String> cnameErrors = new ArrayList<>();
            for (String domain : domains) {
                try {
                    certdClientService.getCnameRecord(domain, true);
                } catch (CertdClientService.CertdException e) {
                    cnameErrors.add("CNAME record for " + domain + ": " + e.getMessage());
                }
            }
            acmeStateService.writeState(domains, ca, newPipelineId, acmeAccountAccessId, autoListen);
            Map<String, Object> state = buildState();
            if (!cnameErrors.isEmpty()) {
                appendMessage(state, String.join(" ", cnameErrors));
            }
            return ResponseEntity.ok(Response.success(state));
        } catch (Exception e) {
            log.warn("ACME setup failed.", e);
            Map<String, Object> state = buildState();
            state.put("writable", false);
            appendMessage(state, "Setup failed: " + e.getMessage());
            return ResponseEntity.ok(Response.success(state));
        }
    }

    @PostMapping("/verify")
    @Operation(summary = "Verify the CNAME challenge record of the primary ACME domain; returns the GET structure "
        + "plus verified/status")
    public ResponseEntity<Response<Map<String, Object>>> verify() {
        if (!certdClientService.isPasswordConfigured()) {
            return ResponseEntity.ok(Response.success(buildState()));
        }
        List<String> domains = savedDomains();
        if (domains.isEmpty()) {
            return ResponseEntity.ok(Response.success(withMessage(buildState(), NOT_SET_UP_MESSAGE)));
        }
        String domain = domains.get(0);
        boolean verified = false;
        String status = null;
        String error = null;
        boolean certdFailed = false;
        try {
            Map<String, Object> record = certdClientService.getCnameRecord(domain, false);
            if (record == null || record.get("id") == null) {
                error = "No CNAME record found for " + domain + "; run setup first.";
            } else {
                certdClientService.verifyCnameRecord(record.get("id"));
                Map<String, Object> updated = null;
                try {
                    updated = certdClientService.getCnameRecord(domain, false);
                } catch (CertdClientService.CertdException e) {
                    log.warn("Failed to re-read the CNAME record for {} after verification: {}", domain,
                        e.getMessage());
                }
                Map<String, Object> cname = toCnameState(updated != null ? updated : record);
                if (cname != null) {
                    verified = Boolean.TRUE.equals(cname.get("verified"));
                    status = (String)cname.get("status");
                }
            }
        } catch (CertdClientService.CertdException e) {
            log.warn("Failed to verify the CNAME record for {}.", domain, e);
            error = "Failed to verify CNAME record: " + e.getMessage();
            certdFailed = true;
        }
        Map<String, Object> state = buildState();
        state.put("verified", verified);
        state.put("status", status);
        if (error != null) {
            appendMessage(state, error);
            if (certdFailed) {
                state.put("writable", false);
            }
        }
        return ResponseEntity.ok(Response.success(state));
    }

    @PostMapping("/issue")
    @Operation(summary = "Trigger the ACME pipeline to issue/renew the certificate now; when autoListen is on, "
        + "also ensure HTTPS domain listeners bound to the target secret. Returns the GET structure plus historyId")
    public ResponseEntity<Response<Map<String, Object>>> issue() {
        if (!certdClientService.isPasswordConfigured()) {
            return ResponseEntity.ok(Response.success(buildState()));
        }
        Map<String, Object> saved = acmeStateService.readState();
        Object pipelineId = saved != null ? saved.get("pipelineId") : null;
        if (pipelineId == null) {
            return ResponseEntity.ok(Response.success(withMessage(buildState(), NOT_SET_UP_MESSAGE)));
        }
        try {
            Object historyId = certdClientService.triggerPipeline(pipelineId);
            List<String> listenerErrors = new ArrayList<>();
            List<String> domains = CertdClientService.normalizeDomains(saved.get("domains"));
            if (!domains.isEmpty() && AcmeStateService.isAutoListen(saved)) {
                listenerErrors = acmeSyncService.ensureDomainListeners(domains);
            }
            Map<String, Object> state = buildState();
            state.put("historyId", historyId);
            if (!listenerErrors.isEmpty()) {
                appendMessage(state,
                    "Issuance triggered, but some domain listeners failed: " + String.join(" ", listenerErrors));
            }
            return ResponseEntity.ok(Response.success(state));
        } catch (CertdClientService.CertdException e) {
            log.warn("Failed to trigger ACME pipeline {}.", pipelineId, e);
            Map<String, Object> state = buildState();
            state.put("writable", false);
            appendMessage(state, "Failed to trigger issuance: " + e.getMessage());
            return ResponseEntity.ok(Response.success(state));
        }
    }

    @PutMapping("/auto")
    @Operation(summary = "Enable/disable daily auto-renewal (cron 0 0 3 * * *) via the pipeline triggers, and "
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
        if (!certdClientService.isPasswordConfigured()) {
            return ResponseEntity.ok(Response.success(buildState()));
        }
        Map<String, Object> saved = acmeStateService.readState();
        Object pipelineId = saved != null ? saved.get("pipelineId") : null;
        if (pipelineId == null) {
            return ResponseEntity.ok(Response.success(withMessage(buildState(), NOT_SET_UP_MESSAGE)));
        }
        try {
            Map<String, Object> pipeline = certdClientService.getPipelineDetail(pipelineId);
            if (pipeline == null) {
                String message = "ACME pipeline no longer exists in certd; run setup again.";
                return ResponseEntity.ok(Response.success(withMessage(buildState(), message)));
            }
            Map<String, Object> content = acmeStateService.parseContent(stringValue(pipeline.get("content")));
            if (content == null) {
                List<String> domains = CertdClientService.normalizeDomains(saved.get("domains"));
                Object accessId = saved.get("acmeAccountAccessId") != null ? saved.get("acmeAccountAccessId")
                    : certdClientService.ensureAcmeAccount();
                content = acmeStateService.buildContentMap(domains, savedCa(saved), accessId, enabled);
            }
            acmeStateService.setAutoEnabled(content, enabled);
            certdClientService.savePipeline(pipelineId, AcmeStateService.PIPELINE_TITLE,
                acmeStateService.toJson(content));
            if (autoListen != null) {
                acmeStateService.writeState(CertdClientService.normalizeDomains(saved.get("domains")), savedCa(saved),
                    pipelineId, saved.get("acmeAccountAccessId"), autoListen);
            }
            return ResponseEntity.ok(Response.success(buildState()));
        } catch (CertdClientService.CertdException e) {
            log.warn("Failed to update ACME auto-renewal for pipeline {}.", pipelineId, e);
            Map<String, Object> state = buildState();
            state.put("writable", false);
            appendMessage(state, "Failed to update auto-renewal: " + e.getMessage());
            return ResponseEntity.ok(Response.success(state));
        }
    }

    @GetMapping("/cert")
    @Operation(summary = "Get the newest certd certificate matching the configured domains, including crt/key")
    public ResponseEntity<Response<Map<String, Object>>> cert() {
        Map<String, Object> result = new LinkedHashMap<>();
        result.put("crt", null);
        result.put("key", null);
        result.put("notAfter", null);
        result.put("domains", Collections.emptyList());
        if (!certdClientService.isPasswordConfigured()) {
            result.put("writable", false);
            result.put("message", PASSWORD_MISSING_MESSAGE);
            return ResponseEntity.ok(Response.success(result));
        }
        List<String> domains = savedDomains();
        result.put("domains", domains);
        if (domains.isEmpty()) {
            result.put("writable", false);
            result.put("message", NOT_SET_UP_MESSAGE);
            return ResponseEntity.ok(Response.success(result));
        }
        try {
            Map<String, Object> certificate = certdClientService.findLatestMatchingCert(domains);
            if (certificate == null) {
                result.put("writable", true);
                result.put("message", "No matching certificate found in certd yet; trigger issuance first.");
                return ResponseEntity.ok(Response.success(result));
            }
            result.put("crt", certificate.get("crt"));
            result.put("key", certificate.get("key"));
            result.put("notAfter", certificate.get("notAfter"));
            result.put("domains", certificate.get("domains"));
            result.put("issuer", certificate.get("issuer"));
            result.put("writable", true);
            result.put("message", null);
            return ResponseEntity.ok(Response.success(result));
        } catch (CertdClientService.CertdException e) {
            log.warn("Failed to load the latest ACME certificate from certd.", e);
            result.put("writable", false);
            result.put("message", "Failed to load certificate from certd: " + e.getMessage());
            return ResponseEntity.ok(Response.success(result));
        }
    }

    /**
     * Assemble the full status structure. certd is probed via login; unreachable/unconfigured certd degrades to
     * writable=false with a message, and partial read failures are appended to the message.
     */
    private Map<String, Object> buildState() {
        Map<String, Object> saved = acmeStateService.readState();
        List<String> domains =
            saved != null ? CertdClientService.normalizeDomains(saved.get("domains")) : new ArrayList<String>();
        Object pipelineId = saved != null ? saved.get("pipelineId") : null;
        boolean configured = pipelineId != null && !domains.isEmpty();

        Map<String, Object> state = new LinkedHashMap<>();
        state.put("configured", configured);
        state.put("enabled", false);
        state.put("autoListen", AcmeStateService.isAutoListen(saved));
        state.put("domains", domains);
        state.put("ca", savedCa(saved));
        state.put("cname", null);
        state.put("pipelineId", pipelineId);
        state.put("lastCert", null);
        state.put("targetSecret", certdClientService.getTargetSecret());
        List<String> messages = new ArrayList<>();
        boolean writable = true;

        if (!certdClientService.isPasswordConfigured()) {
            writable = false;
            messages.add(PASSWORD_MISSING_MESSAGE);
        } else {
            try {
                certdClientService.ensureLoggedIn();
            } catch (CertdClientService.CertdException e) {
                writable = false;
                messages.add("Failed to connect to certd at " + certdClientService.getBaseUrl() + ": "
                    + e.getMessage());
            }
        }
        if (writable && configured) {
            try {
                Map<String, Object> pipeline = certdClientService.getPipelineDetail(pipelineId);
                if (pipeline == null) {
                    state.put("configured", false);
                    state.put("pipelineId", null);
                    messages.add("ACME pipeline no longer exists in certd; run setup again.");
                } else {
                    Map<String, Object> content = acmeStateService.parseContent(stringValue(pipeline.get("content")));
                    if (content != null) {
                        List<String> contentDomains = acmeStateService.getContentDomains(content);
                        if (!contentDomains.isEmpty()) {
                            domains = contentDomains;
                            state.put("domains", domains);
                        }
                        String contentCa = acmeStateService.getContentCa(content);
                        if (contentCa != null) {
                            state.put("ca", contentCa);
                        }
                        state.put("enabled", acmeStateService.isAutoEnabled(content));
                    }
                }
            } catch (CertdClientService.CertdException e) {
                messages.add("Failed to read the ACME pipeline from certd: " + e.getMessage());
            }
            if (!domains.isEmpty()) {
                try {
                    state.put("cname", toCnameState(certdClientService.getCnameRecord(domains.get(0), false)));
                } catch (CertdClientService.CertdException e) {
                    messages.add("Failed to read the CNAME record from certd: " + e.getMessage());
                }
                try {
                    Map<String, Object> certificate = certdClientService.findLatestMatchingCert(domains);
                    if (certificate != null) {
                        Map<String, Object> lastCert = new LinkedHashMap<>();
                        lastCert.put("notAfter", certificate.get("notAfter"));
                        lastCert.put("domains", certificate.get("domains"));
                        lastCert.put("issuer", certificate.get("issuer"));
                        state.put("lastCert", lastCert);
                    }
                } catch (CertdClientService.CertdException e) {
                    messages.add("Failed to read certificates from certd: " + e.getMessage());
                }
            }
        }
        state.put("writable", writable);
        state.put("message", messages.isEmpty() ? null : String.join(" ", messages));
        return state;
    }

    private List<String> savedDomains() {
        Map<String, Object> saved = acmeStateService.readState();
        return saved != null ? CertdClientService.normalizeDomains(saved.get("domains"))
            : Collections.<String>emptyList();
    }

    private static String savedCa(Map<String, Object> saved) {
        if (saved != null && saved.get("ca") instanceof String
            && StringUtils.isNotBlank((String)saved.get("ca"))) {
            return (String)saved.get("ca");
        }
        return AcmeStateService.DEFAULT_CA;
    }

    private static Map<String, Object> toCnameState(Map<String, Object> record) {
        if (record == null) {
            return null;
        }
        Map<String, Object> cname = new LinkedHashMap<>();
        String hostRecord = stringValue(record.get("hostRecord"));
        cname.put("hostRecord", hostRecord != null ? hostRecord : CNAME_HOST_RECORD);
        cname.put("recordValue", stringValue(record.get("recordValue")));
        String status = stringValue(record.get("status"));
        cname.put("status", status);
        cname.put("verified", CNAME_STATUS_VERIFIED.equals(status));
        return cname;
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

    private static String stringValue(Object value) {
        return value != null ? StringUtils.trimToNull(String.valueOf(value)) : null;
    }
}
