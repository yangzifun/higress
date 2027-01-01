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

import java.net.MalformedURLException;
import java.net.URL;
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
import org.springframework.web.bind.annotation.DeleteMapping;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.PathVariable;
import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.PutMapping;
import org.springframework.web.bind.annotation.RequestBody;
import org.springframework.web.bind.annotation.RequestMapping;
import org.springframework.web.bind.annotation.RestController;

import com.alibaba.higress.console.controller.dto.Response;
import com.alibaba.higress.console.service.AcmeClientService;
import com.alibaba.higress.console.service.AcmeStateService;
import com.alibaba.higress.console.service.AcmeSyncService;
import com.alibaba.higress.console.service.DcvWorkerService;
import com.alibaba.higress.console.util.CertificateUtil;
import com.alibaba.higress.sdk.exception.ValidationException;
import com.alibaba.higress.sdk.model.TlsCertificate;
import com.alibaba.higress.sdk.service.TlsCertificateService;

import io.swagger.v3.oas.annotations.Operation;
import io.swagger.v3.oas.annotations.tags.Tag;
import lombok.extern.slf4j.Slf4j;

/**
 * ACME auto-issuance APIs backed by the built-in native ACME engine (RFC 8555, multiple CAs): setup persists
 * the configuration and registers the ACME account, verify checks the user's DNS records through public
 * resolvers, issue runs asynchronously and deploys into the target TLS Secret with optional automatic HTTPS
 * domain listeners (see {@link AcmeSyncService}). DNS-01 challenges are served by the built-in DNS server
 * Only DCV Worker delegated issuance (dnsProvider=worker) is supported: DNS-01 challenges are CNAME-delegated
 * to per-domain Worker names. The legacy self/cloudflare code paths are retained but unreachable. Every
 * issuance (manual or automatic renewal) is tracked as a job listed by GET /jobs; a successful setup also
 * records a pending job so the certificate list shows the issuance before POST /issue. With autoIssue on
 * (the default) the scheduler verifies the delegation DNS values of that pending job and issues it
 * automatically once they are correct; POST /auto-issue toggles the switch. Setup is a partial update:
 * omitted fields keep their values.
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

    private DcvWorkerService dcvWorkerService;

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
    public void setDcvWorkerService(DcvWorkerService dcvWorkerService) {
        this.dcvWorkerService = dcvWorkerService;
    }

    @Resource
    public void setTlsCertificateService(TlsCertificateService tlsCertificateService) {
        this.tlsCertificateService = tlsCertificateService;
    }

    @GetMapping
    @Operation(summary = "Get ACME status: configured/enabled/autoListen/autoIssue/domains/ca/keyType/caOptions/"
        + "caRequiresEab/eabConfigured/delegationZone/publicIp/dnsProvider/cfProxyDomain/cfTokenConfigured/"
        + "dnsRecords/dcvWorkerUrl/dcvWorkerConfigured/cnameVerified/nsVerified/status/lastError/lastCert/"
        + "lastJob/pendingJobId/targetSecret, plus writable/message")
    public ResponseEntity<Response<Map<String, Object>>> status() {
        return ResponseEntity.ok(Response.success(buildState()));
    }

    @PostMapping("/setup")
    @Operation(summary = "Set up native ACME issuance as a partial update: omitted/null fields (domains/CA/"
        + "keyType/delegationZone/publicIp/dnsProvider/cfProxyDomain/cfApiToken/dcvWorkerUrl/dcvWorkerKey/"
        + "autoIssue/eabKid/eabHmac) keep their current values; keyType only accepts RSA-2048 (default)/"
        + "RSA-4096/ECC-P256/ECC-P384, dnsProvider only accepts worker (the default), registers DCV Worker "
        + "subdomains and ensures the ACME account Secret for the chosen CA/key type; when the delegation DNS "
        + "records are generated, records a pending issuance job (GET /jobs). Returns the GET structure")
    public ResponseEntity<Response<Map<String, Object>>> setup(@RequestBody Map<String, Object> body) {
        if (body == null) {
            throw new ValidationException("Request body is required.");
        }
        List<String> domains = parseDomains(body.get("domains"));
        String ca = parseCa(body.get("ca"));
        String keyType = parseKeyType(body.get("keyType"));
        String delegationZone = parseDelegationZone(body.get("delegationZone"));
        String publicIp = parsePublicIp(body.get("publicIp"));
        String dnsProvider = parseDnsProvider(body.get("dnsProvider"));
        String cfProxyDomain = parseCfProxyDomain(body.get("cfProxyDomain"));
        String cfApiToken = parseCfApiToken(body.get("cfApiToken"));
        String cfZone = parseCfProxyDomain(body.get("cfZone"));
        String dcvWorkerUrl = parseDcvWorkerUrl(body.get("dcvWorkerUrl"));
        String dcvWorkerKey = parseDcvWorkerKey(body.get("dcvWorkerKey"));
        String eabKid = parseEabField(body.get("eabKid"), "eabKid");
        String eabHmac = parseEabField(body.get("eabHmac"), "eabHmac");
        Boolean autoIssue = parseOptionalBoolean(body.get("autoIssue"), "autoIssue");
        Map<String, Object> saved = acmeStateService.readState();
        String effectiveProvider = dnsProvider != null ? dnsProvider : AcmeStateService.dnsProvider(saved);
        boolean cloudflare = AcmeStateService.DNS_PROVIDER_CLOUDFLARE.equals(effectiveProvider);
        boolean worker = AcmeStateService.DNS_PROVIDER_WORKER.equals(effectiveProvider);
        // A shared Cloudflare zone gets a random challenge subdomain per system to avoid collisions.
        if (cloudflare && StringUtils.isNotBlank(cfZone)) {
            cfProxyDomain = AcmeStateService.randomSubdomain(cfZone);
        }
        if (cloudflare) {
            String effectiveDomain = cfProxyDomain != null ? cfProxyDomain : AcmeStateService.cfProxyDomain(saved);
            String effectiveToken = cfApiToken != null ? cfApiToken : AcmeStateService.cfApiToken(saved);
            if (StringUtils.isBlank(effectiveDomain)) {
                throw new ValidationException("cfProxyDomain is required when dnsProvider is cloudflare.");
            }
            if (StringUtils.isBlank(effectiveToken)) {
                throw new ValidationException("cfApiToken is required when dnsProvider is cloudflare.");
            }
        }
        if (worker) {
            String effectiveKey = dcvWorkerKey != null ? dcvWorkerKey : AcmeStateService.dcvWorkerKey(saved);
            if (StringUtils.isBlank(effectiveKey)) {
                throw new ValidationException("dcvWorkerKey is required when dnsProvider is worker.");
            }
        }
        // Detect the public IP only for the self mode when it is still unknown; omitted fields keep their
        // stored values (partial update).
        if (publicIp == null && !cloudflare && !worker
            && StringUtils.isBlank(AcmeStateService.publicIp(saved))) {
            publicIp = acmeStateService.detectPublicIp();
        }
        List<String> effectiveDomains = domains != null ? domains : AcmeStateService.domains(saved);
        String effectiveCa = ca != null ? ca : AcmeStateService.ca(saved);
        try {
            acmeStateService.saveConfig(domains, ca, delegationZone, publicIp, keyType);
            acmeStateService.saveDnsProvider(dnsProvider, cfProxyDomain, cfApiToken, cfZone);
            acmeStateService.saveWorker(dcvWorkerUrl, dcvWorkerKey);
            acmeStateService.saveEab(eabKid, eabHmac);
            if (autoIssue != null) {
                acmeStateService.setAutoIssue(autoIssue);
            }
            acmeStateService.setAccountSecret(acmeClientService.getAccountSecretName());
            if (worker) {
                registerWorkerSubdomains(effectiveDomains);
            }
            acmeClientService.ensureAccount(effectiveCa);
            recordPendingJob();
            return ResponseEntity.ok(Response.success(buildState()));
        } catch (Exception e) {
            log.warn("ACME setup failed.", e);
            Map<String, Object> state = buildState();
            state.put("writable", false);
            appendMessage(state, "Setup failed: " + e.getMessage());
            return ResponseEntity.ok(Response.success(state));
        }
    }

    /**
     * Worker mode setup: register a DCV delegation subdomain for every distinct primary domain that does not
     * have one yet, so the wizard can render the CNAME records immediately.
     */
    private void registerWorkerSubdomains(List<String> domains) {
        Map<String, String> subdomains = acmeStateService.getDcvSubdomains();
        for (String primary : AcmeStateService.distinctPrimaryDomains(domains)) {
            // Always align state with the live DCV registration; re-register only when DCV has none
            // (e.g. record deleted), so D1 / home / wizard agree on the server-generated value.
            String subdomain = dcvWorkerService.lookup(primary);
            if (StringUtils.isBlank(subdomain)) {
                subdomain = dcvWorkerService.register(primary);
            }
            if (StringUtils.isNotBlank(subdomain) && !subdomain.equals(subdomains.get(primary))) {
                acmeStateService.registerSubdomain(primary, subdomain);
                log.info("ACME setup: aligned DCV worker subdomain {} for {}.", subdomain, primary);
            }
        }
    }

    /**
     * After a successful setup the delegation DNS records exist, so record a pending issuance job (shown as
     * issuing by the wizard) that POST /issue reuses. Uses the merged final domains/CA/key type from the
     * persisted state because setup is a partial update. Skipped when no DNS records can be built.
     */
    private void recordPendingJob() {
        List<Map<String, Object>> records;
        try {
            records = acmeStateService.dnsRecords();
        } catch (Exception e) {
            log.warn("ACME setup: skipped the pending job because DNS records are unavailable: {}", e.getMessage());
            return;
        }
        if (records.isEmpty()) {
            return;
        }
        Map<String, Object> state = acmeStateService.readState();
        acmeStateService.upsertPendingJob(AcmeStateService.domains(state), AcmeStateService.ca(state),
            AcmeStateService.keyType(state));
    }

    @PostMapping("/verify")
    @Operation(summary = "Verify the user-configured DNS records through public resolvers (challenge CNAME, "
        + "plus NS delegation in self mode); returns the GET structure with cnameVerified/nsVerified")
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

    @PostMapping("/refresh-dns")
    @Operation(summary = "Re-read the DCV-generated delegation subdomains from the Worker (/v1/lookup) for every "
        + "primary domain and refresh the stored dnsRecords; the random label always originates from DCV. "
        + "Returns the GET structure")
    public ResponseEntity<Response<Map<String, Object>>> refreshDns() {
        Map<String, Object> state = buildState();
        if (!Boolean.TRUE.equals(state.get("configured"))) {
            return ResponseEntity.ok(Response.success(withMessage(state, NOT_SET_UP_MESSAGE)));
        }
        try {
            Map<String, Object> raw = acmeStateService.readState();
            int updated = 0;
            for (String primary : AcmeStateService.distinctPrimaryDomains(AcmeStateService.domains(raw))) {
                String subdomain = dcvWorkerService.lookup(primary);
                if (StringUtils.isBlank(subdomain)) {
                    // DCV lost the registration (record deleted): regenerate so the value always originates from DCV.
                    subdomain = dcvWorkerService.register(primary);
                }
                if (StringUtils.isNotBlank(subdomain)) {
                    acmeStateService.registerSubdomain(primary, subdomain);
                    updated++;
                }
            }
            Map<String, Object> result = buildState();
            appendMessage(result, "Refreshed " + updated + " delegation record(s) from the DCV worker.");
            return ResponseEntity.ok(Response.success(result));
        } catch (Exception e) {
            log.warn("ACME refresh-dns failed.", e);
            state.put("writable", false);
            appendMessage(state, "Failed to refresh DNS records from DCV: " + e.getMessage());
            return ResponseEntity.ok(Response.success(state));
        }
    }

    @PostMapping("/issue")
    @Operation(summary = "Issue/renew the certificate asynchronously via the native ACME engine; on success deploy "
        + "it into the target TLS Secret and ensure HTTPS domain listeners when autoListen is on. The task is "
        + "tracked as a job (GET /jobs). Returns immediately")
    public ResponseEntity<Response<Map<String, Object>>> issue() {
        Map<String, Object> state = buildState();
        if (!Boolean.TRUE.equals(state.get("configured"))) {
            return ResponseEntity.ok(Response.success(withMessage(state, NOT_SET_UP_MESSAGE)));
        }
        if (AcmeStateService.STATUS_ISSUING.equals(state.get("status")) || acmeSyncService.isIssuing()) {
            return ResponseEntity.ok(Response.success(withMessage(state, ISSUING_MESSAGE)));
        }
        // Gate: only issue after the delegation DNS record has been verified correct.
        Map<String, Object> verified = acmeStateService.verify();
        if (!Boolean.TRUE.equals(verified.get("cnameVerified"))) {
            return ResponseEntity.ok(Response.success(withMessage(buildState(),
                "DNS resolution not verified: add the delegation CNAME record at your DNS provider and pass "
                    + "verification before issuing.")));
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

    @GetMapping("/jobs")
    @Operation(summary = "List the ACME issuance jobs, newest first (at most 50): id/domains/ca/status"
        + "(pending/idle/issuing/ok/error)/createdAt/updatedAt/error/certName; timestamps are epoch millis")
    public ResponseEntity<Response<List<Map<String, Object>>>> jobs() {
        return ResponseEntity.ok(Response.success(acmeStateService.getJobs()));
    }

    @DeleteMapping("/jobs/{id}")
    @Operation(summary = "Delete an ACME issuance job by id; unknown ids succeed idempotently. "
        + "Returns removed/writable")
    public ResponseEntity<Response<Map<String, Object>>> deleteJob(@PathVariable("id") String id) {
        Map<String, Object> result = new LinkedHashMap<>();
        try {
            result.put("removed", acmeStateService.removeJob(id));
            result.put("writable", true);
            return ResponseEntity.ok(Response.success(result));
        } catch (Exception e) {
            log.warn("Failed to delete ACME issuance job {}.", id, e);
            result.put("removed", false);
            result.put("writable", false);
            result.put("message", "Failed to delete job: " + e.getMessage());
            return ResponseEntity.ok(Response.success(result));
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

    @PostMapping("/auto-issue")
    @Operation(summary = "Enable/disable automatic issuance of the setup pending job: when on (the default), "
        + "the scheduler reconciles the DCV Worker delegation values, verifies the challenge CNAME through "
        + "public resolvers and issues automatically once DNS is correct, without manual verify/issue. "
        + "Returns the GET structure")
    public ResponseEntity<Response<Map<String, Object>>> setAutoIssue(@RequestBody Map<String, Object> body) {
        if (body == null) {
            throw new ValidationException("Request body is required.");
        }
        Object autoIssueValue = body.get("autoIssue");
        if (!(autoIssueValue instanceof Boolean)) {
            throw new ValidationException("autoIssue must be a boolean.");
        }
        try {
            acmeStateService.setAutoIssue((Boolean)autoIssueValue);
            return ResponseEntity.ok(Response.success(buildState()));
        } catch (Exception e) {
            log.warn("Failed to update the ACME auto-issue flag.", e);
            Map<String, Object> state = buildState();
            state.put("writable", false);
            appendMessage(state, "Failed to update auto-issue: " + e.getMessage());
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
            boolean cloudflare = AcmeStateService.isCloudflare(saved);
            boolean worker = AcmeStateService.isWorker(saved);
            String status = AcmeStateService.status(saved);
            if (acmeSyncService.isIssuing()) {
                status = AcmeStateService.STATUS_ISSUING;
            }
            state.put("configured", configured);
            state.put("enabled", AcmeStateService.isEnabled(saved));
            state.put("autoListen", AcmeStateService.isAutoListen(saved));
            state.put("autoIssue", AcmeStateService.autoIssue(saved));
            state.put("domains", domains);
            String ca = AcmeStateService.ca(saved);
            state.put("ca", ca);
            state.put("keyType", AcmeStateService.keyType(saved));
            state.put("caOptions", AcmeClientService.caOptions());
            state.put("caRequiresEab", AcmeClientService.caRequiresEab(ca));
            state.put("eabConfigured", AcmeStateService.isEabConfigured(saved));
            state.put("delegationZone", AcmeStateService.delegationZone(saved));
            state.put("publicIp", AcmeStateService.publicIp(saved));
            state.put("dnsProvider", AcmeStateService.dnsProvider(saved));
            state.put("cfProxyDomain", AcmeStateService.cfProxyDomain(saved));
            state.put("cfZone", AcmeStateService.cfZone(saved));
            state.put("cfTokenConfigured", StringUtils.isNotBlank(AcmeStateService.cfApiToken(saved)));
            state.put("dcvWorkerUrl", AcmeStateService.dcvWorkerUrl(saved));
            state.put("dcvWorkerConfigured", StringUtils.isNotBlank(AcmeStateService.dcvWorkerKey(saved)));
            state.put("cnameVerified", AcmeStateService.boolValue(saved, "cnameVerified"));
            state.put("nsVerified", AcmeStateService.boolValue(saved, "nsVerified"));
            state.put("status", status);
            state.put("lastError", AcmeStateService.lastError(saved));
            state.put("lastCert", AcmeStateService.lastCert(saved));
            List<Map<String, Object>> jobs = AcmeStateService.jobs(saved);
            state.put("lastJob", jobs.isEmpty() ? null : jobs.get(0));
            String pendingJobId = null;
            for (Map<String, Object> job : jobs) {
                if (AcmeStateService.STATUS_PENDING.equals(job.get("status"))) {
                    pendingJobId = job.get("id") instanceof String ? (String)job.get("id") : null;
                    break;
                }
            }
            state.put("pendingJobId", pendingJobId);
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
            if (configured && !cloudflare && !worker && StringUtils.isBlank(AcmeStateService.publicIp(saved))) {
                appendMessage(state, "Public IP is unknown; fill publicIp in setup so the ns1 glue record can be "
                    + "created.");
            }
            return state;
        } catch (Exception e) {
            log.warn("Failed to build the ACME status.", e);
            state.put("configured", false);
            state.put("enabled", false);
            state.put("autoListen", true);
            state.put("autoIssue", true);
            state.put("domains", Collections.emptyList());
            state.put("ca", AcmeStateService.DEFAULT_CA);
            state.put("keyType", AcmeStateService.DEFAULT_KEY_TYPE);
            state.put("caOptions", AcmeClientService.caOptions());
            state.put("caRequiresEab", false);
            state.put("eabConfigured", false);
            state.put("delegationZone", AcmeStateService.DEFAULT_DELEGATION_ZONE);
            state.put("publicIp", "");
            state.put("dnsProvider", AcmeStateService.DNS_PROVIDER_WORKER);
            state.put("cfProxyDomain", "");
            state.put("cfTokenConfigured", false);
            state.put("dcvWorkerUrl", AcmeStateService.DEFAULT_DCV_WORKER_URL);
            state.put("dcvWorkerConfigured", false);
            state.put("dnsRecords", new ArrayList<>());
            state.put("cnameVerified", false);
            state.put("nsVerified", false);
            state.put("status", AcmeStateService.STATUS_IDLE);
            state.put("lastError", null);
            state.put("lastCert", null);
            state.put("lastJob", null);
            state.put("pendingJobId", null);
            state.put("targetSecret", targetSecret);
            state.put("writable", false);
            appendMessage(state, "Failed to read ACME state: " + e.getMessage());
            return state;
        }
    }

    /**
     * Optional domain list; null (absent) keeps the currently stored domains. An explicitly provided value must
     * be a non-empty array of valid domain names.
     */
    private static List<String> parseDomains(Object value) {
        if (value == null) {
            return null;
        }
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

    /**
     * Optional CA; null (absent or blank) keeps the currently stored value.
     */
    private static String parseCa(Object value) {
        if (value == null) {
            return null;
        }
        if (!(value instanceof String)) {
            throw new ValidationException("ca must be a string.");
        }
        String ca = StringUtils.trimToNull((String)value);
        if (ca == null) {
            return null;
        }
        if (!AcmeClientService.isKnownCa(ca)) {
            throw new ValidationException("ca must be one of [" + supportedCaKeys() + "].");
        }
        return ca;
    }

    /**
     * Optional account/certificate key type; null (absent or blank) keeps the currently stored value
     * (RSA-2048 by default). Only RSA-2048, RSA-4096, ECC-P256 and ECC-P384 are accepted (case-insensitive,
     * normalized to the canonical form).
     */
    private static String parseKeyType(Object value) {
        if (value == null) {
            return null;
        }
        if (!(value instanceof String)) {
            throw new ValidationException("keyType must be a string.");
        }
        String raw = StringUtils.trimToNull((String)value);
        if (raw == null) {
            return null;
        }
        String keyType = AcmeStateService.normalizeKeyType(raw);
        if (keyType == null) {
            throw new ValidationException("keyType must be one of [RSA-2048, RSA-4096, ECC-P256, ECC-P384].");
        }
        return keyType;
    }

    private static String supportedCaKeys() {
        StringBuilder keys = new StringBuilder();
        for (Map<String, Object> option : AcmeClientService.caOptions()) {
            if (keys.length() > 0) {
                keys.append(", ");
            }
            keys.append(option.get("value"));
        }
        return keys.toString();
    }

    /**
     * Optional delegation zone; null (absent or blank) keeps the currently stored value.
     */
    private static String parseDelegationZone(Object value) {
        if (value == null) {
            return null;
        }
        if (!(value instanceof String)) {
            throw new ValidationException("delegationZone must be a string.");
        }
        String zone = StringUtils.trimToNull(((String)value).toLowerCase());
        if (zone == null) {
            return null;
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

    /**
     * DNS provider mode; only the DCV Worker delegation mode (worker) is supported. Absent/blank values
     * default to worker; any other explicit value is rejected. The self/cloudflare branches are retained in
     * the services for compatibility but unreachable through the API.
     */
    private static String parseDnsProvider(Object value) {
        if (value == null) {
            return AcmeStateService.DNS_PROVIDER_WORKER;
        }
        if (!(value instanceof String)) {
            throw new ValidationException("dnsProvider must be a string.");
        }
        String provider = StringUtils.trimToNull(((String)value).toLowerCase());
        if (provider == null) {
            return AcmeStateService.DNS_PROVIDER_WORKER;
        }
        if (!AcmeStateService.DNS_PROVIDER_WORKER.equals(provider)) {
            throw new ValidationException("dnsProvider must be worker; only DCV worker-delegated issuance is "
                + "supported.");
        }
        return provider;
    }

    /**
     * Optional DCV Worker URL; null keeps the stored value, an explicit blank clears it (the status API then
     * falls back to {@link AcmeStateService#DEFAULT_DCV_WORKER_URL}). Must be an http/https URL.
     */
    private static String parseDcvWorkerUrl(Object value) {
        if (value == null) {
            return null;
        }
        if (!(value instanceof String)) {
            throw new ValidationException("dcvWorkerUrl must be a string.");
        }
        String url = StringUtils.trimToNull((String)value);
        if (url == null) {
            return "";
        }
        url = StringUtils.stripEnd(url, "/");
        try {
            String protocol = new URL(url).getProtocol();
            if (!"http".equalsIgnoreCase(protocol) && !"https".equalsIgnoreCase(protocol)) {
                throw new ValidationException("dcvWorkerUrl must use the http or https protocol.");
            }
        } catch (MalformedURLException e) {
            throw new ValidationException("Invalid dcvWorkerUrl: " + value);
        }
        return url;
    }

    /**
     * Optional DCV Worker shared key; null keeps the stored value, an explicit blank clears it. Never echoed
     * back by the status API (only dcvWorkerConfigured).
     */
    private static String parseDcvWorkerKey(Object value) {
        if (value == null) {
            return null;
        }
        if (!(value instanceof String)) {
            throw new ValidationException("dcvWorkerKey must be a string.");
        }
        return ((String)value).trim();
    }

    /**
     * Optional Cloudflare proxy domain; null keeps the stored value, an explicit blank clears it.
     */
    private static String parseCfProxyDomain(Object value) {
        if (value == null) {
            return null;
        }
        if (!(value instanceof String)) {
            throw new ValidationException("cfProxyDomain must be a string.");
        }
        String domain = StringUtils.trimToNull(((String)value).toLowerCase());
        if (domain == null) {
            return "";
        }
        if (domain.startsWith("*.") || domain.length() > DOMAIN_MAX_LENGTH
            || !DOMAIN_PATTERN.matcher(domain).matches()) {
            throw new ValidationException("Invalid cfProxyDomain: " + value);
        }
        return domain;
    }

    /**
     * Optional Cloudflare API token; null keeps the stored value, an explicit blank clears it. Never echoed
     * back by the status API (only cfTokenConfigured).
     */
    private static String parseCfApiToken(Object value) {
        if (value == null) {
            return null;
        }
        if (!(value instanceof String)) {
            throw new ValidationException("cfApiToken must be a string.");
        }
        return ((String)value).trim();
    }

    /**
     * Optional EAB credential (kid or HMAC key); null keeps the stored value, an explicit blank clears it. Never
     * echoed back by the status API (only eabConfigured).
     */
    private static String parseEabField(Object value, String field) {
        if (value == null) {
            return null;
        }
        if (!(value instanceof String)) {
            throw new ValidationException(field + " must be a string.");
        }
        return ((String)value).trim();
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
