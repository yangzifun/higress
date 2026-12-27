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
package com.alibaba.higress.console.interceptor;

import java.io.File;
import java.io.FileOutputStream;
import java.io.OutputStreamWriter;
import java.nio.charset.StandardCharsets;
import java.time.Instant;
import java.time.ZoneId;
import java.time.format.DateTimeFormatter;
import java.util.ArrayDeque;
import java.util.ArrayList;
import java.util.Collections;
import java.util.Deque;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;

import javax.servlet.http.HttpServletRequest;
import javax.servlet.http.HttpServletResponse;

import org.apache.commons.lang3.StringUtils;
import org.springframework.stereotype.Component;
import org.springframework.web.servlet.HandlerInterceptor;

import com.alibaba.higress.console.model.User;
import com.alibaba.higress.console.service.SessionUserHelper;
import com.fasterxml.jackson.databind.ObjectMapper;

import lombok.extern.slf4j.Slf4j;

/**
 * Records console write operations (POST/PUT/DELETE under /v1/) into an in-memory ring buffer and, on a best-effort
 * basis, into /var/log/higress/audit.log. The authenticated user name is resolved from the request attribute set by
 * ApiStandardizationAspect, because the SessionUserHelper ThreadLocal is already cleared when afterCompletion runs.
 */
@Slf4j
@Component
public class AuditInterceptor implements HandlerInterceptor {

    public static final String AUDIT_USER_ATTRIBUTE = "higress.console.audit.user";

    private static final int MAX_RECORDS = 1000;
    private static final String AUDIT_LOG_PATH = "/var/log/higress/audit.log";
    private static final DateTimeFormatter TIME_FORMATTER =
        DateTimeFormatter.ofPattern("yyyy-MM-dd'T'HH:mm:ssXXX").withZone(ZoneId.systemDefault());
    private static final ObjectMapper JSON_MAPPER = new ObjectMapper();

    private final Deque<Map<String, Object>> records = new ArrayDeque<>();

    private volatile boolean fileLoggingEnabled = true;
    private volatile boolean fileWarningLogged = false;

    @Override
    public void afterCompletion(HttpServletRequest request, HttpServletResponse response, Object handler,
        Exception ex) {
        String method = request.getMethod();
        if (!"POST".equals(method) && !"PUT".equals(method) && !"DELETE".equals(method)) {
            return;
        }
        String path = request.getRequestURI();
        if (path == null || !path.startsWith("/v1/")) {
            return;
        }
        Map<String, Object> record = new LinkedHashMap<>();
        record.put("time", TIME_FORMATTER.format(Instant.now()));
        record.put("user", resolveUser(request));
        record.put("method", method);
        record.put("path", path);
        record.put("status", response.getStatus());
        synchronized (records) {
            records.addLast(record);
            while (records.size() > MAX_RECORDS) {
                records.removeFirst();
            }
        }
        appendToFile(record);
    }

    /**
     * Returns up to {@code limit} most recent audit records, newest first.
     */
    public List<Map<String, Object>> getRecentRecords(int limit) {
        List<Map<String, Object>> snapshot;
        synchronized (records) {
            snapshot = new ArrayList<>(records);
        }
        Collections.reverse(snapshot);
        if (limit > 0 && snapshot.size() > limit) {
            return new ArrayList<>(snapshot.subList(0, limit));
        }
        return snapshot;
    }

    private static String resolveUser(HttpServletRequest request) {
        Object user = request.getAttribute(AUDIT_USER_ATTRIBUTE);
        if (user instanceof String && StringUtils.isNotBlank((String)user)) {
            return (String)user;
        }
        User current = SessionUserHelper.getCurrentUser();
        if (current != null && StringUtils.isNotBlank(current.getName())) {
            return current.getName();
        }
        return "anonymous";
    }

    private void appendToFile(Map<String, Object> record) {
        if (!fileLoggingEnabled) {
            return;
        }
        try {
            File file = new File(AUDIT_LOG_PATH);
            File parent = file.getParentFile();
            if (parent != null && !parent.isDirectory() && !parent.mkdirs()) {
                disableFileLogging("cannot create directory " + parent.getAbsolutePath());
                return;
            }
            String line = JSON_MAPPER.writeValueAsString(record);
            try (FileOutputStream output = new FileOutputStream(file, true);
                OutputStreamWriter writer = new OutputStreamWriter(output, StandardCharsets.UTF_8)) {
                writer.write(line);
                writer.write('\n');
            }
        } catch (Exception e) {
            disableFileLogging(e.getMessage());
        }
    }

    private void disableFileLogging(String reason) {
        fileLoggingEnabled = false;
        if (!fileWarningLogged) {
            fileWarningLogged = true;
            log.warn("Audit file logging disabled ({}). Records are kept in the in-memory ring buffer only.", reason);
        }
    }
}
