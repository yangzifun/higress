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
import java.io.StringReader;
import java.math.BigInteger;
import java.net.HttpURLConnection;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.security.KeyFactory;
import java.security.KeyPair;
import java.security.KeyPairGenerator;
import java.security.PrivateKey;
import java.security.SecureRandom;
import java.security.Signature;
import java.security.cert.X509Certificate;
import java.security.interfaces.ECPrivateKey;
import java.security.interfaces.RSAPrivateCrtKey;
import java.security.interfaces.RSAPublicKey;
import java.security.spec.ECGenParameterSpec;
import java.security.spec.PKCS8EncodedKeySpec;
import java.security.spec.RSAPrivateCrtKeySpec;
import java.security.spec.RSAPublicKeySpec;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.Base64;
import java.util.Collections;
import java.util.HashMap;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.concurrent.ConcurrentHashMap;

import javax.annotation.Resource;
import javax.crypto.Mac;
import javax.crypto.spec.SecretKeySpec;
import javax.security.auth.x500.X500Principal;

import org.apache.commons.lang3.StringUtils;
import org.bouncycastle.asn1.ASN1Integer;
import org.bouncycastle.asn1.ASN1Sequence;
import org.bouncycastle.asn1.pkcs.PKCSObjectIdentifiers;
import org.bouncycastle.asn1.pkcs.RSAPrivateKey;
import org.bouncycastle.asn1.x509.Extension;
import org.bouncycastle.asn1.x509.ExtensionsGenerator;
import org.bouncycastle.asn1.x509.GeneralName;
import org.bouncycastle.asn1.x509.GeneralNames;
import org.bouncycastle.jce.ECNamedCurveTable;
import org.bouncycastle.jce.spec.ECNamedCurveParameterSpec;
import org.bouncycastle.math.ec.ECPoint;
import org.bouncycastle.operator.ContentSigner;
import org.bouncycastle.operator.jcajce.JcaContentSignerBuilder;
import org.bouncycastle.pkcs.PKCS10CertificationRequest;
import org.bouncycastle.pkcs.jcajce.JcaPKCS10CertificationRequestBuilder;
import org.bouncycastle.util.io.pem.PemObject;
import org.bouncycastle.util.io.pem.PemReader;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.stereotype.Service;

import com.alibaba.higress.console.util.CertificateUtil;
import com.alibaba.higress.sdk.service.kubernetes.KubernetesClientService;
import com.fasterxml.jackson.core.JsonProcessingException;
import com.fasterxml.jackson.databind.ObjectMapper;

import io.kubernetes.client.openapi.ApiException;
import io.kubernetes.client.openapi.models.V1ObjectMeta;
import io.kubernetes.client.openapi.models.V1Secret;
import lombok.extern.slf4j.Slf4j;

/**
 * Native ACME (RFC 8555) client for multiple certificate authorities (Let's Encrypt production/staging, Buypass,
 * ZeroSSL, Google Trust Services, SSL.com, Actalis), implemented directly on HttpURLConnection and JCA/BouncyCastle
 * without any third-party ACME service or software. CAs that require External Account Binding (EAB) are supported
 * through the RFC 8555 section 7.3.4 externalAccountBinding JWS.
 *
 * <p>
 * Account: RSA 2048/4096 (JWS RS256) or EC P-256/P-384 (JWS ES256/ES384) key pair per the configured keyType;
 * the PKCS#8 private key PEM, the account URI (kid) and the keyType are stored in the Kubernetes Secret
 * {@code hg-acme-account} (higress-system) via {@link KubernetesClientService}. The JWK thumbprint is
 * base64url(SHA-256(canonical JSON)) with lexicographically ordered keys: {"e","kty","n"} for RSA,
 * {"crv","kty","x","y"} for EC.
 * </p>
 *
 * <p>
 * Issuance: newOrder (wildcards included) -&gt; authorizations -&gt; dns-01 challenges whose TXT values are
 * published through {@link AcmeStateService} for the built-in DNS server (self mode), through
 * {@link CloudflareDnsService} for the Cloudflare-hosted proxy zone (cloudflare mode, CNAME delegation) or
 * through {@link DcvWorkerService} for the Worker-managed delegation names (worker mode, CNAME delegation)
 * -&gt; trigger challenges -&gt; poll challenge/order until valid (180s timeout, 3s interval) -&gt; finalize
 * with a BouncyCastle PKCS#10 CSR (SAN = domains, signed SHA256withRSA/SHA256withECDSA/SHA384withECDSA per
 * keyType) -&gt; poll order valid -&gt; download the certificate chain. Cloudflare/Worker TXT records are
 * cleared again after every issuance attempt.
 * </p>
 */
@Slf4j
@Service
public class AcmeClientService {

    public static final String LETSENCRYPT_PRODUCTION_DIRECTORY = "https://acme-v02.api.letsencrypt.org/directory";
    public static final String LETSENCRYPT_STAGING_DIRECTORY =
        "https://acme-staging-v02.api.letsencrypt.org/directory";

    /**
     * Supported ACME certificate authorities keyed by the CA identifier stored in the ACME state. Insertion order
     * is preserved so {@link #caOptions()} renders a stable dropdown.
     */
    private static final Map<String, CaInfo> CA_REGISTRY = new LinkedHashMap<>();

    static {
        CA_REGISTRY.put(AcmeStateService.DEFAULT_CA,
            new CaInfo(LETSENCRYPT_PRODUCTION_DIRECTORY, false, "Let's Encrypt"));
        CA_REGISTRY.put(AcmeStateService.STAGING_CA,
            new CaInfo(LETSENCRYPT_STAGING_DIRECTORY, false, "Let's Encrypt (Staging)"));
        CA_REGISTRY.put("buypass",
            new CaInfo("https://api.buypass.com/acme/directory", false, "Buypass Go (180\u5929)"));
        CA_REGISTRY.put("zerossl",
            new CaInfo("https://acme.zerossl.com/v2/DV90", true, "ZeroSSL"));
        CA_REGISTRY.put("google",
            new CaInfo("https://dv.acme-v02.api.pki.goog/directory", true, "Google Trust Services"));
        CA_REGISTRY.put("sslcom",
            new CaInfo("https://acme.ssl.com/sslcom-dv-rsa", true, "SSL.com"));
        CA_REGISTRY.put("actalis",
            new CaInfo("https://acme-api.actalis.com/acme/directory", true, "Actalis"));
    }

