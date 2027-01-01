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
import java.net.DatagramPacket;
import java.net.DatagramSocket;
import java.net.HttpURLConnection;
import java.net.InetAddress;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.security.SecureRandom;
import java.util.ArrayList;
import java.util.Collections;
import java.util.LinkedHashMap;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.concurrent.atomic.AtomicReference;
import java.util.function.Consumer;

import javax.annotation.PostConstruct;
import javax.annotation.Resource;

import org.apache.commons.lang3.StringUtils;
import org.springframework.stereotype.Service;

import com.alibaba.higress.console.util.CertificateUtil;
import com.alibaba.higress.sdk.exception.BusinessException;
import com.fasterxml.jackson.core.JsonProcessingException;
import com.fasterxml.jackson.databind.ObjectMapper;

import lombok.extern.slf4j.Slf4j;

/**
 * Persists the native ACME engine state (domains, CA, key type, delegation zone, public IP, DNS provider mode
 * with the Cloudflare proxy settings or the DCV Worker delegation settings, autoListen, autoIssue, enabled,
 * account Secret reference, EAB credentials, current DNS-01 TXT values, issuance status, last certificate and
 * the issuance job history) as JSON under the {@code acme.native} key of the console ConfigMap via
 * {@link ConfigService}. Only the DCV Worker delegation mode (dnsProvider=worker) is exposed by the APIs; the
 * self/cloudflare settings are kept for compatibility.
 *
 * <p>
 * The built-in DNS server ({@link AcmeDnsServer}) reads the delegation zone, public IP and TXT values from
 * volatile caches refreshed on every write, so answering DNS queries never touches the Kubernetes API.
 * </p>
 */
@Slf4j
@Service
public class AcmeStateService {

    public static final String CONFIG_KEY = "acme.native";
    public static final String DEFAULT_CA = "letsencrypt";
    public static final String STAGING_CA = "letsencrypt_staging";
    public static final String KEY_TYPE_RSA_2048 = "RSA-2048";
    public static final String KEY_TYPE_RSA_4096 = "RSA-4096";
    public static final String KEY_TYPE_ECC_P256 = "ECC-P256";
    public static final String KEY_TYPE_ECC_P384 = "ECC-P384";
    public static final String DEFAULT_KEY_TYPE = KEY_TYPE_RSA_2048;
    public static final String DEFAULT_DELEGATION_ZONE = "acme.sunglowsec.com";
    public static final String DNS_PROVIDER_SELF = "self";
    public static final String DNS_PROVIDER_CLOUDFLARE = "cloudflare";
    public static final String DNS_PROVIDER_WORKER = "worker";
    public static final String DEFAULT_DCV_WORKER_URL = "https://dcv.yangzifun.org";
    public static final int DEFAULT_RENEW_DAYS = 30;
    public static final String STATUS_IDLE = "idle";
    public static final String STATUS_PENDING = "pending";
    public static final String STATUS_ISSUING = "issuing";
    public static final String STATUS_OK = "ok";
    public static final String STATUS_ERROR = "error";

    private static final int MAX_JOBS = 50;
    private static final String[] SUPPORTED_KEY_TYPES =
        {KEY_TYPE_RSA_2048, KEY_TYPE_RSA_4096, KEY_TYPE_ECC_P256, KEY_TYPE_ECC_P384};
    private static final String[] PUBLIC_RESOLVERS = {"223.5.5.5", "8.8.8.8"};
    private static final int DNS_TIMEOUT_MILLIS = 5000;
    private static final int HTTP_TIMEOUT_MILLIS = 5000;
    public static final String CHALLENGE_PREFIX = "_acme-challenge.";
    private static final ObjectMapper JSON_MAPPER = new ObjectMapper();
    private static final SecureRandom RANDOM = new SecureRandom();

    private ConfigService configService;

    private volatile String currentTxt;

    private volatile List<String> currentTxtValues = Collections.emptyList();

    private volatile String delegationZone = DEFAULT_DELEGATION_ZONE;

    private volatile String publicIp = "";

    @Resource
    public void setConfigService(ConfigService configService) {
        this.configService = configService;
    }

    @PostConstruct
    public void refreshCache() {
        applyCache(readState());
    }

    /**
     * Read the persisted ACME state; returns null when unset or unreadable.
     */
    public Map<String, Object> readState() {
        String json;
        try {
            json = configService.getString(CONFIG_KEY);
        } catch (Exception e) {
            log.warn("Failed to read ACME state from console config: {}", e.getMessage());
            return null;
        }
        Map<String, Object> state = parseJsonObject(json);
        if (state == null && StringUtils.isNotBlank(json)) {
            log.warn("ACME state in console config is not valid JSON; ignoring it.");
        }
        return state;
    }

    /**
     * Whether the console ConfigMap can be read; used by the controller to degrade to writable=false.
     */
    public boolean isConfigAccessible() {
        try {
            configService.getString(CONFIG_KEY);
            return true;
        } catch (Exception e) {
            log.warn("Console config is not accessible: {}", e.getMessage());
            return false;
        }
    }

    public synchronized void writeState(Map<String, Object> state) {
        String json;
        try {
            json = JSON_MAPPER.writeValueAsString(state);
        } catch (JsonProcessingException e) {
            throw new BusinessException("Failed to serialize ACME state.", e);
        }
        configService.setConfig(CONFIG_KEY, json);
        applyCache(state);
    }

