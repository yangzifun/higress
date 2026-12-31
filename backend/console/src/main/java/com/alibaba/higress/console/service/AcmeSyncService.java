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
import java.util.ArrayList;
import java.util.Date;
import java.util.List;
import java.util.Map;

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
 * Periodic ACME deployment sync:
 *
 * <ul>
 * <li>When auto-renewal is enabled and certd holds a certificate newer than the one in the target TLS Secret,
 * deploy it via {@link TlsCertificateService} (update, or add when the Secret is still missing).</li>
 * <li>When autoListen is enabled, ensure every pipeline domain (wildcard and apex alike) exists as a console
 * Domain with HTTPS enabled and bound to the target Secret, using {@link DomainService} only.</li>
 * <li>Fallback issuance: when the Secret's certificate expires within renewDays and certd has nothing newer,
 * trigger the pipeline outside certd's own cron.</li>
 * <li>Cleanup: delete only already-expired ACME-managed certificates (console Secrets whose name carries the
 * acme marker or equals the target Secret, and certd certificates matching the ACME domains). Certificates
 * that are merely close to expiry are always kept.</li>
 * </ul>
 */
@Slf4j
@Service
public class AcmeSyncService {

    private static final long SYNC_INTERVAL_MILLIS = 600000L;
    private static final long MILLIS_PER_DAY = 24L * 60 * 60 * 1000;
    private static final String ACME_NAME_MARKER = "acme";

    @Value("${higress.certd.sync-enabled:true}")
    private boolean syncEnabled = true;

    private CertdClientService certdClientService;

    private AcmeStateService acmeStateService;

    private TlsCertificateService tlsCertificateService;

    private DomainService domainService;

    @Resource
    public void setCertdClientService(CertdClientService certdClientService) {
        this.certdClientService = certdClientService;
    }

    @Resource
    public void setAcmeStateService(AcmeStateService acmeStateService) {
        this.acmeStateService = acmeStateService;
    }

    @Resource
    public void setTlsCertificateService(TlsCertificateService tlsCertificateService) {
        this.tlsCertificateService = tlsCertificateService;
    }

    @Resource
    public void setDomainService(DomainService domainService) {
        this.domainService = domainService;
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
        if (!certdClientService.isPasswordConfigured()) {
            log.debug("ACME sync skipped: certd password is not configured.");
            return;
        }
        Map<String, Object> saved = acmeStateService.readState();
        if (saved == null) {
            log.debug("ACME sync skipped: ACME is not set up.");
            return;
        }
        Object pipelineId = saved.get("pipelineId");
        List<String> domains = CertdClientService.normalizeDomains(saved.get("domains"));
        if (pipelineId == null || domains.isEmpty()) {
            log.debug("ACME sync skipped: incomplete ACME state.");
            return;
        }

        Map<String, Object> pipeline = certdClientService.getPipelineDetail(pipelineId);
        if (pipeline == null) {
            log.warn("ACME sync: certd pipeline {} no longer exists; run setup again.", pipelineId);
        }
        Map<String, Object> content = pipeline != null
            ? acmeStateService.parseContent(stringValue(pipeline.get("content"))) : null;
        boolean autoEnabled = acmeStateService.isAutoEnabled(content);
        if (autoEnabled) {
            List<String> contentDomains = acmeStateService.getContentDomains(content);
            if (!contentDomains.isEmpty()) {
                domains = contentDomains;
            }
            syncLatestCertificate(pipelineId, domains, acmeStateService.getContentRenewDays(content),
                AcmeStateService.isAutoListen(saved));
        } else {
            log.debug("ACME sync: auto-renewal is disabled for pipeline {}; skipping deployment.", pipelineId);
        }
        cleanupExpiredCertificates(domains);
    }

    /**
     * Deploy the newest certd certificate when it is newer than the target Secret's current one; otherwise
     * trigger the pipeline as a fallback when the current certificate is missing or expires within renewDays.
     */
    private void syncLatestCertificate(Object pipelineId, List<String> domains, int renewDays, boolean autoListen) {
        Map<String, Object> cert = certdClientService.findLatestMatchingCert(domains);
        String targetSecret = certdClientService.getTargetSecret();
        TlsCertificate current = tlsCertificateService.query(targetSecret);
        Date currentNotAfter = current != null && current.getValidityEnd() != null
            ? Date.from(current.getValidityEnd().atZone(ZoneId.systemDefault()).toInstant()) : null;

        String crt = cert != null ? stringValue(cert.get("crt")) : null;
        String key = cert != null ? stringValue(cert.get("key")) : null;
        Date certNotAfter = cert != null ? CertdClientService.parseNotAfter(cert.get("notAfter")) : null;
        boolean deployed = false;
        if (cert != null && StringUtils.isNotBlank(crt) && StringUtils.isNotBlank(key) && certNotAfter != null
            && (currentNotAfter == null || certNotAfter.after(currentNotAfter))) {
            TlsCertificate update = new TlsCertificate();
            update.setName(targetSecret);
            update.setCert(crt);
            update.setKey(key);
            if (current == null) {
                tlsCertificateService.add(update);
                log.info("ACME sync: created TLS secret {} with certd certificate {} (notAfter={}).", targetSecret,
                    cert.get("id"), certNotAfter);
            } else {
                update.setVersion(current.getVersion());
                tlsCertificateService.update(update);
                log.info("ACME sync: updated TLS secret {} with certd certificate {} (notAfter={}).", targetSecret,
                    cert.get("id"), certNotAfter);
            }
            deployed = true;
            if (autoListen) {
                ensureDomainListeners(domains);
            }
        }
        if (!deployed) {
            boolean missing = current == null || currentNotAfter == null;
            boolean expiringSoon = currentNotAfter != null
                && currentNotAfter.getTime() - System.currentTimeMillis() < renewDays * MILLIS_PER_DAY;
            if (missing || expiringSoon) {
                Object historyId = certdClientService.triggerPipeline(pipelineId);
                log.info("ACME sync: secret {} certificate is missing or expires within {} days; triggered pipeline "
                    + "{} as fallback (historyId={}).", targetSecret, renewDays, pipelineId, historyId);
                if (autoListen) {
                    ensureDomainListeners(domains);
                }
            } else {
                log.debug("ACME sync: secret {} certificate (notAfter={}) is up to date; nothing to do.", targetSecret,
                    currentNotAfter);
            }
        }
    }

