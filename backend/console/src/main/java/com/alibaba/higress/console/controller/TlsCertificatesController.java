/*
 * Copyright (c) 2022-2023 Alibaba Group Holding Ltd.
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

import javax.annotation.Resource;
import javax.validation.constraints.NotBlank;

import java.security.cert.X509Certificate;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;

import org.apache.commons.collections4.CollectionUtils;
import org.apache.commons.lang3.StringUtils;
import org.springdoc.api.annotations.ParameterObject;
import org.springframework.http.HttpStatus;
import org.springframework.http.ResponseEntity;
import org.springframework.validation.annotation.Validated;
import org.springframework.web.bind.annotation.DeleteMapping;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.PathVariable;
import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.PutMapping;
import org.springframework.web.bind.annotation.RequestBody;
import org.springframework.web.bind.annotation.RequestMapping;
import org.springframework.web.bind.annotation.RestController;

import com.alibaba.higress.console.controller.dto.PaginatedResponse;
import com.alibaba.higress.console.controller.dto.Response;
import com.alibaba.higress.console.controller.util.ControllerUtil;
import com.alibaba.higress.console.util.CertificateUtil;
import com.alibaba.higress.sdk.exception.ValidationException;
import com.alibaba.higress.sdk.model.CommonPageQuery;
import com.alibaba.higress.sdk.model.PaginatedResult;
import com.alibaba.higress.sdk.model.TlsCertificate;
import com.alibaba.higress.sdk.service.TlsCertificateService;

import io.swagger.v3.oas.annotations.Operation;
import io.swagger.v3.oas.annotations.responses.ApiResponse;
import io.swagger.v3.oas.annotations.responses.ApiResponses;
import io.swagger.v3.oas.annotations.tags.Tag;

@RestController("TlsCertificatesController")
@RequestMapping("/v1/tls-certificates")
@Validated
@Tag(name = "TLS Certificate APIs")
public class TlsCertificatesController {

    private TlsCertificateService tlsCertificateService;

    @Resource
    public void setTlsCertificateService(TlsCertificateService tlsCertificateService) {
        this.tlsCertificateService = tlsCertificateService;
    }

    @PostMapping("/suggest-name")
    @Operation(summary = "Suggest an auto-generated certificate name derived from the certificate domains (CN/SAN)")
    public ResponseEntity<Response<Map<String, Object>>> suggestName(@RequestBody Map<String, String> body) {
        String cert = body != null ? body.get("cert") : null;
        if (StringUtils.isBlank(cert)) {
            throw new ValidationException("cert is required.");
        }
        X509Certificate parsed = CertificateUtil.parsePem(cert);
        if (parsed == null) {
            throw new ValidationException("Invalid certificate PEM.");
        }
        List<String> domains = CertificateUtil.extractDomains(parsed);
        Map<String, Object> data = new LinkedHashMap<>();
        data.put("name", buildSuggestedName(domains));
        data.put("domains", domains);
        return ResponseEntity.ok(Response.success(data));
    }

    private static String buildSuggestedName(List<String> domains) {
        boolean wildcard = false;
        String main = null;
        if (CollectionUtils.isNotEmpty(domains)) {
            for (String d : domains) {
                if (StringUtils.isBlank(d)) {
                    continue;
                }
                if (d.startsWith("*.")) {
                    wildcard = true;
                }
                if (main == null) {
                    main = d.startsWith("*.") ? d.substring(2) : d;
                }
            }
        }
        if (StringUtils.isBlank(main)) {
            return "cert-" + System.currentTimeMillis();
        }
        String sanitized = main.toLowerCase(Locale.ROOT).replaceAll("[^a-z0-9.-]", "-").replace('.', '-');
        sanitized = sanitized.replaceAll("-{2,}", "-").replaceAll("^-|-$", "");
        return (wildcard ? "wildcard-" : "cert-") + sanitized;
    }

    @GetMapping
    @Operation(summary = "List TLS certificates")
    @ApiResponses(value = {@ApiResponse(responseCode = "200", description = "TLS certificates listed successfully"),
        @ApiResponse(responseCode = "500", description = "Internal server error")})
    public ResponseEntity<PaginatedResponse<TlsCertificate>> list(@ParameterObject CommonPageQuery query) {
        PaginatedResult<TlsCertificate> certificates = tlsCertificateService.list(query);
        if (CollectionUtils.isNotEmpty(certificates.getData())) {
            certificates.getData().forEach(certificate -> {
                fillCertificateMeta(certificate);
                stripSensitiveInfo(certificate);
            });
        }
        return ControllerUtil.buildResponseEntity(certificates);
    }

    @PostMapping
    @Operation(summary = "Add a new TLS certificate")
    @ApiResponses(value = {@ApiResponse(responseCode = "200", description = "TLS certificate added successfully"),
        @ApiResponse(responseCode = "400", description = "TLS certificate data is not valid"),
        @ApiResponse(responseCode = "409", description = "TLS certificate already existed with the same name."),
        @ApiResponse(responseCode = "500", description = "Internal server error")})
    public ResponseEntity<Response<TlsCertificate>> add(@RequestBody TlsCertificate certificate) {
        TlsCertificate newCertificate = tlsCertificateService.add(certificate);
        stripSensitiveInfo(newCertificate);
        return ControllerUtil.buildResponseEntity(newCertificate);
    }

    @GetMapping(value = "/{name}")
    @Operation(summary = "Get TLS certificate by name")
    @ApiResponses(value = {@ApiResponse(responseCode = "200", description = "TLS certificate found"),
        @ApiResponse(responseCode = "404", description = "TLS certificate not found"),
        @ApiResponse(responseCode = "500", description = "Internal server error")})
    public ResponseEntity<Response<TlsCertificate>> query(@PathVariable("name") @NotBlank String name) {
        TlsCertificate certificate = tlsCertificateService.query(name);
        stripSensitiveInfo(certificate);
        return ControllerUtil.buildResponseEntity(certificate);
    }

    @GetMapping("/{name}/content")
    @Operation(summary = "Get the raw PEM content (cert and key) of a TLS certificate for viewing; login required")
    @ApiResponses(value = {@ApiResponse(responseCode = "200", description = "TLS certificate content found"),
        @ApiResponse(responseCode = "401", description = "Login required"),
        @ApiResponse(responseCode = "404", description = "TLS certificate not found"),
        @ApiResponse(responseCode = "500", description = "Internal server error")})
    public ResponseEntity<Response<Map<String, Object>>> content(@PathVariable("name") @NotBlank String name) {
        TlsCertificate certificate = tlsCertificateService.query(name);
        if (certificate == null) {
            return ResponseEntity.status(HttpStatus.NOT_FOUND)
                .body(Response.failure("TLS certificate not found: " + name));
        }
        Map<String, Object> data = new LinkedHashMap<>();
        data.put("cert", certificate.getCert());
        data.put("key", certificate.getKey());
        return ResponseEntity.ok(Response.success(data));
    }

    @PutMapping("/{name}")
    @Operation(summary = "Update an existed TLS certificate")
    @ApiResponses(value = {@ApiResponse(responseCode = "200", description = "TLS certificate updated successfully"),
        @ApiResponse(responseCode = "400",
            description = "TLS certificate data is not valid or TLS certificate name in the URL doesn't match "
                + "the one in the body."),
        @ApiResponse(responseCode = "409", description = "TLS certificate already existed with the same name."),
        @ApiResponse(responseCode = "500", description = "Internal server error")})
    public ResponseEntity<Response<TlsCertificate>> put(@PathVariable("name") @NotBlank String certificateName,
        @RequestBody TlsCertificate certificate) {
        if (StringUtils.isNotEmpty(certificate.getName())) {
            certificate.setName(certificateName);
        } else if (!StringUtils.equals(certificateName, certificate.getName())) {
            throw new ValidationException("TlsCertificate name in the URL doesn't match the one in the body.");
        }
        TlsCertificate updatedCertificate = tlsCertificateService.update(certificate);
        stripSensitiveInfo(updatedCertificate);
        return ControllerUtil.buildResponseEntity(updatedCertificate);
    }

    @DeleteMapping("/{name}")
    @Operation(summary = "Delete a TLS certificate")
    @ApiResponses(value = {@ApiResponse(responseCode = "204", description = "TLS certificate deleted successfully"),
        @ApiResponse(responseCode = "500", description = "Internal server error")})
    public ResponseEntity<Response<TlsCertificate>> delete(@PathVariable("name") @NotBlank String name) {
        tlsCertificateService.delete(name);
        return ResponseEntity.noContent().build();
    }

    /**
     * Derive the issuer (CA) and public key type from the certificate PEM. Must run before
     * {@link #stripSensitiveInfo(TlsCertificate)} clears the PEM; parse failures leave both fields null.
     */
    private static void fillCertificateMeta(TlsCertificate certificate) {
        if (certificate == null) {
            return;
        }
        X509Certificate parsed = CertificateUtil.parsePem(certificate.getCert());
        if (parsed == null) {
            return;
        }
        certificate.setCa(CertificateUtil.extractIssuer(parsed));
        certificate.setKeyType(CertificateUtil.extractKeyType(parsed));
    }

    private static void stripSensitiveInfo(TlsCertificate certificate) {
        if (certificate == null) {
            return;
        }
        certificate.setCert(null);
        certificate.setKey(null);
    }
}