    /**
     * Persist the setup configuration, keeping existing flags/status/TXT values untouched. Null arguments keep
     * the currently stored values (partial update), so the system settings and the issuance wizard can update
     * their own fields without overwriting each other. keyType must be one of RSA-2048/RSA-4096/ECC-P256/
     * ECC-P384 when provided; it defaults to RSA-2048 when unset.
     */
    public synchronized void saveConfig(List<String> domains, String ca, String zone, String ip, String keyType) {
        mutate(state -> {
            if (domains != null) {
                state.put("domains", domains);
            }
            if (ca != null) {
                state.put("ca", ca);
            }
            if (keyType != null) {
                if (!isSupportedKeyType(keyType)) {
                    throw new BusinessException("keyType must be one of [RSA-2048, RSA-4096, ECC-P256, ECC-P384].");
                }
                state.put("keyType", normalizeKeyType(keyType));
            }
            state.put("keyType", keyType(state));
            if (zone != null) {
                state.put("delegationZone", zone);
            }
            if (ip != null) {
                state.put("publicIp", ip);
            }
            if (!(state.get("autoListen") instanceof Boolean)) {
                state.put("autoListen", true);
            }
            if (!(state.get("enabled") instanceof Boolean)) {
                state.put("enabled", true);
            }
            if (!(state.get("status") instanceof String)) {
                state.put("status", STATUS_IDLE);
            }
            if (!(state.get("dnsProvider") instanceof String)) {
                state.put("dnsProvider", DNS_PROVIDER_WORKER);
            }
        });
    }

    /**
     * Persist the DNS-01 provider mode (self or cloudflare) and the Cloudflare proxy settings. Null arguments
     * keep the currently stored values; an empty cfProxyDomain/cfApiToken clears the stored value.
     */
    public synchronized void saveDnsProvider(String dnsProvider, String cfProxyDomain, String cfApiToken) {
        saveDnsProvider(dnsProvider, cfProxyDomain, cfApiToken, null);
    }

    /**
     * As {@link #saveDnsProvider(String, String, String)} but also persists the Cloudflare zone (cfZone). The
     * challenge subdomain is generated by the caller via {@link #randomSubdomain(String)} so multiple systems
     * sharing one Cloudflare zone do not collide.
     */
    public synchronized void saveDnsProvider(String dnsProvider, String cfProxyDomain, String cfApiToken,
        String cfZone) {
        mutate(state -> {
            if (StringUtils.isNotBlank(dnsProvider)) {
                state.put("dnsProvider", dnsProvider);
            }
            if (cfZone != null) {
                state.put("cfZone", cfZone);
            }
            if (cfProxyDomain != null) {
                state.put("cfProxyDomain", cfProxyDomain);
            }
            if (cfApiToken != null) {
                state.put("cfApiToken", cfApiToken);
            }
        });
    }

    /**
     * Persist the DCV Worker settings for the worker DNS provider. Null arguments keep the currently stored
     * values; an empty dcvWorkerUrl/dcvWorkerKey clears the stored value (the URL then falls back to
     * {@link #DEFAULT_DCV_WORKER_URL}). The key is never echoed back by the status API (only dcvWorkerConfigured).
     */
    public synchronized void saveWorker(String dcvWorkerUrl, String dcvWorkerKey) {
        mutate(state -> {
            if (dcvWorkerUrl != null) {
                state.put("dcvWorkerUrl", dcvWorkerUrl);
            }
            if (dcvWorkerKey != null) {
                state.put("dcvWorkerKey", dcvWorkerKey);
            }
        });
    }

    /**
     * The registered DCV Worker delegation subdomains keyed by primary domain ({@code dcvSubdomains}), e.g.
     * {@code sunglowsec.com -> sunglowsec.com.a1b2c3d4.dcv.yangzifun.org}. Blank entries are ignored.
     */
    public static Map<String, String> dcvSubdomains(Map<String, Object> state) {
        Map<String, String> subdomains = new LinkedHashMap<>();
        if (state != null && state.get("dcvSubdomains") instanceof Map) {
            for (Map.Entry<?, ?> entry : ((Map<?, ?>)state.get("dcvSubdomains")).entrySet()) {
                if (entry.getKey() instanceof String && entry.getValue() instanceof String
                    && StringUtils.isNotBlank((String)entry.getValue())) {
                    subdomains.put((String)entry.getKey(), StringUtils.trim((String)entry.getValue()));
                }
            }
        }
        return subdomains;
    }

    public Map<String, String> getDcvSubdomains() {
        return dcvSubdomains(readState());
    }

    /**
     * Replace the whole primary-domain to DCV Worker subdomain map; null/blank entries are dropped.
     */
    public synchronized void setDcvSubdomains(Map<String, String> subdomains) {
        Map<String, String> copy = new LinkedHashMap<>();
        if (subdomains != null) {
            for (Map.Entry<String, String> entry : subdomains.entrySet()) {
                if (StringUtils.isNotBlank(entry.getKey()) && StringUtils.isNotBlank(entry.getValue())) {
                    copy.put(entry.getKey().trim(), entry.getValue().trim());
                }
            }
        }
        mutate(state -> state.put("dcvSubdomains", copy));
    }

