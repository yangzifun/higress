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

import java.util.ArrayList;
import java.util.Collections;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.UUID;

import javax.annotation.Resource;

import org.apache.commons.lang3.StringUtils;
import org.springframework.stereotype.Service;

import com.alibaba.higress.sdk.exception.BusinessException;
import com.fasterxml.jackson.core.JsonProcessingException;
import com.fasterxml.jackson.databind.ObjectMapper;

import lombok.extern.slf4j.Slf4j;

/**
 * Persists the console-managed ACME setup (domains, CA, certd pipeline id, autoListen) as JSON in the console
 * ConfigMap via {@link ConfigService}, and builds/inspects the certd pipeline content schema around the
 * CertApply step.
 */
@Slf4j
@Service
public class AcmeStateService {

    public static final String CONFIG_KEY = "certd.acme";
    public static final String DEFAULT_CA = "letsencrypt";
    public static final String STAGING_CA = "letsencrypt_staging";
    public static final String PIPELINE_TITLE = "higress-console-acme";
    public static final String AUTO_RENEW_CRON = "0 0 3 * * *";
    public static final int DEFAULT_RENEW_DAYS = 30;
    private static final String CERT_APPLY_STEP_TYPE = "CertApply";
    private static final String CHALLENGE_TYPE_CNAME = "cname";
    // certd's stock schema titles are Chinese; Unicode escapes keep the source ASCII-only per checkstyle.
    /** Stage title: "zheng shu shen qing jie duan" (certificate application stage). */
    private static final String STAGE_TITLE = "\u8bc1\u4e66\u7533\u8bf7\u9636\u6bb5";
    /** Step title: "shen qing zheng shu" (apply for certificate). */
    private static final String STEP_TITLE = "\u7533\u8bf7\u8bc1\u4e66";
    /** Timer trigger title: "ding shi chu fa" (scheduled trigger). */
    private static final String TIMER_TRIGGER_TITLE = "\u5b9a\u65f6\u89e6\u53d1";
    private static final ObjectMapper JSON_MAPPER = new ObjectMapper();

    private ConfigService configService;

    @Resource
    public void setConfigService(ConfigService configService) {
        this.configService = configService;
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
        Map<String, Object> state = CertdClientService.parseJsonObject(json);
        if (state == null && StringUtils.isNotBlank(json)) {
            log.warn("ACME state in console config is not valid JSON; ignoring it.");
        }
        return state;
    }