    private static final int RSA_KEY_SIZE_2048 = 2048;
    private static final int RSA_KEY_SIZE_4096 = 4096;
    private static final int EC_P256_COORDINATE_BYTES = 32;
    private static final int EC_P384_COORDINATE_BYTES = 48;
    private static final int HTTP_TIMEOUT_MILLIS = 30000;
    private static final long POLL_TIMEOUT_MILLIS = 180000L;
    private static final long POLL_INTERVAL_MILLIS = 3000L;
    private static final String USER_AGENT = "higress-console-acme/1.0";
    private static final String BAD_NONCE_TYPE = "urn:ietf:params:acme:error:badNonce";
    private static final String ACCOUNT_KEY_FIELD = "accountKey";
    private static final String ACCOUNT_URI_FIELD = "accountUri";
    private static final String ACCOUNT_CA_FIELD = "ca";
    private static final String ACCOUNT_KEY_TYPE_FIELD = "keyType";
    private static final ObjectMapper JSON_MAPPER = new ObjectMapper();

    @Value("${higress.acme.email:ops@sunglowsec.com}")
    private String email = "ops@sunglowsec.com";

    @Value("${higress.acme.account-secret:hg-acme-account}")
    private String accountSecretName = "hg-acme-account";

    private KubernetesClientService kubernetesClientService;

    private AcmeStateService acmeStateService;

    private CloudflareDnsService cloudflareDnsService;

    private DcvWorkerService dcvWorkerService;

    private final Map<String, Map<String, String>> directoryCache = new ConcurrentHashMap<>();

    private volatile String cachedNonce;

    @Resource
    public void setKubernetesClientService(KubernetesClientService kubernetesClientService) {
        this.kubernetesClientService = kubernetesClientService;
    }

    @Resource
    public void setAcmeStateService(AcmeStateService acmeStateService) {
        this.acmeStateService = acmeStateService;
    }

    @Resource
    public void setCloudflareDnsService(CloudflareDnsService cloudflareDnsService) {
        this.cloudflareDnsService = cloudflareDnsService;
    }

    @Resource
    public void setDcvWorkerService(DcvWorkerService dcvWorkerService) {
        this.dcvWorkerService = dcvWorkerService;
    }

    public String getAccountSecretName() {
        return accountSecretName;
    }

    /**
     * Whether the given CA requires External Account Binding (EAB). Unknown keys fall back to Let's Encrypt
     * (no EAB), matching {@link #directoryUrl(String)}.
     */
    public static boolean caRequiresEab(String ca) {
        CaInfo info = CA_REGISTRY.get(ca);
        return info != null && info.requiresEab;
    }

    /**
     * Whether the given CA identifier is present in the registry.
     */
    public static boolean isKnownCa(String ca) {
        return CA_REGISTRY.containsKey(ca);
    }

    /**
     * The supported CAs as {value, label, requiresEab} entries in registry order, for the frontend dropdown.
     */
    public static List<Map<String, Object>> caOptions() {
        List<Map<String, Object>> options = new ArrayList<>();
        for (Map.Entry<String, CaInfo> entry : CA_REGISTRY.entrySet()) {
            Map<String, Object> option = new LinkedHashMap<>();
            option.put("value", entry.getKey());
            option.put("label", entry.getValue().label);
            option.put("requiresEab", entry.getValue().requiresEab);
            options.add(option);
        }
        return options;
    }

    /**
     * Load the ACME account from the Kubernetes Secret, registering a new one (newAccount, terms agreed) when
     * absent or created for a different CA or key type. Used by setup and by every issuance.
     */
    public void ensureAccount(String ca) {
        loadOrCreateAccount(ca);
    }

