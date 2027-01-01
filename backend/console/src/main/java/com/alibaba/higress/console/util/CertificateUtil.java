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
package com.alibaba.higress.console.util;

import java.io.ByteArrayInputStream;
import java.io.IOException;
import java.io.StringWriter;
import java.math.BigInteger;
import java.nio.charset.StandardCharsets;
import java.security.KeyPair;
import java.security.KeyPairGenerator;
import java.security.MessageDigest;
import java.security.PublicKey;
import java.security.SecureRandom;
import java.security.cert.CertificateFactory;
import java.security.cert.X509Certificate;
import java.security.interfaces.ECPublicKey;
import java.security.interfaces.RSAPublicKey;
import java.text.ParseException;
import java.text.SimpleDateFormat;
import java.time.Instant;
import java.time.LocalDateTime;
import java.time.OffsetDateTime;
import java.time.ZoneId;
import java.time.format.DateTimeFormatter;
import java.time.format.DateTimeParseException;
import java.util.ArrayList;
import java.util.Base64;
import java.util.Collection;
import java.util.Collections;
import java.util.Date;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Set;

import javax.naming.ldap.LdapName;
import javax.naming.ldap.Rdn;
import javax.security.auth.x500.X500Principal;

import org.apache.commons.lang3.StringUtils;
import org.bouncycastle.asn1.ASN1Encodable;
import org.bouncycastle.asn1.DERSequence;
import org.bouncycastle.asn1.x509.BasicConstraints;
import org.bouncycastle.asn1.x509.ExtendedKeyUsage;
import org.bouncycastle.asn1.x509.Extension;
import org.bouncycastle.asn1.x509.GeneralName;
import org.bouncycastle.asn1.x509.KeyPurposeId;
import org.bouncycastle.asn1.x509.KeyUsage;
import org.bouncycastle.cert.X509CertificateHolder;
import org.bouncycastle.cert.X509v3CertificateBuilder;
import org.bouncycastle.cert.jcajce.JcaX509v3CertificateBuilder;
import org.bouncycastle.operator.ContentSigner;
import org.bouncycastle.operator.OperatorException;
import org.bouncycastle.operator.jcajce.JcaContentSignerBuilder;
import org.bouncycastle.util.io.pem.PemObject;
import org.bouncycastle.util.io.pem.PemWriter;

import com.fasterxml.jackson.databind.ObjectMapper;

import lombok.extern.slf4j.Slf4j;

@Slf4j
public class CertificateUtil {

    public static final String RSA_PRIVATE_KEY_PEM_TYPE = "RSA PRIVATE KEY";
    public static final String CERTIFICATE_PEM_TYPE = "CERTIFICATE";
    public static final String PRIVATE_KEY_PEM_TYPE = "PRIVATE KEY";

    private static final ObjectMapper JSON_MAPPER = new ObjectMapper();
    /** Epoch values below this threshold are seconds, above are milliseconds. */
    private static final long EPOCH_SECONDS_THRESHOLD = 100000000000L;
    private static final DateTimeFormatter NOT_AFTER_FORMATTER =
        DateTimeFormatter.ofPattern("yyyy-MM-dd'T'HH:mm:ss'Z'").withZone(ZoneId.of("UTC"));

    public static KeyPair generateRsaKeyPair(int keySize) throws Exception {
        KeyPairGenerator keyPairGenerator = KeyPairGenerator.getInstance("RSA");
        keyPairGenerator.initialize(keySize, new SecureRandom());
        return keyPairGenerator.generateKeyPair();
    }

    public static X509CertificateHolder generateSelfSignedCertificate(KeyPair keyPair, String host, long durationInMs)
        throws OperatorException, IOException {
        X500Principal subject = new X500Principal("CN=" + host);

        long notBefore = System.currentTimeMillis();
        long notAfter = notBefore + durationInMs;

        ASN1Encodable[] encodableAltNames = new ASN1Encodable[] {new GeneralName(GeneralName.dNSName, host)};
        KeyPurposeId[] purposes = new KeyPurposeId[] {KeyPurposeId.id_kp_serverAuth, KeyPurposeId.id_kp_clientAuth};

        X509v3CertificateBuilder certBuilder = new JcaX509v3CertificateBuilder(subject, BigInteger.ONE,
            new Date(notBefore), new Date(notAfter), subject, keyPair.getPublic());

        certBuilder.addExtension(Extension.basicConstraints, true, new BasicConstraints(false));
        certBuilder.addExtension(Extension.keyUsage, true,
            new KeyUsage(KeyUsage.digitalSignature + KeyUsage.keyEncipherment));
        certBuilder.addExtension(Extension.extendedKeyUsage, false, new ExtendedKeyUsage(purposes));
        certBuilder.addExtension(Extension.subjectAlternativeName, false, new DERSequence(encodableAltNames));

        final ContentSigner signer = new JcaContentSignerBuilder("SHA256withRSA").build(keyPair.getPrivate());
        return certBuilder.build(signer);
    }