    /**
     * Persist the DCV Worker delegation subdomain returned by /v1/register for one primary domain, keeping the
     * other registered subdomains untouched.
     */
    public synchronized void registerSubdomain(String primary, String subdomain) {
        if (StringUtils.isBlank(primary) || StringUtils.isBlank(subdomain)) {
            throw new BusinessException("A primary domain and a subdomain are required to register a DCV name.");
        }
        mutate(state -> {
            Map<String, String> subdomains = dcvSubdomains(state);
            subdomains.put(primary.trim(), subdomain.trim());
            state.put("dcvSubdomains", subdomains);
        });
    }

    /**
     * Persist the External Account Binding (EAB) credentials for CAs that require them. Null arguments keep the
     * currently stored values; an empty string clears the stored value. The HMAC key is never echoed back by the
     * status API (only eabConfigured).
     */
    public synchronized void saveEab(String eabKid, String eabHmac) {
        mutate(state -> {
            if (eabKid != null) {
                state.put("eabKid", eabKid);
            }
            if (eabHmac != null) {
                state.put("eabHmac", eabHmac);
            }
        });
    }

    /**
     * Generate a random challenge subdomain under the given Cloudflare zone (8 hex chars), isolating systems
     * that share the same zone.
     */
    public static String randomSubdomain(String zone) {
        byte[] bytes = new byte[4];
        RANDOM.nextBytes(bytes);
        StringBuilder hex = new StringBuilder();
        for (byte b : bytes) {
            hex.append(String.format("%02x", b));
        }
        return hex + "." + StringUtils.lowerCase(zone.trim());
    }

    /**
     * Generate a random issuance job id: 8 lowercase hex chars.
     */
    private static String randomJobId() {
        byte[] bytes = new byte[4];
        RANDOM.nextBytes(bytes);
        StringBuilder hex = new StringBuilder();
        for (byte b : bytes) {
            hex.append(String.format("%02x", b));
        }
        return hex.toString();
    }

    public static String cfZone(Map<String, Object> state) {
        return state != null && state.get("cfZone") instanceof String
            ? StringUtils.lowerCase(StringUtils.trimToEmpty((String)state.get("cfZone"))) : "";
    }

    public synchronized void setAccountSecret(String accountSecret) {
        mutate(state -> state.put("accountSecret", accountSecret));
    }

    /**
     * The configured account/certificate key type, falling back to RSA-2048 when unset.
     */
    public String getKeyType() {
        return keyType(readState());
    }

    /**
     * Persist the account/certificate key type; only RSA-2048/RSA-4096 (RS256), ECC-P256 (ES256) and
     * ECC-P384 (ES384) are accepted (case-insensitive, stored in canonical form).
     */
    public synchronized void setKeyType(String keyType) {
        String normalized = normalizeKeyType(keyType);
        if (normalized == null) {
            throw new BusinessException("keyType must be one of [RSA-2048, RSA-4096, ECC-P256, ECC-P384].");
        }
        mutate(state -> state.put("keyType", normalized));
    }

    public synchronized void setAutoFlags(boolean enabled, Boolean autoListen) {
        mutate(state -> {
            state.put("enabled", enabled);
            if (autoListen != null) {
                state.put("autoListen", autoListen);
            }
        });
    }

    /**
     * Persist the autoIssue switch: when on (the default), the scheduler reconciles the DCV Worker delegation
     * values of the setup pending job, verifies the challenge CNAME and issues automatically once DNS is
     * correct, without a manual verify/issue.
     */
    public synchronized void setAutoIssue(boolean autoIssue) {
        mutate(state -> state.put("autoIssue", autoIssue));
    }

    public synchronized void setStatus(String status, String lastError) {
        mutate(state -> {
            state.put("status", status);
            state.put("lastError", lastError);
        });
    }

    public synchronized void setLastCert(Map<String, Object> lastCert) {
        mutate(state -> state.put("lastCert", lastCert));
    }

    /**
     * Record a new issuance job at the head of the persisted job list ({@code state.jobs}, newest first, at
     * most 50 entries). The job carries id (8 random hex chars), domains, ca, status
     * (pending/idle/issuing/ok/error), createdAt/updatedAt (epoch millis), error and certName. Returns the
     * generated job id.
     */
    public synchronized String addJob(List<String> domains, String ca, String status) {
        String id = randomJobId();
        long now = System.currentTimeMillis();
        Map<String, Object> job = new LinkedHashMap<>();
        job.put("id", id);
        job.put("domains", domains != null ? new ArrayList<>(domains) : Collections.<String>emptyList());
        job.put("ca", ca);
        job.put("status", StringUtils.isNotBlank(status) ? status : STATUS_ISSUING);
        job.put("createdAt", now);
        job.put("updatedAt", now);
        job.put("error", null);
        job.put("certName", null);
        mutate(state -> {
            List<Map<String, Object>> jobs = jobs(state);
            jobs.add(0, job);
            while (jobs.size() > MAX_JOBS) {
                jobs.remove(jobs.size() - 1);
            }
            state.put("jobs", jobs);
        });
        return id;
    }