    /**
     * Run the full DNS-01 issuance flow and return {crt, key, notAfter, domains, issuer}. TXT values are
     * published to the built-in DNS server (self mode), to the Cloudflare-hosted proxy zone (cloudflare mode)
     * or to the DCV Worker delegation names (worker mode); the Cloudflare/Worker TXT records are cleared again
     * in the finally block. Only worker mode is reachable through the APIs (dnsProvider is always worker);
     * the self/cloudflare branches are retained for compatibility.
     */
    public Map<String, Object> issue(List<String> domains, String ca) {
        if (domains == null || domains.isEmpty()) {
            throw new AcmeException("No domains configured for ACME issuance.");
        }
        Map<String, Object> state = acmeStateService.readState();
        String keyType = AcmeStateService.keyType(state);
        boolean cloudflare = AcmeStateService.isCloudflare(state);
        boolean worker = AcmeStateService.isWorker(state);
        String cfProxyDomain = AcmeStateService.cfProxyDomain(state);
        String cfApiToken = AcmeStateService.cfApiToken(state);
        if (cloudflare && (StringUtils.isBlank(cfProxyDomain) || StringUtils.isBlank(cfApiToken))) {
            throw new AcmeException("The cloudflare DNS provider requires cfProxyDomain and cfApiToken; "
                + "update the ACME setup first.");
        }
        if (worker && StringUtils.isBlank(AcmeStateService.dcvWorkerKey(state))) {
            throw new AcmeException("The worker DNS provider requires dcvWorkerKey; update the ACME setup first.");
        }
        log.info("ACME issue started: domains={}, ca={}, keyType={}, dnsProvider={}.", domains, ca, keyType,
            AcmeStateService.dnsProvider(state));
        // Worker mode: every primary domain needs a registered delegation subdomain before publishing TXT.
        Map<String, String> workerSubdomains = new LinkedHashMap<>();
        if (worker) {
            Map<String, String> registered = AcmeStateService.dcvSubdomains(state);
            for (String primary : AcmeStateService.distinctPrimaryDomains(domains)) {
                String subdomain = registered.get(primary);
                if (StringUtils.isBlank(subdomain)) {
                    subdomain = dcvWorkerService.register(primary);
                    acmeStateService.registerSubdomain(primary, subdomain);
                    log.info("ACME worker mode: registered DCV subdomain {} for {}.", subdomain, primary);
                }
                workerSubdomains.put(primary, subdomain);
            }
        }
        Account account = loadOrCreateAccount(ca);
        Map<String, String> directory = getDirectory(ca);

        List<Map<String, String>> identifiers = new ArrayList<>();
        for (String domain : domains) {
            Map<String, String> identifier = new LinkedHashMap<>();
            identifier.put("type", "dns");
            identifier.put("value", domain);
            identifiers.add(identifier);
        }
        Map<String, Object> orderPayload = new LinkedHashMap<>();
        orderPayload.put("identifiers", identifiers);
        HttpResponse orderResponse = postJws(directory, directory.get("newOrder"), orderPayload, account);
        String orderUrl = orderResponse.location;
        if (StringUtils.isBlank(orderUrl)) {
            throw new AcmeException("ACME newOrder returned no order URL (Location header).");
        }
        Map<String, Object> order = parseJsonObject(orderResponse.body);
        if (order == null) {
            throw new AcmeException("ACME newOrder returned a non-JSON response.");
        }
        log.info("ACME order created: url={}, status={}.", orderUrl, order.get("status"));

        KeyPair certKeyPair;
        try {
            certKeyPair = generateKeyPair(keyType);
        } catch (Exception e) {
            throw new AcmeException("Failed to generate the certificate key pair: " + e.getMessage(), e);
        }

        String status = stringValue(order.get("status"));
        String certificateUrl = stringValue(order.get("certificate"));
        if ("valid".equals(status)) {
            if (certificateUrl == null) {
                throw new AcmeException("ACME order is valid but carries no certificate URL.");
            }
            // A previously valid order cannot be reused: its CSR private key was not retained.
            throw new AcmeException("An already-valid ACME order exists for these domains but its private key is "
                + "not retained; retry after the order expires.");
        }
        if ("invalid".equals(status)) {
            throw new AcmeException("ACME order is invalid: " + errorDetail(order));
        }
        String finalizeUrl = stringValue(order.get("finalize"));
        if (StringUtils.isBlank(finalizeUrl)) {
            throw new AcmeException("ACME order carries no finalize URL.");
        }
        List<String> authorizationUrls = stringList(order.get("authorizations"));
        if (authorizationUrls.isEmpty()) {
            throw new AcmeException("ACME order carries no authorizations.");
        }
        List<Challenge> challenges = new ArrayList<>();
        for (String authorizationUrl : authorizationUrls) {
            Map<String, Object> authorization = getJson(directory, authorizationUrl, account);
            String identifier = identifierValue(authorization);
            for (Map<String, Object> challenge : mapList(authorization.get("challenges"))) {
                if (!"dns-01".equals(stringValue(challenge.get("type")))) {
                    continue;
                }
                String token = stringValue(challenge.get("token"));
                String challengeUrl = stringValue(challenge.get("url"));
                if (token == null || challengeUrl == null) {
                    continue;
                }
                String keyAuthorization = token + "." + account.thumbprint;
                String txt = CertificateUtil
                    .base64UrlEncode(CertificateUtil.sha256(keyAuthorization.getBytes(StandardCharsets.UTF_8)));
                challenges.add(new Challenge(identifier, challengeUrl, txt, stringValue(challenge.get("status"))));
                log.info("ACME dns-01 challenge for {}: TXT value {}.", identifier, txt);
            }
        }
        if (challenges.isEmpty()) {
            throw new AcmeException("ACME authorizations carry no dns-01 challenge.");
        }
        List<String> txtValues = new ArrayList<>();
        for (Challenge challenge : challenges) {
            if (!txtValues.contains(challenge.txt)) {
                txtValues.add(challenge.txt);
            }
        }
        // Worker mode: group the TXT values by delegation subdomain (the identifier's primary domain maps to
        // its registered subdomain). /v1/txt replaces all TXT records of a name, so publish once per name with
        // every value that name must carry (apex + wildcard of one primary share a subdomain).
        Map<String, List<String>> workerTxtValues = new LinkedHashMap<>();
        if (worker) {
            for (Challenge challenge : challenges) {
                String primary = AcmeStateService.primaryDomain(challenge.identifier);
                String subdomain = primary != null ? workerSubdomains.get(primary) : null;
                if (subdomain == null) {
                    throw new AcmeException("No DCV worker subdomain registered for identifier "
                        + challenge.identifier + ".");
                }
                List<String> values = workerTxtValues.computeIfAbsent(subdomain, key -> new ArrayList<>());
                if (!values.contains(challenge.txt)) {
                    values.add(challenge.txt);
                }
            }
        }
        try {
            if (worker) {
                for (Map.Entry<String, List<String>> entry : workerTxtValues.entrySet()) {
                    dcvWorkerService.publishTxt(entry.getKey(), entry.getValue());
                    log.info("ACME worker mode: published {} DNS-01 TXT value(s) to DCV worker name {}.",
                        entry.getValue().size(), entry.getKey());
                }
            } else if (cloudflare) {
                cloudflareDnsService.publishTxt(cfApiToken, cfProxyDomain, txtValues);
                log.info("ACME: published {} DNS-01 TXT value(s) to Cloudflare zone {} (proxy issuance).",
                    txtValues.size(), cfProxyDomain);
            } else {
                acmeStateService.setCurrentTxtValues(txtValues);
                log.info("ACME: published {} DNS-01 TXT value(s) to the built-in DNS server.", txtValues.size());
            }
            for (Challenge challenge : challenges) {
                if ("valid".equals(challenge.status)) {
                    continue;
                }
                postJws(directory, challenge.url, Collections.emptyMap(), account);
                log.info("ACME challenge triggered: {}.", challenge.url);
            }
            for (Challenge challenge : challenges) {
                if (!"valid".equals(challenge.status)) {
                    pollChallenge(directory, challenge.url, account);
                }
            }
            byte[] csrDer = buildCsr(domains, certKeyPair, keyType);
            Map<String, Object> finalizePayload = new LinkedHashMap<>();
            finalizePayload.put("csr", CertificateUtil.base64UrlEncode(csrDer));
            postJws(directory, finalizeUrl, finalizePayload, account);
            log.info("ACME order finalized; waiting for the certificate.");
            order = pollOrder(directory, orderUrl, account);
            certificateUrl = stringValue(order.get("certificate"));
            if (StringUtils.isBlank(certificateUrl)) {
                throw new AcmeException("ACME order became valid but carries no certificate URL.");
            }
            String crt = postJws(directory, certificateUrl, null, account).body;
            if (StringUtils.isBlank(crt) || !crt.contains("BEGIN CERTIFICATE")) {
                throw new AcmeException("ACME certificate download returned no PEM certificate.");
            }
            X509Certificate leaf = CertificateUtil.parsePem(crt);
            if (leaf == null) {
                throw new AcmeException("Failed to parse the downloaded ACME certificate.");
            }
            String keyPem;
            try {
                keyPem = CertificateUtil.toPem(CertificateUtil.PRIVATE_KEY_PEM_TYPE,
                    certKeyPair.getPrivate().getEncoded());
            } catch (IOException e) {
                throw new AcmeException("Failed to encode the certificate private key: " + e.getMessage(), e);
            }
            List<String> certDomains = CertificateUtil.extractDomains(leaf);
            Map<String, Object> result = new LinkedHashMap<>();
            result.put("crt", crt);
            result.put("key", keyPem);
            result.put("notAfter", CertificateUtil.formatNotAfter(leaf.getNotAfter()));
            result.put("domains", certDomains.isEmpty() ? domains : certDomains);
            result.put("issuer", leaf.getIssuerX500Principal().getName());
            log.info("ACME issue finished: domains={}, notAfter={}, issuer={}.", result.get("domains"),
                result.get("notAfter"), result.get("issuer"));
            return result;
        } finally {
            if (worker) {
                for (String subdomain : workerSubdomains.values()) {
                    try {
                        dcvWorkerService.clearTxt(subdomain);
                        log.info("ACME worker mode: cleared the DNS-01 TXT records from DCV worker name {}.",
                            subdomain);
                    } catch (Exception e) {
                        log.warn("ACME worker mode: failed to clear the DNS-01 TXT records for {}: {}", subdomain,
                            e.getMessage());
                    }
                }
            } else if (cloudflare) {
                try {
                    cloudflareDnsService.clearTxt(cfApiToken, cfProxyDomain);
                    log.info("ACME: cleared the DNS-01 TXT records from Cloudflare zone {}.", cfProxyDomain);
                } catch (Exception e) {
                    log.warn("ACME: failed to clear the Cloudflare DNS-01 TXT records for {}: {}", cfProxyDomain,
                        e.getMessage());
                }
            }
        }
    }