    /**
     * Ensure every domain exists as a console Domain with HTTPS enabled and bound to the target Secret.
     * Wildcard and apex domains are both handled. Returns per-domain error messages (empty on full success);
     * failures never abort the remaining domains.
     */
    public List<String> ensureDomainListeners(List<String> domains) {
        List<String> errors = new ArrayList<>();
        String targetSecret = certdClientService.getTargetSecret();
        for (String domain : domains) {
            try {
                Domain existing = domainService.query(domain);
                if (existing == null) {
                    Domain created = new Domain();
                    created.setName(domain);
                    created.setCertIdentifier(targetSecret);
                    created.setEnableHttps(Domain.EnableHttps.ON);
                    domainService.add(created);
                    log.info("ACME: created domain {} with HTTPS bound to secret {}.", domain, targetSecret);
                    continue;
                }
                boolean changed = false;
                if (!StringUtils.equals(targetSecret, existing.getCertIdentifier())) {
                    existing.setCertIdentifier(targetSecret);
                    changed = true;
                }
                if (StringUtils.isBlank(existing.getEnableHttps())
                    || Domain.EnableHttps.OFF.equals(existing.getEnableHttps())) {
                    existing.setEnableHttps(Domain.EnableHttps.ON);
                    changed = true;
                }
                if (changed) {
                    domainService.put(existing);
                    log.info("ACME: updated domain {} to HTTPS with secret {}.", domain, targetSecret);
                }
            } catch (Exception e) {
                log.warn("ACME: failed to ensure HTTPS listener for domain {}.", domain, e);
                errors.add("domain " + domain + ": " + e.getMessage());
            }
        }
        return errors;
    }

    /**
     * Delete only already-expired ACME-managed certificates. Console side: Secrets whose name contains the
     * acme marker or equals the target Secret. certd side: certificates matching the ACME domains. Anything
     * still valid (even close to expiry) or with an unparseable expiry is kept.
     */
    private void cleanupExpiredCertificates(List<String> domains) {
        Date now = new Date();
        String targetSecret = certdClientService.getTargetSecret();
        try {
            PaginatedResult<TlsCertificate> certificates = tlsCertificateService.list(new CommonPageQuery());
            List<TlsCertificate> data = certificates != null ? certificates.getData() : null;
            if (data != null) {
                for (TlsCertificate certificate : data) {
                    String name = certificate.getName();
                    boolean acmeManaged = StringUtils.containsIgnoreCase(name, ACME_NAME_MARKER)
                        || StringUtils.equals(name, targetSecret);
                    if (!acmeManaged || certificate.getValidityEnd() == null) {
                        continue;
                    }
                    Date notAfter =
                        Date.from(certificate.getValidityEnd().atZone(ZoneId.systemDefault()).toInstant());
                    if (!notAfter.before(now)) {
                        continue;
                    }
                    try {
                        tlsCertificateService.delete(name);
                        log.info("ACME cleanup: deleted expired console certificate {} (notAfter={}).", name,
                            notAfter);
                    } catch (Exception e) {
                        log.warn("ACME cleanup: failed to delete expired console certificate {}.", name, e);
                    }
                }
            }
        } catch (Exception e) {
            log.warn("ACME cleanup: failed to list console certificates.", e);
        }
        try {
            for (Map<String, Object> cert : certdClientService.listCerts()) {
                List<String> certDomains = CertdClientService.normalizeDomains(cert.get("domains"));
                if (!CertdClientService.matchesAny(certDomains, domains)) {
                    continue;
                }
                Date notAfter = CertdClientService.resolveNotAfter(cert);
                Object certId = cert.get("id");
                if (notAfter == null || certId == null || !notAfter.before(now)) {
                    continue;
                }
                try {
                    certdClientService.deleteCert(certId);
                    log.info("ACME cleanup: deleted expired certd certificate {} (notAfter={}).", certId, notAfter);
                } catch (Exception e) {
                    log.warn("ACME cleanup: failed to delete expired certd certificate {}.", certId, e);
                }
            }
        } catch (Exception e) {
            log.warn("ACME cleanup: failed to clean certd certificates.", e);
        }
    }

    private static String stringValue(Object value) {
        return value != null ? StringUtils.trimToNull(String.valueOf(value)) : null;
    }
}