    /**
     * Record a pending issuance job once setup has generated the delegation DNS records, so the certificate
     * list shows the issuance before POST /issue. An existing job with the same domain set (sorted comparison)
     * and a status of pending/issuing/error is reused: its status becomes pending, its error is cleared and
     * ca/keyType/updatedAt are refreshed. Otherwise a new pending job (certName=null) is inserted at the head
     * of the job list. Returns the job id.
     */
    public synchronized String upsertPendingJob(List<String> domains, String ca, String keyType) {
        List<String> sorted = sortedDomains(domains);
        AtomicReference<String> jobId = new AtomicReference<>();
        mutate(state -> {
            List<Map<String, Object>> jobs = jobs(state);
            Map<String, Object> job = null;
            for (Map<String, Object> candidate : jobs) {
                Object status = candidate.get("status");
                boolean reusable = STATUS_PENDING.equals(status) || STATUS_ISSUING.equals(status)
                    || STATUS_ERROR.equals(status);
                if (reusable && sorted.equals(sortedDomains(jobDomains(candidate)))) {
                    job = candidate;
                    break;
                }
            }
            long now = System.currentTimeMillis();
            if (job == null) {
                job = new LinkedHashMap<>();
                job.put("id", randomJobId());
                job.put("domains", domains != null ? new ArrayList<>(domains) : Collections.<String>emptyList());
                job.put("createdAt", now);
                job.put("certName", null);
                jobs.add(0, job);
                while (jobs.size() > MAX_JOBS) {
                    jobs.remove(jobs.size() - 1);
                }
            }
            job.put("status", STATUS_PENDING);
            job.put("ca", ca);
            job.put("keyType", keyType);
            job.put("error", null);
            job.put("updatedAt", now);
            jobId.set((String)job.get("id"));
            state.put("jobs", jobs);
        });
        return jobId.get();
    }

    /**
     * The id of the newest pending job whose domain set matches the given domains (sorted comparison), or
     * null when no such job exists. Issuance reuses that job instead of creating a new one.
     */
    public String findPendingJobId(List<String> domains) {
        List<String> sorted = sortedDomains(domains);
        for (Map<String, Object> job : getJobs()) {
            if (STATUS_PENDING.equals(job.get("status")) && sorted.equals(sortedDomains(jobDomains(job)))) {
                Object id = job.get("id");
                return id instanceof String ? (String)id : null;
            }
        }
        return null;
    }

    private static List<String> sortedDomains(List<String> domains) {
        List<String> sorted = domains != null ? new ArrayList<>(domains) : new ArrayList<>();
        Collections.sort(sorted);
        return sorted;
    }

    private static List<String> jobDomains(Map<String, Object> job) {
        List<String> domains = new ArrayList<>();
        if (job != null && job.get("domains") instanceof List) {
            for (Object item : (List<?>)job.get("domains")) {
                if (item instanceof String) {
                    domains.add((String)item);
                }
            }
        }
        return domains;
    }

    /**
     * Update the job with the given id: a non-blank status replaces the status, non-null error/certName replace
     * the stored values (null keeps them), and updatedAt is refreshed. Unknown ids are ignored.
     */
    public synchronized void updateJob(String id, String status, String error, String certName) {
        if (StringUtils.isBlank(id)) {
            return;
        }
        mutate(state -> {
            List<Map<String, Object>> jobs = jobs(state);
            boolean found = false;
            for (Map<String, Object> job : jobs) {
                if (id.equals(job.get("id"))) {
                    if (StringUtils.isNotBlank(status)) {
                        job.put("status", status);
                    }
                    if (error != null) {
                        job.put("error", error);
                    }
                    if (certName != null) {
                        job.put("certName", certName);
                    }
                    job.put("updatedAt", System.currentTimeMillis());
                    found = true;
                    break;
                }
            }
            if (found) {
                state.put("jobs", jobs);
            }
        });
    }

    /**
     * Freeze the delegation subdomains used for an issuance onto the job, so each issued certificate keeps a
     * fixed, viewable DNS delegation value even if the live state is later re-configured.
     */
    public synchronized void setJobDcvSubdomains(String id, Map<String, String> subdomains) {
        if (StringUtils.isBlank(id) || subdomains == null || subdomains.isEmpty()) {
            return;
        }
        mutate(state -> {
            List<Map<String, Object>> jobs = jobs(state);
            for (Map<String, Object> job : jobs) {
                if (id.equals(job.get("id"))) {
                    job.put("dcvSubdomains", new LinkedHashMap<>(subdomains));
                    job.put("updatedAt", System.currentTimeMillis());
                    state.put("jobs", jobs);
                    break;
                }
            }
        });
    }

    /**
     * The persisted issuance jobs, newest first (at most 50 entries).
     */
    public List<Map<String, Object>> getJobs() {
        return jobs(readState());
    }

    /**
     * Remove the job with the given id from the persisted job list. Unknown or blank ids are ignored, so the
     * operation is idempotent. Returns whether a job was actually removed.
     */
    public synchronized boolean removeJob(String id) {
        if (StringUtils.isBlank(id)) {
            return false;
        }
        AtomicBoolean removed = new AtomicBoolean(false);
        mutate(state -> {
            List<Map<String, Object>> jobs = jobs(state);
            if (jobs.removeIf(job -> id.equals(job.get("id")))) {
                removed.set(true);
                state.put("jobs", jobs);
            }
        });
        return removed.get();
    }