    // ---------------------------------------------------------------------
    // Account management
    // ---------------------------------------------------------------------

    private synchronized Account loadOrCreateAccount(String ca) {
        String directoryUrl = directoryUrl(ca);
        String keyType = acmeStateService.getKeyType();
        V1Secret existing = readAccountSecret();
        if (existing != null && existing.getData() != null) {
            String storedCa = secretValue(existing, ACCOUNT_CA_FIELD);
            String storedKeyType = secretValue(existing, ACCOUNT_KEY_TYPE_FIELD);
            if (storedKeyType == null) {
                // Secrets written before keyType support carry RSA-2048 accounts.
                storedKeyType = AcmeStateService.KEY_TYPE_RSA_2048;
            }
            String keyPem = secretValue(existing, ACCOUNT_KEY_FIELD);
            String accountUri = secretValue(existing, ACCOUNT_URI_FIELD);
            if (directoryUrl.equals(storedCa) && keyType.equals(storedKeyType) && StringUtils.isNotBlank(keyPem)
                && StringUtils.isNotBlank(accountUri)) {
                PrivateKey privateKey = parsePrivateKeyPem(keyPem, keyType);
                log.info("ACME account loaded from Secret {} (kid={}, keyType={}).", accountSecretName, accountUri,
                    keyType);
                return new Account(privateKey, accountUri, keyType);
            }
            log.info("ACME account Secret {} is missing or registered for another CA/key type; registering a new "
                + "account.", accountSecretName);
        }
        KeyPair keyPair;
        try {
            keyPair = generateKeyPair(keyType);
        } catch (Exception e) {
            throw new AcmeException("Failed to generate the ACME account key pair: " + e.getMessage(), e);
        }
        Account account = new Account(keyPair.getPrivate(), null, keyType);
        Map<String, String> directory = getDirectory(ca);
        Map<String, Object> payload = new LinkedHashMap<>();
        payload.put("termsOfServiceAgreed", true);
        if (StringUtils.isNotBlank(email)) {
            payload.put("contact", Collections.singletonList("mailto:" + email.trim()));
        }
        if (caRequiresEab(ca)) {
            payload.put("externalAccountBinding",
                externalAccountBinding(ca, account, directory.get("newAccount")));
        }
        HttpResponse response = postJws(directory, directory.get("newAccount"), payload, account);
        String accountUri = response.location;
        if (StringUtils.isBlank(accountUri)) {
            throw new AcmeException("ACME newAccount returned no account URL (Location header).");
        }
        Account registered = new Account(keyPair.getPrivate(), accountUri, keyType);
        saveAccountSecret(existing, keyPair, accountUri, directoryUrl, keyType);
        log.info("ACME account registered: kid={}, ca={}, keyType={}.", accountUri, ca, keyType);
        return registered;
    }

    /**
     * Build the RFC 8555 section 7.3.4 externalAccountBinding JWS for a CA that requires EAB. The inner JWS uses
     * HS256 with the base64url-decoded eabHmac as the MAC key, the eabKid as kid, the newAccount URL as url, and
     * the account public JWK as the payload. Throws when the CA requires EAB but the credentials are missing.
     */
    private Map<String, Object> externalAccountBinding(String ca, Account account, String newAccountUrl) {
        Map<String, Object> state = acmeStateService.readState();
        String eabKid = AcmeStateService.eabKid(state);
        String eabHmac = AcmeStateService.eabHmac(state);
        if (StringUtils.isBlank(eabKid) || StringUtils.isBlank(eabHmac)) {
            throw new AcmeException("CA " + ca + " requires External Account Binding (EAB); configure eabKid and "
                + "eabHmac in the ACME setup first.");
        }
        Map<String, Object> protectedHeader = new LinkedHashMap<>();
        protectedHeader.put("alg", "HS256");
        protectedHeader.put("kid", eabKid);
        protectedHeader.put("url", newAccountUrl);
        String protectedB64 = CertificateUtil.base64UrlEncode(toJsonBytes(protectedHeader));
        String payloadB64 = CertificateUtil.base64UrlEncode(toJsonBytes(account.jwk()));
        byte[] macKey;
        try {
            macKey = Base64.getUrlDecoder().decode(eabHmac);
        } catch (IllegalArgumentException e) {
            throw new AcmeException("eabHmac is not valid base64url: " + e.getMessage(), e);
        }
        byte[] signature;
        try {
            Mac mac = Mac.getInstance("HmacSHA256");
            mac.init(new SecretKeySpec(macKey, "HmacSHA256"));
            signature = mac.doFinal((protectedB64 + "." + payloadB64).getBytes(StandardCharsets.US_ASCII));
        } catch (Exception e) {
            throw new AcmeException("Failed to compute the EAB JWS signature: " + e.getMessage(), e);
        }
        Map<String, Object> binding = new LinkedHashMap<>();
        binding.put("protected", protectedB64);
        binding.put("payload", payloadB64);
        binding.put("signature", CertificateUtil.base64UrlEncode(signature));
        return binding;
    }

    private V1Secret readAccountSecret() {
        try {
            return kubernetesClientService.readSecret(accountSecretName);
        } catch (ApiException e) {
            throw new AcmeException("Failed to read ACME account Secret " + accountSecretName + ": HTTP "
                + e.getCode() + " " + e.getMessage(), e);
        }
    }

