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

import java.time.ZoneId;
import java.net.URL;
import java.util.ArrayList;
import java.util.Date;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.regex.Pattern;

import javax.annotation.PreDestroy;
import javax.annotation.Resource;

import org.apache.commons.lang3.StringUtils;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.scheduling.annotation.Scheduled;
import org.springframework.stereotype.Service;

import com.alibaba.higress.sdk.model.CommonPageQuery;
import com.alibaba.higress.sdk.model.Domain;
import com.alibaba.higress.sdk.model.PaginatedResult;
import com.alibaba.higress.sdk.model.TlsCertificate;
import com.alibaba.higress.sdk.service.DomainService;
import com.alibaba.higress.sdk.service.TlsCertificateService;

import lombok.extern.slf4j.Slf4j;

/**
 * Native ACME issuance orchestration and periodic sync (no third-party certificate service involved):
 *
 * <ul>
 * <li>{@link #issueAsync()} runs {@link AcmeClientService#issue} on a background thread, deploys the result into
 * the serving target TLS Secret via {@link TlsCertificateService}, also creates/updates a list-visible
 * {@code acme-<primary-domain>} certificate Secret, ensures HTTPS domain listeners when autoListen is on, and
 * records status ok/error plus lastCert in {@link AcmeStateService}. Every run is also tracked as an issuance
 * job (state.jobs, listed by GET /v1/tls-certificates/acme/jobs): manual issue and auto-issue reuse the
 * pending job recorded by setup when present, while automatic renewals always add a new job. Shared by
 * POST /issue and the scheduler.</li>
 * <li>Every minute (20s initial delay): when autoIssue is on (the default) in worker mode and setup left a
 * pending job, reconcile the DCV Worker delegation subdomains (lookup/register), verify the challenge CNAME
 * through public resolvers and, once correct, start issuance reusing that pending job, so no manual
 * verify/issue click is needed.</li>
 * <li>Every 10 minutes: when enabled and the target Secret's certificate is missing or expires within
 * renewDays (30), trigger the same asynchronous issuance path.</li>
 * <li>Cleanup: delete only already-expired ACME-managed console certificates (Secrets whose name carries the
 * acme marker or equals the target Secret). Certificates merely close to expiry are always kept.</li>
 * </ul>
 */
@Slf4j
@Service
public class AcmeSyncService {

    private static final long SYNC_INTERVAL_MILLIS = 600000L;
    private static final long AUTO_ISSUE_INTERVAL_MILLIS = 60000L;
    private static final long AUTO_ISSUE_INITIAL_DELAY_MILLIS = 20000L;
    private static final long MILLIS_PER_DAY = 24L * 60 * 60 * 1000;
    private static final String ACME_NAME_MARKER = "acme";
    private static final String ACME_NAME_PREFIX = "acme-";

    @Value("${higress.acme.sync-enabled:true}")
    private boolean syncEnabled = true;

    @Value("${higress.acme.target-secret:cert-ny5jx0l661p07m6p}")
    private String targetSecret = "cert-ny5jx0l661p07m6p";

    private AcmeStateService acmeStateService;

    private AcmeClientService acmeClientService;

    private TlsCertificateService tlsCertificateService;

    private DomainService domainService;

    private DcvWorkerService dcvWorkerService;

    private final AtomicBoolean issuing = new AtomicBoolean(false);

    private final ExecutorService issueExecutor = Executors.newSingleThreadExecutor(runnable -> {
        Thread thread = new Thread(runnable, "acme-issue");
        thread.setDaemon(true);
        return thread;
    });

    @Resource
    public void setAcmeStateService(AcmeStateService acmeStateService) {
        this.acmeStateService = acmeStateService;
    }

    @Resource
    public void setAcmeClientService(AcmeClientService acmeClientService) {
        this.acmeClientService = acmeClientService;
    }

    @Resource
    public void setTlsCertificateService(TlsCertificateService tlsCertificateService) {
        this.tlsCertificateService = tlsCertificateService;
    }

    @Resource
    public void setDomainService(DomainService domainService) {
        this.domainService = domainService;
    }