    public synchronized void setVerification(boolean cnameVerified, boolean nsVerified) {
        mutate(state -> {
            state.put("cnameVerified", cnameVerified);
            state.put("nsVerified", nsVerified);
        });
    }

    /**
     * Publish the DNS-01 TXT values for the built-in DNS server. The first value is exposed as
     * {@link #getCurrentTxt()}; all values are answered as separate TXT records so multi-domain orders work.
     */
    public synchronized void setCurrentTxtValues(List<String> values) {
        List<String> copy = new ArrayList<>();
        if (values != null) {
            for (String value : values) {
                if (StringUtils.isNotBlank(value) && !copy.contains(value)) {
                    copy.add(value);
                }
            }
        }
        mutate(state -> {
            state.put("currentTxt", copy.isEmpty() ? null : copy.get(0));
            state.put("currentTxtValues", copy);
        });
    }

    public String getCurrentTxt() {
        return currentTxt;
    }

    public List<String> getCurrentTxtValues() {
        return currentTxtValues;
    }

    public String getDelegationZone() {
        return delegationZone;
    }

    public String getPublicIp() {
        return publicIp;
    }

    /**
     * Build the DNS records the user must create at their DNS provider. In self mode: NS delegation of the
     * challenge zone, the ns1 glue A record, and one CNAME per distinct primary domain aliasing its DNS-01
     * challenge name to the delegated zone. In cloudflare mode: only one CNAME per distinct primary domain
     * aliasing its challenge name to the Cloudflare-hosted proxy zone (no NS/glue records). In worker mode: only
     * one CNAME per distinct primary domain aliasing its challenge name to the registered DCV Worker subdomain
     * (no NS/glue records; the Worker publishes the TXT values there).
     */
    public List<Map<String, Object>> dnsRecords() {
        Map<String, Object> state = readState();
        List<Map<String, Object>> records = new ArrayList<>();
        if (isCloudflare(state)) {
            String proxyDomain = cfProxyDomain(state);
            if (StringUtils.isBlank(proxyDomain)) {
                throw new BusinessException("cfProxyDomain must be configured for the cloudflare DNS provider.");
            }
            for (String primary : distinctPrimaryDomains(domains(state))) {
                records.add(dnsRecord(CHALLENGE_PREFIX + primary, "CNAME", CHALLENGE_PREFIX + proxyDomain,
                    "CNAME alias: delegate the DNS-01 challenge of " + primary
                        + " to the Cloudflare-hosted zone " + proxyDomain
                        + "; TXT values are published there via the Cloudflare API (proxy issuance)."));
            }
            return records;
        }
        if (isWorker(state)) {
            Map<String, String> subdomains = dcvSubdomains(state);
            for (String primary : distinctPrimaryDomains(domains(state))) {
                String subdomain = subdomains.get(primary);
                if (StringUtils.isBlank(subdomain)) {
                    throw new BusinessException("No DCV worker subdomain registered for " + primary
                        + "; run the ACME setup with dnsProvider=worker first.");
                }
                records.add(dnsRecord(CHALLENGE_PREFIX + primary, "CNAME", subdomain,
                    "CNAME alias: delegate the DNS-01 challenge of " + primary
                        + " to the Worker-managed name " + subdomain
                        + "; TXT values are published there via the DCV Worker (worker-delegated issuance)."));
            }
            return records;
        }
        String zone = delegationZone(state);
        String ip = publicIp(state);
        records.add(dnsRecord(zone, "NS", "ns1." + zone,
            "NS delegation: delegate the ACME challenge zone to the console's built-in DNS server."));
        records.add(dnsRecord("ns1." + zone, "A", ip,
            "Glue record: public IP of the host running the console (forward host port 53 to container 5353)."));
        for (String primary : distinctPrimaryDomains(domains(state))) {
            records.add(dnsRecord(CHALLENGE_PREFIX + primary, "CNAME", CHALLENGE_PREFIX + zone,
                "CNAME alias: point the DNS-01 challenge of " + primary + " to the delegated zone."));
        }
        return records;
    }

    private static Map<String, Object> dnsRecord(String host, String type, String value, String purpose) {
        Map<String, Object> record = new LinkedHashMap<>();
        record.put("host", host);
        record.put("type", type);
        record.put("value", value != null ? value : "");
        record.put("purpose", purpose);
        return record;
    }