    private void saveAccountSecret(V1Secret existing, KeyPair keyPair, String accountUri, String directoryUrl,
        String keyType) {
        String keyPem;
        try {
            keyPem = CertificateUtil.toPem(CertificateUtil.PRIVATE_KEY_PEM_TYPE, keyPair.getPrivate().getEncoded());
        } catch (IOException e) {
            throw new AcmeException("Failed to encode the ACME account key: " + e.getMessage(), e);
        }
        Map<String, byte[]> data = new HashMap<>();
        data.put(ACCOUNT_KEY_FIELD, keyPem.getBytes(StandardCharsets.UTF_8));
        data.put(ACCOUNT_URI_FIELD, accountUri.getBytes(StandardCharsets.UTF_8));
        data.put(ACCOUNT_CA_FIELD, directoryUrl.getBytes(StandardCharsets.UTF_8));
        data.put(ACCOUNT_KEY_TYPE_FIELD, keyType.getBytes(StandardCharsets.UTF_8));
        V1Secret secret = new V1Secret();
        V1ObjectMeta metadata = new V1ObjectMeta();
        metadata.setName(accountSecretName);
        if (existing != null && existing.getMetadata() != null) {
            metadata.setResourceVersion(existing.getMetadata().getResourceVersion());
        }
        secret.setMetadata(metadata);
        secret.setType("Opaque");
        secret.setData(data);
        try {
            if (existing == null) {
                kubernetesClientService.createSecret(secret);
            } else {
                kubernetesClientService.replaceSecret(secret);
            }
        } catch (ApiException e) {
            throw new AcmeException("Failed to save ACME account Secret " + accountSecretName + ": HTTP "
                + e.getCode() + " " + e.getMessage(), e);
        }
    }

    private static String secretValue(V1Secret secret, String field) {
        byte[] value = secret.getData() != null ? secret.getData().get(field) : null;
        return value != null ? StringUtils.trimToNull(new String(value, StandardCharsets.UTF_8)) : null;
    }

    private static PrivateKey parsePrivateKeyPem(String pem, String keyType) {
        try (PemReader reader = new PemReader(new StringReader(pem))) {
            PemObject object = reader.readPemObject();
            if (object == null) {
                throw new AcmeException("ACME account key PEM is empty.");
            }
            if (isEcKeyType(keyType)) {
                // EC account keys are stored as PKCS#8 PEM.
                return KeyFactory.getInstance("EC").generatePrivate(new PKCS8EncodedKeySpec(object.getContent()));
            }
            KeyFactory factory = KeyFactory.getInstance("RSA");
            if (CertificateUtil.RSA_PRIVATE_KEY_PEM_TYPE.equals(object.getType())) {
                RSAPrivateKey rsa = RSAPrivateKey.getInstance(object.getContent());
                RSAPrivateCrtKeySpec spec = new RSAPrivateCrtKeySpec(rsa.getModulus(), rsa.getPublicExponent(),
                    rsa.getPrivateExponent(), rsa.getPrime1(), rsa.getPrime2(), rsa.getExponent1(),
                    rsa.getExponent2(), rsa.getCoefficient());
                return factory.generatePrivate(spec);
            }
            return factory.generatePrivate(new PKCS8EncodedKeySpec(object.getContent()));
        } catch (AcmeException e) {
            throw e;
        } catch (Exception e) {
            throw new AcmeException("Failed to parse the ACME account key: " + e.getMessage(), e);
        }
    }

    // ---------------------------------------------------------------------
    // ACME protocol plumbing
    // ---------------------------------------------------------------------

    private static String directoryUrl(String ca) {
        CaInfo info = CA_REGISTRY.get(ca);
        if (info == null) {
            info = CA_REGISTRY.get(AcmeStateService.DEFAULT_CA);
        }
        return info.directoryUrl;
    }

    private Map<String, String> getDirectory(String ca) {
        String url = directoryUrl(ca);
        Map<String, String> cached = directoryCache.get(url);
        if (cached != null) {
            return cached;
        }
        HttpResponse response;
        try {
            response = httpGet(url);
        } catch (IOException e) {
            throw new AcmeException("Failed to load the ACME directory " + url + ": " + e.getMessage(), e);
        }
        if (response.status != HttpURLConnection.HTTP_OK) {
            throw new AcmeException("ACME directory " + url + " returned HTTP " + response.status + ".");
        }
        Map<String, Object> body = parseJsonObject(response.body);
        if (body == null) {
            throw new AcmeException("ACME directory " + url + " returned a non-JSON response.");
        }
        Map<String, String> directory = new HashMap<>();
        for (String field : new String[] {"newNonce", "newAccount", "newOrder"}) {
            String value = stringValue(body.get(field));
            if (value == null) {
                throw new AcmeException("ACME directory " + url + " is missing the " + field + " URL.");
            }
            directory.put(field, value);
        }
        directoryCache.put(url, directory);
        log.info("ACME directory loaded: {}.", url);
        return directory;
    }

    private String takeNonce(Map<String, String> directory) {
        String nonce = cachedNonce;
        if (nonce != null) {
            cachedNonce = null;
            return nonce;
        }
        return freshNonce(directory);
    }

    private String freshNonce(Map<String, String> directory) {
        try {
            HttpResponse response = httpHead(directory.get("newNonce"));
            if (StringUtils.isBlank(response.nonce)) {
                throw new AcmeException("ACME newNonce returned no Replay-Nonce header.");
            }
            return response.nonce;
        } catch (IOException e) {
            throw new AcmeException("Failed to fetch an ACME nonce: " + e.getMessage(), e);
        }
    }

    /**
     * POST a JWS (RS256 for RSA accounts, ES256/ES384 for EC accounts) to an ACME endpoint. A null payload
     * means POST-as-GET (empty string payload). Retries once on badNonce. Caches the Replay-Nonce of every
     * response.
     */
    private HttpResponse postJws(Map<String, String> directory, String url, Object payload, Account account) {
        for (int attempt = 0;; attempt++) {
            String nonce = attempt == 0 ? takeNonce(directory) : freshNonce(directory);
            Map<String, Object> protectedHeader = new LinkedHashMap<>();
            protectedHeader.put("alg", account.alg);
            if (account.accountUri != null) {
                protectedHeader.put("kid", account.accountUri);
            } else {
                protectedHeader.put("jwk", account.jwk());
            }
            protectedHeader.put("nonce", nonce);
            protectedHeader.put("url", url);
            String protectedB64 = CertificateUtil.base64UrlEncode(toJsonBytes(protectedHeader));
            String payloadB64 = payload == null ? "" : CertificateUtil.base64UrlEncode(toJsonBytes(payload));
            String signingInput = protectedB64 + "." + payloadB64;
            byte[] signature = sign(account, signingInput.getBytes(StandardCharsets.US_ASCII));
            Map<String, Object> body = new LinkedHashMap<>();
            body.put("protected", protectedB64);
            body.put("payload", payloadB64);
            body.put("signature", CertificateUtil.base64UrlEncode(signature));
            HttpResponse response;
            try {
                response = httpPost(url, new String(toJsonBytes(body), StandardCharsets.UTF_8),
                    "application/jose+json");
            } catch (IOException e) {
                throw new AcmeException("Failed to call ACME endpoint " + url + ": " + e.getMessage(), e);
            }
            if (StringUtils.isNotBlank(response.nonce)) {
                cachedNonce = response.nonce;
            }
            if (response.status == HttpURLConnection.HTTP_BAD_REQUEST && isBadNonce(response.body) && attempt == 0) {
                log.warn("ACME badNonce from {}; retrying with a fresh nonce.", url);
                continue;
            }
            if (response.status != HttpURLConnection.HTTP_OK && response.status != HttpURLConnection.HTTP_CREATED
                && response.status != HttpURLConnection.HTTP_ACCEPTED) {
                throw acmeError(url, response);
            }
            return response;
        }
    }