    public void writeState(List<String> domains, String ca, Object pipelineId, Object acmeAccountAccessId,
        boolean autoListen) {
        Map<String, Object> state = new LinkedHashMap<>();
        state.put("domains", domains);
        state.put("ca", ca);
        state.put("pipelineId", pipelineId);
        state.put("acmeAccountAccessId", acmeAccountAccessId);
        state.put("autoListen", autoListen);
        String json;
        try {
            json = JSON_MAPPER.writeValueAsString(state);
        } catch (JsonProcessingException e) {
            throw new BusinessException("Failed to serialize ACME state.", e);
        }
        configService.setConfig(CONFIG_KEY, json);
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

    public Map<String, Object> parseContent(String content) {
        return CertdClientService.parseJsonObject(content);
    }

    public String toJson(Map<String, Object> content) {
        try {
            return JSON_MAPPER.writeValueAsString(content);
        } catch (JsonProcessingException e) {
            throw new BusinessException("Failed to serialize ACME pipeline content.", e);
        }
    }

    public String buildContent(List<String> domains, String ca, Object acmeAccountAccessId, boolean autoEnabled) {
        return toJson(buildContentMap(domains, ca, acmeAccountAccessId, autoEnabled));
    }

    /**
     * Build the full certd pipeline content: one stage, one task, one CertApply step with CNAME-01 challenge,
     * plus an optional daily timer trigger.
     */
    public Map<String, Object> buildContentMap(List<String> domains, String ca, Object acmeAccountAccessId,
        boolean autoEnabled) {
        Map<String, Object> input = new LinkedHashMap<>();
        input.put("domains", domains);
        input.put("challengeType", CHALLENGE_TYPE_CNAME);
        input.put("sslProvider", ca);
        input.put("acmeAccountAccessId", acmeAccountAccessId);
        input.put("renewDays", DEFAULT_RENEW_DAYS);
        input.put("waitDnsDiffuseTime", 30);
        input.put("maxCheckRetryCount", 6);
        input.put("domainsVerifyPlan", buildDomainsVerifyPlan(domains));

        Map<String, Object> step = new LinkedHashMap<>();
        step.put("id", newId());
        step.put("title", STEP_TITLE);
        step.put("runnableType", "step");
        step.put("type", CERT_APPLY_STEP_TYPE);
        step.put("strategy", Collections.singletonMap("runStrategy", 0));
        step.put("input", input);

        Map<String, Object> task = new LinkedHashMap<>();
        task.put("id", newId());
        task.put("title", PIPELINE_TITLE);
        task.put("runnableType", "task");
        task.put("steps", Collections.singletonList(step));

        Map<String, Object> stage = new LinkedHashMap<>();
        stage.put("id", newId());
        stage.put("title", STAGE_TITLE);
        stage.put("maxTaskCount", 1);
        stage.put("runnableType", "stage");
        stage.put("tasks", Collections.singletonList(task));

        Map<String, Object> content = new LinkedHashMap<>();
        content.put("title", PIPELINE_TITLE);
        content.put("runnableType", "pipeline");
        content.put("stages", Collections.singletonList(stage));
        content.put("triggers",
            autoEnabled ? new ArrayList<>(Collections.singletonList(buildTimerTrigger(null))) : new ArrayList<>());
        content.put("notifications", new ArrayList<>());
        return content;
    }

    /**
     * certd's CertApply step requires input.domainsVerifyPlan keyed by the primary domain of each requested
     * domain, e.g. {"sunglowsec.com": {"type": "cname"}}; a missing entry fails the run with
     * "Cannot read properties of undefined (reading '&lt;domain&gt;')".
     */
    public Map<String, Object> buildDomainsVerifyPlan(List<String> domains) {
        Map<String, Object> plan = new LinkedHashMap<>();
        for (String domain : domains) {
            String primary = primaryDomain(domain);
            if (primary != null) {
                plan.put(primary, Collections.singletonMap("type", CHALLENGE_TYPE_CNAME));
            }
        }
        return plan;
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

    /**
     * Locate the CertApply step's input map inside a pipeline content, or null when absent.
     */
    @SuppressWarnings("unchecked")
    public Map<String, Object> getCertApplyInput(Map<String, Object> content) {
        if (content == null || !(content.get("stages") instanceof List)) {
            return null;
        }
        for (Object stageObject : (List<?>)content.get("stages")) {
            if (!(stageObject instanceof Map)) {
                continue;
            }
            Object tasks = ((Map<String, Object>)stageObject).get("tasks");
            if (!(tasks instanceof List)) {
                continue;
            }
            for (Object taskObject : (List<?>)tasks) {
                if (!(taskObject instanceof Map)) {
                    continue;
                }
                Object steps = ((Map<String, Object>)taskObject).get("steps");
                if (!(steps instanceof List)) {
                    continue;
                }
                for (Object stepObject : (List<?>)steps) {
                    if (!(stepObject instanceof Map)) {
                        continue;
                    }
                    Map<String, Object> step = (Map<String, Object>)stepObject;
                    if (CERT_APPLY_STEP_TYPE.equals(step.get("type")) && step.get("input") instanceof Map) {
                        return (Map<String, Object>)step.get("input");
                    }
                }
            }
        }
        return null;
    }

    public List<String> getContentDomains(Map<String, Object> content) {
        Map<String, Object> input = getCertApplyInput(content);
        return input != null ? CertdClientService.normalizeDomains(input.get("domains"))
            : Collections.<String>emptyList();
    }

    public String getContentCa(Map<String, Object> content) {
        Map<String, Object> input = getCertApplyInput(content);
        if (input == null) {
            return null;
        }
        Object ca = input.get("sslProvider");
        return ca instanceof String ? StringUtils.trimToNull((String)ca) : null;
    }

    public int getContentRenewDays(Map<String, Object> content) {
        Map<String, Object> input = getCertApplyInput(content);
        if (input != null && input.get("renewDays") instanceof Number) {
            int renewDays = ((Number)input.get("renewDays")).intValue();
            if (renewDays > 0 && renewDays <= 365) {
                return renewDays;
            }
        }
        return DEFAULT_RENEW_DAYS;
    }

    /**
     * Auto-renewal is enabled when the content carries a timer trigger.
     */
    @SuppressWarnings("unchecked")
    public boolean isAutoEnabled(Map<String, Object> content) {
        if (content == null || !(content.get("triggers") instanceof List)) {
            return false;
        }
        for (Object trigger : (List<?>)content.get("triggers")) {
            if (trigger instanceof Map && "timer".equals(((Map<String, Object>)trigger).get("type"))) {
                return true;
            }
        }
        return false;
    }

    /**
     * Enable: a single timer trigger with the standard daily cron (keeping an existing timer id when present).
     * Disable: an empty triggers list.
     */
    @SuppressWarnings("unchecked")
    public void setAutoEnabled(Map<String, Object> content, boolean enabled) {
        if (!enabled) {
            content.put("triggers", new ArrayList<>());
            return;
        }
        Object existingId = null;
        if (content.get("triggers") instanceof List) {
            for (Object trigger : (List<?>)content.get("triggers")) {
                if (trigger instanceof Map && "timer".equals(((Map<String, Object>)trigger).get("type"))) {
                    existingId = ((Map<String, Object>)trigger).get("id");
                    break;
                }
            }
        }
        content.put("triggers", new ArrayList<>(Collections.singletonList(buildTimerTrigger(existingId))));
    }

    private Map<String, Object> buildTimerTrigger(Object existingId) {
        Map<String, Object> trigger = new LinkedHashMap<>();
        trigger.put("id", existingId != null ? existingId : newId());
        trigger.put("title", TIMER_TRIGGER_TITLE);
        trigger.put("type", "timer");
        trigger.put("props", Collections.singletonMap("cron", AUTO_RENEW_CRON));
        return trigger;
    }

    private static String newId() {
        return UUID.randomUUID().toString();
    }
}