    /**
     * Verify the user-configured DNS records through public resolvers (223.5.5.5 or 8.8.8.8). In self mode the
     * challenge CNAME must point at the delegated zone and the zone must be delegated to ns1. In cloudflare
     * mode the challenge CNAME must point at the Cloudflare proxy zone. In worker mode the challenge CNAME must
     * point at the registered DCV Worker subdomain. NS delegation is not required in cloudflare/worker mode
     * because the challenge zone is hosted externally. Results are persisted.
     */
    public Map<String, Object> verify() {
        Map<String, Object> state = readState();
        boolean cloudflare = isCloudflare(state);
        boolean worker = isWorker(state);
        boolean cnameVerified = false;
        if (worker) {
            Map<String, String> subdomains = dcvSubdomains(state);
            for (String primary : distinctPrimaryDomains(domains(state))) {
                String subdomain = subdomains.get(primary);
                if (StringUtils.isNotBlank(subdomain)
                    && queryResolvers(CHALLENGE_PREFIX + primary, AcmeDnsServer.TYPE_CNAME, subdomain)) {
                    cnameVerified = true;
                }
            }
        } else {
            String proxyZone = cloudflare ? cfProxyDomain(state) : delegationZone(state);
            for (String primary : distinctPrimaryDomains(domains(state))) {
                if (queryResolvers(CHALLENGE_PREFIX + primary, AcmeDnsServer.TYPE_CNAME,
                    CHALLENGE_PREFIX + proxyZone)) {
                    cnameVerified = true;
                }
            }
        }
        // Cloudflare and the DCV Worker host the challenge zone themselves, so NS delegation only applies to
        // the self mode.
        String zone = delegationZone(state);
        boolean nsVerified = cloudflare || worker || queryResolvers(zone, AcmeDnsServer.TYPE_NS, "ns1." + zone);
        setVerification(cnameVerified, nsVerified);
        Map<String, Object> result = new LinkedHashMap<>();
        result.put("cnameVerified", cnameVerified);
        result.put("nsVerified", nsVerified);
        return result;
    }

    /**
     * Query every public resolver until one answers with a record of the given type whose value matches.
     */
    /**
     * Read the observed CNAME target of a name from public resolvers (lowercase, trailing dot stripped).
     * Returns null when no resolver answers with a CNAME. Used to align the delegation with the record the
     * user actually configured at their DNS provider.
     */
    public String observedCname(String name) {
        for (String resolver : PUBLIC_RESOLVERS) {
            try (DatagramSocket socket = new DatagramSocket()) {
                socket.setSoTimeout(DNS_TIMEOUT_MILLIS);
                byte[] query = AcmeDnsServer.buildQuery(RANDOM.nextInt(0xFFFF), name, AcmeDnsServer.TYPE_CNAME);
                InetAddress address = InetAddress.getByName(resolver);
                socket.send(new DatagramPacket(query, query.length, address, 53));
                byte[] buffer = new byte[4096];
                DatagramPacket response = new DatagramPacket(buffer, buffer.length);
                socket.receive(response);
                AcmeDnsServer.DnsMessage message =
                    AcmeDnsServer.parseMessage(response.getData(), response.getLength());
                if (message == null) {
                    continue;
                }
                for (AcmeDnsServer.DnsAnswer answer : message.answers) {
                    if (answer.type == AcmeDnsServer.TYPE_CNAME && StringUtils.isNotBlank(answer.value)) {
                        String value = StringUtils.lowerCase(answer.value.trim());
                        return StringUtils.stripEnd(value, ".");
                    }
                }
            } catch (IOException e) {
                log.warn("ACME observedCname: resolver {} failed for {}: {}", resolver, name, e.getMessage());
            }
        }
        return null;
    }

    private boolean queryResolvers(String name, int type, String expectedValue) {
        for (String resolver : PUBLIC_RESOLVERS) {
            try (DatagramSocket socket = new DatagramSocket()) {
                socket.setSoTimeout(DNS_TIMEOUT_MILLIS);
                byte[] query = AcmeDnsServer.buildQuery(RANDOM.nextInt(0xFFFF), name, type);
                InetAddress address = InetAddress.getByName(resolver);
                socket.send(new DatagramPacket(query, query.length, address, 53));
                byte[] buffer = new byte[4096];
                DatagramPacket response = new DatagramPacket(buffer, buffer.length);
                socket.receive(response);
                AcmeDnsServer.DnsMessage message =
                    AcmeDnsServer.parseMessage(response.getData(), response.getLength());
                if (message == null) {
                    continue;
                }
                for (AcmeDnsServer.DnsAnswer answer : message.answers) {
                    if (answer.type == type && expectedValue.equalsIgnoreCase(answer.value)) {
                        log.info("ACME verify: {} record for {} confirmed via resolver {}.", typeName(type), name,
                            resolver);
                        return true;
                    }
                }
            } catch (IOException e) {
                log.warn("ACME verify: resolver {} failed for {} ({}): {}", resolver, name, typeName(type),
                    e.getMessage());
            }
        }
        return false;
    }

    private static String typeName(int type) {
        if (type == AcmeDnsServer.TYPE_CNAME) {
            return "CNAME";
        }
        if (type == AcmeDnsServer.TYPE_NS) {
            return "NS";
        }
        return String.valueOf(type);
    }

    /**
     * Detect the outbound public IPv4 via ifconfig.me or api.ipify.org (5s timeout each). Returns null when
     * both fail, leaving the field for the user to fill in.
     */
    public String detectPublicIp() {
        String[] endpoints = {"https://ifconfig.me/ip", "https://api.ipify.org"};
        for (String endpoint : endpoints) {
            try {
                HttpURLConnection connection = (HttpURLConnection)new URL(endpoint).openConnection();
                try {
                    connection.setRequestMethod("GET");
                    connection.setConnectTimeout(HTTP_TIMEOUT_MILLIS);
                    connection.setReadTimeout(HTTP_TIMEOUT_MILLIS);
                    connection.setRequestProperty("User-Agent", "curl/8.0");
                    connection.setRequestProperty("Accept", "text/plain");
                    if (connection.getResponseCode() != HttpURLConnection.HTTP_OK) {
                        continue;
                    }
                    String body = readStream(connection.getInputStream()).trim();
                    if (isIpv4(body)) {
                        log.info("ACME: detected public IP {} via {}.", body, endpoint);
                        return body;
                    }
                } finally {
                    connection.disconnect();
                }
            } catch (IOException e) {
                log.warn("ACME: public IP detection via {} failed: {}", endpoint, e.getMessage());
            }
        }
        return null;
    }