    private Map<String, Object> getJson(Map<String, String> directory, String url, Account account) {
        HttpResponse response = postJws(directory, url, null, account);
        Map<String, Object> body = parseJsonObject(response.body);
        if (body == null) {
            throw new AcmeException("ACME POST-as-GET " + url + " returned a non-JSON response.");
        }
        return body;
    }

    private void pollChallenge(Map<String, String> directory, String challengeUrl, Account account) {
        long deadline = System.currentTimeMillis() + POLL_TIMEOUT_MILLIS;
        while (true) {
            Map<String, Object> challenge = getJson(directory, challengeUrl, account);
            String status = stringValue(challenge.get("status"));
            if ("valid".equals(status)) {
                log.info("ACME challenge valid: {}.", challengeUrl);
                return;
            }
            if ("invalid".equals(status)) {
                throw new AcmeException("DNS-01 challenge became invalid: " + errorDetail(challenge));
            }
            if (System.currentTimeMillis() >= deadline) {
                throw new AcmeException("Timed out after " + POLL_TIMEOUT_MILLIS / 1000
                    + "s waiting for the DNS-01 challenge (status=" + status + ").");
            }
            sleep();
        }
    }

    private Map<String, Object> pollOrder(Map<String, String> directory, String orderUrl, Account account) {
        long deadline = System.currentTimeMillis() + POLL_TIMEOUT_MILLIS;
        while (true) {
            Map<String, Object> order = getJson(directory, orderUrl, account);
            String status = stringValue(order.get("status"));
            if ("valid".equals(status) && StringUtils.isNotBlank(stringValue(order.get("certificate")))) {
                log.info("ACME order valid: {}.", orderUrl);
                return order;
            }
            if ("invalid".equals(status)) {
                throw new AcmeException("ACME order became invalid: " + errorDetail(order));
            }
            if (System.currentTimeMillis() >= deadline) {
                throw new AcmeException("Timed out after " + POLL_TIMEOUT_MILLIS / 1000
                    + "s waiting for the ACME order (status=" + status + ").");
            }
            sleep();
        }
    }

    private static void sleep() {
        try {
            Thread.sleep(POLL_INTERVAL_MILLIS);
        } catch (InterruptedException e) {
            Thread.currentThread().interrupt();
            throw new AcmeException("ACME polling interrupted.");
        }
    }

    private static byte[] sign(Account account, byte[] data) {
        try {
            Signature signature = Signature.getInstance(signatureAlgorithm(account.keyType));
            signature.initSign(account.privateKey);
            signature.update(data);
            byte[] signed = signature.sign();
            if (isEcKeyType(account.keyType)) {
                // JWS ES256/ES384 require raw R||S, while JCA ECDSA produces ASN.1 DER.
                return ecdsaDerToRaw(signed, ecCoordinateBytes(account.keyType));
            }
            return signed;
        } catch (Exception e) {
            throw new AcmeException("Failed to sign the ACME JWS: " + e.getMessage(), e);
        }
    }

    /**
     * Convert an ASN.1 DER ECDSA signature (a SEQUENCE of two INTEGERs, as produced by JCA SHA256withECDSA /
     * SHA384withECDSA) into the raw R||S form required by JWS ES256/ES384: two unsigned big-endian integers
     * of the curve coordinate length (32 bytes for P-256, 48 bytes for P-384).
     */
    private static byte[] ecdsaDerToRaw(byte[] der, int coordinateBytes) {
        ASN1Sequence sequence = ASN1Sequence.getInstance(der);
        BigInteger r = ASN1Integer.getInstance(sequence.getObjectAt(0)).getValue();
        BigInteger s = ASN1Integer.getInstance(sequence.getObjectAt(1)).getValue();
        byte[] rBytes = unsignedBytes(r, coordinateBytes);
        byte[] sBytes = unsignedBytes(s, coordinateBytes);
        byte[] raw = new byte[coordinateBytes * 2];
        System.arraycopy(rBytes, 0, raw, 0, coordinateBytes);
        System.arraycopy(sBytes, 0, raw, coordinateBytes, coordinateBytes);
        return raw;
    }

    /**
     * Generate an account/certificate key pair for the given key type: RSA-2048/RSA-4096 -&gt; RSA 2048/4096,
     * ECC-P256/ECC-P384 -&gt; EC secp256r1/secp384r1.
     */
    private static KeyPair generateKeyPair(String keyType) throws Exception {
        if (isEcKeyType(keyType)) {
            KeyPairGenerator generator = KeyPairGenerator.getInstance("EC");
            generator.initialize(new ECGenParameterSpec(ecCurveName(keyType)), new SecureRandom());
            return generator.generateKeyPair();
        }
        return CertificateUtil.generateRsaKeyPair(rsaKeySize(keyType));
    }

    /**
     * Whether the key type is an EC curve (ECC-P256/ECC-P384) rather than RSA.
     */
    private static boolean isEcKeyType(String keyType) {
        return AcmeStateService.KEY_TYPE_ECC_P256.equals(keyType) || AcmeStateService.KEY_TYPE_ECC_P384.equals(keyType);
    }

    /**
     * The RSA key size in bits for an RSA key type: 2048 (RSA-2048) or 4096 (RSA-4096).
     */
    private static int rsaKeySize(String keyType) {
        return AcmeStateService.KEY_TYPE_RSA_4096.equals(keyType) ? RSA_KEY_SIZE_4096 : RSA_KEY_SIZE_2048;
    }

    /**
     * The JCA named curve for an EC key type: secp256r1 (ECC-P256) or secp384r1 (ECC-P384).
     */
    private static String ecCurveName(String keyType) {
        return AcmeStateService.KEY_TYPE_ECC_P384.equals(keyType) ? "secp384r1" : "secp256r1";
    }