    @Resource
    public void setDcvWorkerService(DcvWorkerService dcvWorkerService) {
        this.dcvWorkerService = dcvWorkerService;
    }

    public String getTargetSecret() {
        return targetSecret;
    }

    @PreDestroy
    public void shutdown() {
        issueExecutor.shutdownNow();
    }

    /**
     * Start an asynchronous issuance using the persisted configuration, reusing the pending job recorded by
     * setup for the same domains when present. Returns false when ACME is not set up or another issuance is
     * already running; the caller surfaces that through the status message.
     */
    public boolean issueAsync() {
        return issueAsync(true);
    }

    /**
     * As {@link #issueAsync()} but with explicit pending-job reuse: when reusePendingJob is true the pending
     * job created by setup for the current domains becomes issuing and is updated to ok/error by this run;
     * otherwise (automatic renewal) a new issuing job is always added. Each started run is recorded as an
     * issuance job (status issuing) in {@link AcmeStateService}.
     */
    public boolean issueAsync(boolean reusePendingJob) {
        Map<String, Object> saved = acmeStateService.readState();
        List<String> domains = AcmeStateService.domains(saved);
        if (domains.isEmpty()) {
            return false;
        }
        if (!issuing.compareAndSet(false, true)) {
            log.info("ACME issuance skipped: another issuance is already running.");
            return false;
        }
        String ca = AcmeStateService.ca(saved);
        boolean autoListen = AcmeStateService.isAutoListen(saved);
        String jobId = null;
        try {
            if (reusePendingJob) {
                jobId = acmeStateService.findPendingJobId(domains);
            }
            if (jobId != null) {
                acmeStateService.updateJob(jobId, AcmeStateService.STATUS_ISSUING, null, null);
            } else {
                jobId = acmeStateService.addJob(domains, ca, AcmeStateService.STATUS_ISSUING);
            }
            acmeStateService.setStatus(AcmeStateService.STATUS_ISSUING, null);
        } catch (Exception e) {
            issuing.set(false);
            updateJobQuietly(jobId, AcmeStateService.STATUS_ERROR, e.getMessage(), null);
            throw e;
        }
        final String trackedJobId = jobId;
        issueExecutor.submit(() -> {
            try {
                doIssue(domains, ca, autoListen, trackedJobId);
            } finally {
                issuing.set(false);
            }
        });
        return true;
    }

    public boolean isIssuing() {
        return issuing.get();
    }

    private void doIssue(List<String> domains, String ca, boolean autoListen, String jobId) {
        try {
            Map<String, Object> result = acmeClientService.issue(domains, ca);
            String servingSecret = resolveTargetSecret();
            deployCertificate(result, servingSecret);
            String certName = publishAcmeListCertificate(result, domains);
            if (autoListen) {
                List<String> listenerErrors = ensureDomainListeners(domains, servingSecret);
                if (!listenerErrors.isEmpty()) {
                    log.warn("ACME issuance succeeded but some domain listeners failed: {}",
                        String.join(" ", listenerErrors));
                }
            }
            Map<String, Object> lastCert = new LinkedHashMap<>();
            lastCert.put("notAfter", result.get("notAfter"));
            lastCert.put("domains", result.get("domains"));
            lastCert.put("issuer", result.get("issuer"));
            acmeStateService.setLastCert(lastCert);
            acmeStateService.setStatus(AcmeStateService.STATUS_OK, null);
            updateJobQuietly(jobId, AcmeStateService.STATUS_OK, null, certName);
            // Freeze the delegation DNS values used for this issuance on the job (fixed per certificate).
            Map<String, String> liveSubs = acmeStateService.getDcvSubdomains();
            Map<String, String> snapshot = new LinkedHashMap<>();
            for (String primary : AcmeStateService.distinctPrimaryDomains(domains)) {
                String value = liveSubs.get(primary);
                if (StringUtils.isNotBlank(value)) {
                    snapshot.put(primary, value);
                }
            }
            acmeStateService.setJobDcvSubdomains(jobId, snapshot);
            log.info("ACME issuance completed and deployed to secret {} (notAfter={}).", servingSecret,
                result.get("notAfter"));
        } catch (Exception e) {
            log.error("ACME issuance failed for domains {}.", domains, e);
            try {
                acmeStateService.setStatus(AcmeStateService.STATUS_ERROR, e.getMessage());
            } catch (Exception stateError) {
                log.warn("Failed to persist the ACME error status: {}", stateError.getMessage());
            }
            updateJobQuietly(jobId, AcmeStateService.STATUS_ERROR, e.getMessage(), null);
        }
    }