    public static boolean isIpv4(String value) {
        if (StringUtils.isBlank(value)) {
            return false;
        }
        String[] parts = value.trim().split("\\.");
        if (parts.length != 4) {
            return false;
        }
        for (String part : parts) {
            if (!part.matches("\\d{1,3}")) {
                return false;
            }
            int octet = Integer.parseInt(part);
            if (octet < 0 || octet > 255) {
                return false;
            }
        }
        return true;
    }

    private static String readStream(InputStream stream) throws IOException {
        if (stream == null) {
            return "";
        }
        try (InputStream in = stream) {
            ByteArrayOutputStream buffer = new ByteArrayOutputStream();
            byte[] chunk = new byte[1024];
            int read;
            while ((read = in.read(chunk)) != -1) {
                buffer.write(chunk, 0, read);
            }
            return new String(buffer.toByteArray(), StandardCharsets.UTF_8);
        }
    }

    /**
     * Strip a wildcard prefix and reduce to the main domain (last two labels), e.g. *.sunglowsec.com and
     * www.sunglowsec.com both yield sunglowsec.com.
     */
    public static String primaryDomain(String domain) {
        String normalized = StringUtils.trimToNull(StringUtils.lowerCase(domain));
        if (normalized == null) {
            return null;
        }
        if (normalized.startsWith("*.")) {
            normalized = normalized.substring(2);
        }
        String[] labels = normalized.split("\\.");
        if (labels.length <= 2) {
            return normalized;
        }
        return labels[labels.length - 2] + "." + labels[labels.length - 1];
    }

    public static List<String> distinctPrimaryDomains(List<String> domains) {
        Set<String> primaries = new LinkedHashSet<>();
        for (String domain : domains) {
            String primary = primaryDomain(domain);
            if (primary != null) {
                primaries.add(primary);
            }
        }
        return new ArrayList<>(primaries);
    }

    public static List<String> domains(Map<String, Object> state) {
        return state != null ? CertificateUtil.normalizeDomains(state.get("domains")) : Collections.<String>emptyList();
    }

    public static String ca(Map<String, Object> state) {
        if (state != null && state.get("ca") instanceof String && StringUtils.isNotBlank((String)state.get("ca"))) {
            return (String)state.get("ca");
        }
        return DEFAULT_CA;
    }

    /**
     * Whether the given key type is supported: RSA-2048, RSA-4096, ECC-P256 or ECC-P384 (case-insensitive).
     */
    public static boolean isSupportedKeyType(String keyType) {
        return normalizeKeyType(keyType) != null;
    }

    /**
     * Normalize a key type to its canonical form (case-insensitive); returns null when blank or unsupported.
     */
    public static String normalizeKeyType(String keyType) {
        String trimmed = StringUtils.trimToNull(keyType);
        if (trimmed == null) {
            return null;
        }
        for (String supported : SUPPORTED_KEY_TYPES) {
            if (supported.equalsIgnoreCase(trimmed)) {
                return supported;
            }
        }
        return null;
    }

    /**
     * The account/certificate key type stored in the state; falls back to {@link #DEFAULT_KEY_TYPE}
     * (RSA-2048) when unset or not one of RSA-2048/RSA-4096/ECC-P256/ECC-P384.
     */
    public static String keyType(Map<String, Object> state) {
        if (state != null && state.get("keyType") instanceof String) {
            String normalized = normalizeKeyType((String)state.get("keyType"));
            if (normalized != null) {
                return normalized;
            }
        }
        return DEFAULT_KEY_TYPE;
    }

    public static String delegationZone(Map<String, Object> state) {
        if (state != null && state.get("delegationZone") instanceof String
            && StringUtils.isNotBlank((String)state.get("delegationZone"))) {
            return StringUtils.lowerCase(((String)state.get("delegationZone")).trim());
        }
        return DEFAULT_DELEGATION_ZONE;
    }

    public static String publicIp(Map<String, Object> state) {
        if (state != null && state.get("publicIp") instanceof String) {
            return StringUtils.trimToEmpty((String)state.get("publicIp"));
        }
        return "";
    }

    /**
     * Only the DCV Worker delegation mode (worker) is supported, so this accessor always returns worker and
     * the legacy self/cloudflare code paths stay unreachable. The stored value and the mode constants are kept
     * for compatibility.
     */
    public static String dnsProvider(Map<String, Object> state) {
        return DNS_PROVIDER_WORKER;
    }

    public static boolean isCloudflare(Map<String, Object> state) {
        return DNS_PROVIDER_CLOUDFLARE.equals(dnsProvider(state));
    }

    public static boolean isWorker(Map<String, Object> state) {
        return DNS_PROVIDER_WORKER.equals(dnsProvider(state));
    }

    public static String cfProxyDomain(Map<String, Object> state) {
        if (state != null && state.get("cfProxyDomain") instanceof String) {
            return StringUtils.lowerCase(StringUtils.trimToEmpty((String)state.get("cfProxyDomain")));
        }
        return "";
    }