    /**
     * The JWK crv value for an EC key type: P-256 (ECC-P256) or P-384 (ECC-P384).
     */
    private static String ecJwkCurve(String keyType) {
        return AcmeStateService.KEY_TYPE_ECC_P384.equals(keyType) ? "P-384" : "P-256";
    }

    /**
     * The unsigned coordinate/signature half length in bytes for an EC key type: 32 (P-256) or 48 (P-384).
     */
    private static int ecCoordinateBytes(String keyType) {
        return AcmeStateService.KEY_TYPE_ECC_P384.equals(keyType) ? EC_P384_COORDINATE_BYTES : EC_P256_COORDINATE_BYTES;
    }

    /**
     * The JWS algorithm for the key type: RS256 (RSA-2048/RSA-4096), ES256 (ECC-P256) or ES384 (ECC-P384).
     */
    private static String jwsAlgorithm(String keyType) {
        if (AcmeStateService.KEY_TYPE_ECC_P384.equals(keyType)) {
            return "ES384";
        }
        return isEcKeyType(keyType) ? "ES256" : "RS256";
    }

    /**
     * The JCA signature algorithm for the key type: SHA256withRSA (RSA), SHA256withECDSA (ECC-P256) or
     * SHA384withECDSA (ECC-P384).
     */
    private static String signatureAlgorithm(String keyType) {
        if (AcmeStateService.KEY_TYPE_ECC_P384.equals(keyType)) {
            return "SHA384withECDSA";
        }
        return isEcKeyType(keyType) ? "SHA256withECDSA" : "SHA256withRSA";
    }

    /**
     * Build a PKCS#10 CSR with BouncyCastle: CN = primary domain, SAN = all requested domains (wildcards
     * included), signed per keyType (SHA256withRSA / SHA256withECDSA / SHA384withECDSA). Returns DER bytes.
     */
    private static byte[] buildCsr(List<String> domains, KeyPair keyPair, String keyType) {
        try {
            String cn = null;
            for (String domain : domains) {
                if (!domain.startsWith("*.")) {
                    cn = domain;
                    break;
                }
            }
            if (cn == null) {
                cn = AcmeStateService.primaryDomain(domains.get(0));
            }
            JcaPKCS10CertificationRequestBuilder builder =
                new JcaPKCS10CertificationRequestBuilder(new X500Principal("CN=" + cn), keyPair.getPublic());
            GeneralName[] names = new GeneralName[domains.size()];
            for (int i = 0; i < domains.size(); i++) {
                names[i] = new GeneralName(GeneralName.dNSName, domains.get(i));
            }
            ExtensionsGenerator extensions = new ExtensionsGenerator();
            extensions.addExtension(Extension.subjectAlternativeName, false, new GeneralNames(names));
            builder.addAttribute(PKCSObjectIdentifiers.pkcs_9_at_extensionRequest, extensions.generate());
            ContentSigner signer = new JcaContentSignerBuilder(signatureAlgorithm(keyType)).build(keyPair.getPrivate());
            PKCS10CertificationRequest csr = builder.build(signer);
            return csr.getEncoded();
        } catch (Exception e) {
            throw new AcmeException("Failed to build the ACME CSR: " + e.getMessage(), e);
        }
    }

    // ---------------------------------------------------------------------
    // HTTP helpers
    // ---------------------------------------------------------------------

    private static HttpResponse httpGet(String url) throws IOException {
        HttpURLConnection connection = (HttpURLConnection)new URL(url).openConnection();
        try {
            connection.setRequestMethod("GET");
            connection.setConnectTimeout(HTTP_TIMEOUT_MILLIS);
            connection.setReadTimeout(HTTP_TIMEOUT_MILLIS);
            connection.setRequestProperty("Accept", "application/json");
            connection.setRequestProperty("User-Agent", USER_AGENT);
            return readResponse(connection);
        } finally {
            connection.disconnect();
        }
    }

    private static HttpResponse httpHead(String url) throws IOException {
        HttpURLConnection connection = (HttpURLConnection)new URL(url).openConnection();
        try {
            connection.setRequestMethod("HEAD");
            connection.setConnectTimeout(HTTP_TIMEOUT_MILLIS);
            connection.setReadTimeout(HTTP_TIMEOUT_MILLIS);
            connection.setRequestProperty("User-Agent", USER_AGENT);
            return readResponse(connection);
        } finally {
            connection.disconnect();
        }
    }