    /**
     * Best-effort issuance job update: a failure to persist the job never masks the issuance result.
     */
    private void updateJobQuietly(String jobId, String status, String error, String certName) {
        if (StringUtils.isBlank(jobId)) {
            return;
        }
        try {
            acmeStateService.updateJob(jobId, status, error, certName);
        } catch (Exception e) {
            log.warn("Failed to update ACME issuance job {}: {}", jobId, e.getMessage());
        }
    }

    /**
     * Resolve the serving target Secret: an explicitly configured state.targetSecret wins, otherwise the
     * configured default ({@code higress.acme.target-secret}).
     */
    private String resolveTargetSecret() {
        String configured = AcmeStateService.targetSecret(acmeStateService.readState());
        return StringUtils.isNotBlank(configured) ? configured : targetSecret;
    }

    /**
     * Deploy the issued certificate into the serving target TLS Secret (update, or add when the Secret is missing).
     */
    private void deployCertificate(Map<String, Object> result, String secretName) {
        upsertCertificate(secretName, result);
    }

    /**
     * Create/update the list-visible {@code acme-<primary-domain>} certificate Secret so the issued certificate
     * appears as its own entry in /v1/tls-certificates; renewals update the same entry. Best-effort: a failure
     * here never aborts an otherwise successful serving deployment. Returns the list-entry name (also recorded
     * as the job certName) even when publishing fails.
     */
    private String publishAcmeListCertificate(Map<String, Object> result, List<String> domains) {
        String name = acmeCertificateName(domains);
        try {
            upsertCertificate(name, result);
        } catch (Exception e) {
            log.warn("ACME: failed to publish the list-visible certificate secret {}.", name, e);
        }
        return name;
    }

    /**
     * The fixed list-entry name {@code acme-<primary-domain>} with dots replaced by dashes, e.g.
     * acme-sunglowsec-com. Renewals for the same primary domain reuse the name.
     */
    private static String acmeCertificateName(List<String> domains) {
        String primary = AcmeStateService.primaryDomain(domains.get(0));
        if (StringUtils.isBlank(primary)) {
            primary = domains.get(0);
        }
        String name = ACME_NAME_PREFIX + StringUtils.lowerCase(primary).replace('.', '-');
        return name.length() > 253 ? name.substring(0, 253) : name;
    }

    /**
     * Write crt/key into the named TLS Secret via add (missing) or update (present).
     */
    private void upsertCertificate(String secretName, Map<String, Object> result) {
        String crt = result.get("crt") instanceof String ? (String)result.get("crt") : null;
        String key = result.get("key") instanceof String ? (String)result.get("key") : null;
        if (StringUtils.isBlank(crt) || StringUtils.isBlank(key)) {
            throw new IllegalStateException("ACME issuance returned no certificate/key.");
        }
        TlsCertificate current = tlsCertificateService.query(secretName);
        TlsCertificate update = new TlsCertificate();
        update.setName(secretName);
        update.setCert(crt);
        update.setKey(key);
        if (current == null) {
            tlsCertificateService.add(update);
            log.info("ACME: created TLS secret {} with the issued certificate (notAfter={}).", secretName,
                result.get("notAfter"));
        } else {
            update.setVersion(current.getVersion());
            tlsCertificateService.update(update);
            log.info("ACME: updated TLS secret {} with the issued certificate (notAfter={}).", secretName,
                result.get("notAfter"));
        }
    }

    @Scheduled(fixedDelay = SYNC_INTERVAL_MILLIS)
    public void syncCertificate() {
        if (!syncEnabled) {
            return;
        }
        try {
            doSync();
        } catch (Exception e) {
            log.warn("ACME certificate sync failed.", e);
        }
    }