    public static String toPem(String type, byte[] content) throws IOException {
        PemObject pemObject = new PemObject(type, content);
        StringWriter stringWriter = new StringWriter();
        try (PemWriter pemWriter = new PemWriter(stringWriter)) {
            pemWriter.writeObject(pemObject);
        }
        return stringWriter.toString();
    }

    /**
     * Parse the first certificate of a PEM chain; returns null when the content is blank or invalid.
     */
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
     * Extract the issuer (CA) display name of a certificate: the organization (O) of the issuer DN, falling
     * back to its common name (CN), e.g. "Let's Encrypt" for a certificate issued by R3. Returns null when
     * the issuer cannot be parsed.
     */
    public static String extractIssuer(X509Certificate certificate) {
        if (certificate == null) {
            return null;
        }
        try {
            LdapName issuer = new LdapName(certificate.getIssuerX500Principal().getName());
            String organization = null;
            String commonName = null;
            for (Rdn rdn : issuer.getRdns()) {
                if (rdn.getValue() == null) {
                    continue;
                }
                String value = rdn.getValue().toString();
                if ("O".equalsIgnoreCase(rdn.getType()) && organization == null) {
                    organization = value;
                } else if ("CN".equalsIgnoreCase(rdn.getType()) && commonName == null) {
                    commonName = value;
                }
            }
            return StringUtils.isNotBlank(organization) ? organization : StringUtils.trimToNull(commonName);
        } catch (Exception e) {
            log.debug("Failed to parse certificate issuer: {}", e.getMessage());
            return null;
        }
    }

    /**
     * Describe the public key algorithm and size of a certificate: RSA-2048/RSA-4096 for RSA keys of those
     * sizes, ECC-P256/ECC-P384 for EC keys on the P-256/P-384 curves, and the plain algorithm name for any
     * other key. Returns null when the public key cannot be read.
     */
    public static String extractKeyType(X509Certificate certificate) {
        if (certificate == null) {
            return null;
        }
        try {
            PublicKey publicKey = certificate.getPublicKey();
            if (publicKey == null) {
                return null;
            }
            String algorithm = publicKey.getAlgorithm();
            if (publicKey instanceof RSAPublicKey) {
                int bits = ((RSAPublicKey)publicKey).getModulus().bitLength();
                if (bits == 2048 || bits == 4096) {
                    return "RSA-" + bits;
                }
                return algorithm;
            }
            if (publicKey instanceof ECPublicKey) {
                ECPublicKey ecPublicKey = (ECPublicKey)publicKey;
                if (ecPublicKey.getParams() != null && ecPublicKey.getParams().getCurve() != null) {
                    int fieldSize = ecPublicKey.getParams().getCurve().getField().getFieldSize();
                    if (fieldSize == 256) {
                        return "ECC-P256";
                    }
                    if (fieldSize == 384) {
                        return "ECC-P384";
                    }
                }
                return algorithm;
            }
            return algorithm;
        } catch (Exception e) {
            log.debug("Failed to read certificate public key: {}", e.getMessage());
            return null;
        }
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

    /**
     * Format a date as an ISO-8601 UTC instant, e.g. 2026-01-01T00:00:00Z; null stays null.
     */
    public static String formatNotAfter(Date date) {
        return date != null ? NOT_AFTER_FORMATTER.format(date.toInstant()) : null;
    }

    public static String base64UrlEncode(byte[] data) {
        return Base64.getUrlEncoder().withoutPadding().encodeToString(data);
    }

    public static byte[] sha256(byte[] data) {
        try {
            return MessageDigest.getInstance("SHA-256").digest(data);
        } catch (Exception e) {
            // SHA-256 is guaranteed by the JCA specification.
            throw new IllegalStateException("SHA-256 is not available.", e);
        }
    }
}