    private static HttpResponse httpPost(String url, String body, String contentType) throws IOException {
        HttpURLConnection connection = (HttpURLConnection)new URL(url).openConnection();
        try {
            connection.setRequestMethod("POST");
            connection.setConnectTimeout(HTTP_TIMEOUT_MILLIS);
            connection.setReadTimeout(HTTP_TIMEOUT_MILLIS);
            connection.setDoOutput(true);
            connection.setRequestProperty("Content-Type", contentType);
            connection.setRequestProperty("Accept", "application/json, application/problem+json");
            connection.setRequestProperty("User-Agent", USER_AGENT);
            try (OutputStream out = connection.getOutputStream()) {
                out.write(body.getBytes(StandardCharsets.UTF_8));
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
        String body = readStream(stream);
        return new HttpResponse(status, body, connection.getHeaderField("Location"),
            connection.getHeaderField("Replay-Nonce"));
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
    // JSON / JWK helpers
    // ---------------------------------------------------------------------

    private static byte[] toJsonBytes(Object value) {
        try {
            return JSON_MAPPER.writeValueAsBytes(value);
        } catch (JsonProcessingException e) {
            throw new AcmeException("Failed to serialize ACME JSON: " + e.getMessage(), e);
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

    private static List<String> stringList(Object value) {
        List<String> result = new ArrayList<>();
        if (value instanceof List) {
            for (Object item : (List<?>)value) {
                if (item instanceof String && StringUtils.isNotBlank((String)item)) {
                    result.add((String)item);
                }
            }
        }
        return result;
    }

    private static String identifierValue(Map<String, Object> authorization) {
        Object identifier = authorization.get("identifier");
        if (identifier instanceof Map) {
            String value = stringValue(((Map<?, ?>)identifier).get("value"));
            if (value != null) {
                return value;
            }
        }
        return "unknown";
    }

    private static boolean isBadNonce(String body) {
        Map<String, Object> problem = parseJsonObject(body);
        return problem != null && BAD_NONCE_TYPE.equals(stringValue(problem.get("type")));
    }

    private static AcmeException acmeError(String url, HttpResponse response) {
        Map<String, Object> problem = parseJsonObject(response.body);
        String detail = problem != null ? stringValue(problem.get("detail")) : null;
        String type = problem != null ? stringValue(problem.get("type")) : null;
        StringBuilder message = new StringBuilder("ACME ").append(url).append(" returned HTTP ")
            .append(response.status);
        if (detail != null) {
            message.append(": ").append(detail);
        } else if (StringUtils.isNotBlank(response.body)) {
            message.append(": ").append(StringUtils.abbreviate(response.body, 300));
        }
        if (type != null) {
            message.append(" (").append(type).append(')');
        }
        return new AcmeException(message.toString());
    }

    private static String errorDetail(Map<String, Object> object) {
        Object error = object.get("error");
        if (error instanceof Map) {
            Map<?, ?> problem = (Map<?, ?>)error;
            String detail = stringValue(problem.get("detail"));
            String type = stringValue(problem.get("type"));
            if (detail != null) {
                return detail + (type != null ? " (" + type + ")" : "");
            }
        }
        return "no error detail provided";
    }

    private static String stringValue(Object value) {
        return value != null ? StringUtils.trimToNull(String.valueOf(value)) : null;
    }

    /**
     * Unsigned big-endian bytes of a BigInteger, left-padded to fixedLength when positive (0 = minimal).
     */
    private static byte[] unsignedBytes(BigInteger value, int fixedLength) {
        byte[] bytes = value.toByteArray();
        if (bytes.length > 1 && bytes[0] == 0) {
            bytes = Arrays.copyOfRange(bytes, 1, bytes.length);
        }
        if (fixedLength <= 0 || bytes.length == fixedLength) {
            return bytes;
        }
        if (bytes.length > fixedLength) {
            return Arrays.copyOfRange(bytes, bytes.length - fixedLength, bytes.length);
        }
        byte[] padded = new byte[fixedLength];
        System.arraycopy(bytes, 0, padded, fixedLength - bytes.length, bytes.length);
        return padded;
    }

    // ---------------------------------------------------------------------
    // Inner types
    // ---------------------------------------------------------------------

    /**
     * A supported CA: its ACME directory URL, whether it requires External Account Binding, and a display label.
     */
    private static final class CaInfo {

        private final String directoryUrl;
        private final boolean requiresEab;
        private final String label;

        private CaInfo(String directoryUrl, boolean requiresEab, String label) {
            this.directoryUrl = directoryUrl;
            this.requiresEab = requiresEab;
            this.label = label;
        }
    }

    /**
     * An ACME account: RSA or EC private key per keyType, the matching JWS algorithm (RS256/ES256/ES384),
     * account URI (kid) and the JWK thumbprint used by dns-01.
     */
    private static final class Account {

        private final PrivateKey privateKey;
        private final String accountUri;
        private final String keyType;
        private final String alg;
        private final String e;
        private final String n;
        private final String crv;
        private final String x;
        private final String y;
        private final String thumbprint;

        private Account(PrivateKey privateKey, String accountUri, String keyType) {
            this.privateKey = privateKey;
            this.accountUri = accountUri;
            this.keyType = keyType;
            this.alg = jwsAlgorithm(keyType);
            try {
                String canonicalJwk;
                if (isEcKeyType(keyType)) {
                    ECPrivateKey ecKey = (ECPrivateKey)privateKey;
                    int coordinateBytes = ecCoordinateBytes(keyType);
                    if (ecKey.getParams().getOrder().bitLength() != coordinateBytes * 8) {
                        throw new AcmeException("The ACME account key does not match key type " + keyType + ".");
                    }
                    // Derive the public point W = s*G on the named curve.
                    ECNamedCurveParameterSpec spec = ECNamedCurveTable.getParameterSpec(ecCurveName(keyType));
                    ECPoint w = spec.getG().multiply(ecKey.getS()).normalize();
                    this.crv = ecJwkCurve(keyType);
                    this.x = CertificateUtil
                        .base64UrlEncode(unsignedBytes(w.getAffineXCoord().toBigInteger(), coordinateBytes));
                    this.y = CertificateUtil
                        .base64UrlEncode(unsignedBytes(w.getAffineYCoord().toBigInteger(), coordinateBytes));
                    this.e = null;
                    this.n = null;
                    canonicalJwk = "{\"crv\":\"" + crv + "\",\"kty\":\"EC\",\"x\":\"" + x + "\",\"y\":\"" + y + "\"}";
                } else {
                    RSAPrivateCrtKey crt = (RSAPrivateCrtKey)privateKey;
                    KeyFactory factory = KeyFactory.getInstance("RSA");
                    RSAPublicKey publicKey = (RSAPublicKey)factory
                        .generatePublic(new RSAPublicKeySpec(crt.getModulus(), crt.getPublicExponent()));
                    this.e = CertificateUtil.base64UrlEncode(unsignedBytes(publicKey.getPublicExponent(), 0));
                    this.n = CertificateUtil
                        .base64UrlEncode(unsignedBytes(publicKey.getModulus(), rsaKeySize(keyType) / 8));
                    this.crv = null;
                    this.x = null;
                    this.y = null;
                    canonicalJwk = "{\"e\":\"" + e + "\",\"kty\":\"RSA\",\"n\":\"" + n + "\"}";
                }
                this.thumbprint = CertificateUtil
                    .base64UrlEncode(CertificateUtil.sha256(canonicalJwk.getBytes(StandardCharsets.UTF_8)));
            } catch (Exception ex) {
                throw new AcmeException("Failed to derive the ACME account JWK: " + ex.getMessage(), ex);
            }
        }

        private Map<String, Object> jwk() {
            Map<String, Object> jwk = new LinkedHashMap<>();
            if (isEcKeyType(keyType)) {
                jwk.put("crv", crv);
                jwk.put("kty", "EC");
                jwk.put("x", x);
                jwk.put("y", y);
            } else {
                jwk.put("e", e);
                jwk.put("kty", "RSA");
                jwk.put("n", n);
            }
            return jwk;
        }
    }

    private static final class Challenge {

        private final String identifier;
        private final String url;
        private final String txt;
        private final String status;

        private Challenge(String identifier, String url, String txt, String status) {
            this.identifier = identifier;
            this.url = url;
            this.txt = txt;
            this.status = status;
        }
    }

    private static final class HttpResponse {

        private final int status;
        private final String body;
        private final String location;
        private final String nonce;

        private HttpResponse(int status, String body, String location, String nonce) {
            this.status = status;
            this.body = body;
            this.location = location;
            this.nonce = nonce;
        }
    }

    /**
     * Raised when the ACME server rejects a request or the flow cannot complete; carries the CA problem detail
     * when available.
     */
    public static class AcmeException extends RuntimeException {

        private static final long serialVersionUID = 1L;

        public AcmeException(String message) {
            super(message);
        }

        public AcmeException(String message, Throwable cause) {
            super(message, cause);
        }
    }
}