    private void doSync() {
        Map<String, Object> saved = acmeStateService.readState();
        if (saved == null) {
            log.debug("ACME sync skipped: ACME is not set up.");
            return;
        }
        List<String> domains = AcmeStateService.domains(saved);
        if (domains.isEmpty()) {
            log.debug("ACME sync skipped: no domains configured.");
            return;
        }
        if (AcmeStateService.isEnabled(saved)) {
            renewIfNeeded();
        } else {
            log.debug("ACME sync: auto-renewal is disabled; skipping issuance.");
        }
        cleanupExpiredCertificates();
    }

    /**
     * Trigger the asynchronous issuance path when the target Secret's certificate is missing or expires within
     * renewDays (30 days).
     */
    private void renewIfNeeded() {
        String servingSecret = resolveTargetSecret();
        TlsCertificate current = tlsCertificateService.query(servingSecret);
        Date currentNotAfter = current != null && current.getValidityEnd() != null
            ? Date.from(current.getValidityEnd().atZone(ZoneId.systemDefault()).toInstant()) : null;
        boolean missing = current == null || currentNotAfter == null;
        boolean expiringSoon = currentNotAfter != null && currentNotAfter.getTime() - System.currentTimeMillis()
            < AcmeStateService.DEFAULT_RENEW_DAYS * MILLIS_PER_DAY;
        if (!missing && !expiringSoon) {
            log.debug("ACME sync: secret {} certificate (notAfter={}) is up to date; nothing to do.", servingSecret,
                currentNotAfter);
            return;
        }
        if (issuing.get()) {
            log.debug("ACME sync: issuance already running; skipping this round.");
            return;
        }
        // Automatic renewals always track a fresh job; only the manual issue path reuses the setup pending job.
        boolean started = issueAsync(false);
        if (started) {
            log.info("ACME sync: secret {} certificate is missing or expires within {} days; started automatic "
                + "issuance.", servingSecret, AcmeStateService.DEFAULT_RENEW_DAYS);
        }
    }

    /**
     * Automatically verify and issue the setup pending job (worker mode, autoIssue on by default): reconcile
     * the DCV Worker delegation subdomains so D1 and the stored state agree, verify the challenge CNAME
     * through public resolvers and, once correct, start issuance reusing the pending job. Runs every minute
     * after a 20s initial delay; failures are logged and never propagate to the scheduler thread.
     */
    @Scheduled(fixedDelay = AUTO_ISSUE_INTERVAL_MILLIS, initialDelay = AUTO_ISSUE_INITIAL_DELAY_MILLIS)
    public void autoIssuePending() {
        try {
            Map<String, Object> state = acmeStateService.readState();
            if (state == null || !AcmeStateService.isWorker(state) || !AcmeStateService.autoIssue(state)
                || isIssuing()) {
                return;
            }
            List<String> domains = AcmeStateService.domains(state);
            if (domains.isEmpty()) {
                return;
            }
            String pendingJobId = acmeStateService.findPendingJobId(domains);
            if (pendingJobId == null) {
                return;
            }
            reconcileWorkerSubdomains(domains);
            Map<String, Object> verified = acmeStateService.verify();
            if (Boolean.TRUE.equals(verified.get("cnameVerified")) && issueAsync(true)) {
                log.info("ACME auto-issue: delegation DNS verified for pending job {}; started automatic "
                    + "issuance.", pendingJobId);
            }
        } catch (Exception e) {
            log.warn("ACME auto-issue check failed.", e);
        }
    }