    public static String cfApiToken(Map<String, Object> state) {
        return state != null && state.get("cfApiToken") instanceof String
            ? StringUtils.trimToEmpty((String)state.get("cfApiToken")) : "";
    }

    /**
     * The DCV Worker base URL; falls back to {@link #DEFAULT_DCV_WORKER_URL} when unset or blank.
     */
    public static String dcvWorkerUrl(Map<String, Object> state) {
        if (state != null && state.get("dcvWorkerUrl") instanceof String
            && StringUtils.isNotBlank((String)state.get("dcvWorkerUrl"))) {
            return StringUtils.trim((String)state.get("dcvWorkerUrl"));
        }
        return DEFAULT_DCV_WORKER_URL;
    }

    public static String dcvWorkerKey(Map<String, Object> state) {
        return state != null && state.get("dcvWorkerKey") instanceof String
            ? StringUtils.trimToEmpty((String)state.get("dcvWorkerKey")) : "";
    }

    public static String eabKid(Map<String, Object> state) {
        return state != null && state.get("eabKid") instanceof String
            ? StringUtils.trimToEmpty((String)state.get("eabKid")) : "";
    }

    public static String eabHmac(Map<String, Object> state) {
        return state != null && state.get("eabHmac") instanceof String
            ? StringUtils.trimToEmpty((String)state.get("eabHmac")) : "";
    }

    /**
     * Whether both EAB credentials are present (non-blank).
     */
    public static boolean isEabConfigured(Map<String, Object> state) {
        return StringUtils.isNotBlank(eabKid(state)) && StringUtils.isNotBlank(eabHmac(state));
    }

    /**
     * The explicitly configured serving target Secret, or null when unset (the caller falls back to its default).
     */
    public static String targetSecret(Map<String, Object> state) {
        if (state != null && state.get("targetSecret") instanceof String
            && StringUtils.isNotBlank((String)state.get("targetSecret"))) {
            return StringUtils.trim((String)state.get("targetSecret"));
        }
        return null;
    }

    /**
     * autoListen defaults to true when unset.
     */
    public static boolean isAutoListen(Map<String, Object> state) {
        if (state == null) {
            return true;
        }
        Object value = state.get("autoListen");
        return !(value instanceof Boolean) || (Boolean)value;
    }

    /**
     * autoIssue defaults to true when unset: pending certificates are verified and issued automatically.
     */
    public static boolean autoIssue(Map<String, Object> state) {
        Object value = state != null ? state.get("autoIssue") : null;
        return value == null || Boolean.TRUE.equals(value);
    }

    public static boolean isEnabled(Map<String, Object> state) {
        return state != null && Boolean.TRUE.equals(state.get("enabled"));
    }

    public static String status(Map<String, Object> state) {
        if (state != null && state.get("status") instanceof String
            && StringUtils.isNotBlank((String)state.get("status"))) {
            return (String)state.get("status");
        }
        return STATUS_IDLE;
    }

    public static String lastError(Map<String, Object> state) {
        return state != null && state.get("lastError") instanceof String ? (String)state.get("lastError") : null;
    }

    @SuppressWarnings("unchecked")
    public static Map<String, Object> lastCert(Map<String, Object> state) {
        return state != null && state.get("lastCert") instanceof Map ? (Map<String, Object>)state.get("lastCert")
            : null;
    }

    /**
     * The persisted issuance jobs ({@code state.jobs}), newest first. Entries without a string id are skipped
     * and at most 50 entries are returned. Each entry is returned as a mutable copy.
     */
    @SuppressWarnings("unchecked")
    public static List<Map<String, Object>> jobs(Map<String, Object> state) {
        List<Map<String, Object>> jobs = new ArrayList<>();
        if (state != null && state.get("jobs") instanceof List) {
            for (Object item : (List<?>)state.get("jobs")) {
                if (jobs.size() >= MAX_JOBS) {
                    break;
                }
                if (item instanceof Map && ((Map<?, ?>)item).get("id") instanceof String) {
                    jobs.add(new LinkedHashMap<>((Map<String, Object>)item));
                }
            }
        }
        return jobs;
    }

    public static boolean boolValue(Map<String, Object> state, String key) {
        return state != null && Boolean.TRUE.equals(state.get(key));
    }

    private synchronized void mutate(Consumer<Map<String, Object>> changes) {
        Map<String, Object> state = readState();
        if (state == null) {
            state = new LinkedHashMap<>();
        }
        changes.accept(state);
        writeState(state);
    }

    private void applyCache(Map<String, Object> state) {
        currentTxt = state != null && state.get("currentTxt") instanceof String
            ? StringUtils.trimToNull((String)state.get("currentTxt")) : null;
        List<String> values = new ArrayList<>();
        if (state != null && state.get("currentTxtValues") instanceof List) {
            for (Object item : (List<?>)state.get("currentTxtValues")) {
                if (item instanceof String && StringUtils.isNotBlank((String)item)) {
                    values.add((String)item);
                }
            }
        }
        if (values.isEmpty() && currentTxt != null) {
            values.add(currentTxt);
        }
        currentTxtValues = Collections.unmodifiableList(values);
        delegationZone = delegationZone(state);
        publicIp = publicIp(state);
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
}