    /**
     * Reconcile the stored DCV Worker delegation subdomains with the Worker registrations: look up every
     * distinct primary domain, re-register when the Worker has no live registration, and persist the value
     * so D1, the DNS records and the wizard stay consistent.
     */
    public void reconcileWorkerSubdomains(List<String> domains) {
        Map<String, String> subs = acmeStateService.getDcvSubdomains();
        String base = dcvBase();
        for (String primary : AcmeStateService.distinctPrimaryDomains(domains)) {
            // Prefer the CNAME the user actually configured at their DNS provider, so reconciliation never
            // drifts away from a live delegation; restore its D1 row instead of minting a new random label.
            String target = null;
            String observed = acmeStateService.observedCname(AcmeStateService.CHALLENGE_PREFIX + primary);
            if (StringUtils.isNotBlank(observed)
                && observed.matches(Pattern.quote(primary) + "\\.[0-9a-f]{8}\\." + Pattern.quote(base))) {
                target = observed;
            }
            if (target == null) {
                target = dcvWorkerService.lookup(primary);
            }
            if (StringUtils.isBlank(target)) {
                target = subs.get(primary);
            }
            if (StringUtils.isBlank(target)) {
                target = dcvWorkerService.register(primary);
            } else {
                dcvWorkerService.restore(primary, target);
            }
            if (StringUtils.isNotBlank(target) && !target.equals(subs.get(primary))) {
                acmeStateService.registerSubdomain(primary, target);
            }
        }
    }

    private String dcvBase() {
        try {
            return new URL(AcmeStateService.dcvWorkerUrl(acmeStateService.readState())).getHost();
        } catch (Exception e) {
            return "dcv.yangzifun.org";
        }
    }

    /**
     * Ensure every domain exists as a console Domain with HTTPS enabled and bound to the given Secret.
     * Wildcard and apex domains are both handled. Returns per-domain error messages (empty on full success);
     * failures never abort the remaining domains.
     */
    public List<String> ensureDomainListeners(List<String> domains, String secretName) {
        List<String> errors = new ArrayList<>();
        for (String domain : domains) {
            try {
                Domain existing = domainService.query(domain);
                if (existing == null) {
                    Domain created = new Domain();
                    created.setName(domain);
                    created.setCertIdentifier(secretName);
                    created.setEnableHttps(Domain.EnableHttps.ON);
                    domainService.add(created);
                    log.info("ACME: created domain {} with HTTPS bound to secret {}.", domain, secretName);
                    continue;
                }
                boolean changed = false;
                if (!StringUtils.equals(secretName, existing.getCertIdentifier())) {
                    existing.setCertIdentifier(secretName);
                    changed = true;
                }
                if (StringUtils.isBlank(existing.getEnableHttps())
                    || Domain.EnableHttps.OFF.equals(existing.getEnableHttps())) {
                    existing.setEnableHttps(Domain.EnableHttps.ON);
                    changed = true;
                }
                if (changed) {
                    domainService.put(existing);
                    log.info("ACME: updated domain {} to HTTPS with secret {}.", domain, secretName);
                }
            } catch (Exception e) {
                log.warn("ACME: failed to ensure HTTPS listener for domain {}.", domain, e);
                errors.add("domain " + domain + ": " + e.getMessage());
            }
        }
        return errors;
    }

    /**
     * Delete only already-expired ACME-managed console certificates: Secrets whose name contains the acme
     * marker or equals the target Secret. Anything still valid (even close to expiry) or with an unparseable
     * expiry is kept.
     */
    private void cleanupExpiredCertificates() {
        Date now = new Date();
        String servingSecret = resolveTargetSecret();
        try {
            PaginatedResult<TlsCertificate> certificates = tlsCertificateService.list(new CommonPageQuery());
            List<TlsCertificate> data = certificates != null ? certificates.getData() : null;
            if (data == null) {
                return;
            }
            for (TlsCertificate certificate : data) {
                String name = certificate.getName();
                boolean acmeManaged = StringUtils.containsIgnoreCase(name, ACME_NAME_MARKER)
                    || StringUtils.equals(name, servingSecret);
                if (!acmeManaged || certificate.getValidityEnd() == null) {
                    continue;
                }
                Date notAfter = Date.from(certificate.getValidityEnd().atZone(ZoneId.systemDefault()).toInstant());
                if (!notAfter.before(now)) {
                    continue;
                }
                try {
                    tlsCertificateService.delete(name);
                    log.info("ACME cleanup: deleted expired console certificate {} (notAfter={}).", name, notAfter);
                } catch (Exception e) {
                    log.warn("ACME cleanup: failed to delete expired console certificate {}.", name, e);
                }
            }
        } catch (Exception e) {
            log.warn("ACME cleanup: failed to list console certificates.", e);
        }
    }
}
