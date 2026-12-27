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
package com.alibaba.higress.sdk.service;

import java.util.ArrayList;
import java.util.Collections;
import java.util.HashMap;
import java.util.List;
import java.util.Map;
import java.util.Objects;

import org.apache.commons.collections4.CollectionUtils;
import org.apache.commons.collections4.MapUtils;
import org.apache.commons.lang3.StringUtils;

import com.alibaba.higress.sdk.constant.Separators;
import com.alibaba.higress.sdk.constant.plugin.BuiltInPluginName;
import com.alibaba.higress.sdk.exception.BusinessException;
import com.alibaba.higress.sdk.exception.ResourceConflictException;
import com.alibaba.higress.sdk.exception.ValidationException;
import com.alibaba.higress.sdk.http.HttpStatus;
import com.alibaba.higress.sdk.model.PaginatedResult;
import com.alibaba.higress.sdk.model.Route;
import com.alibaba.higress.sdk.model.RouteAuthConfig;
import com.alibaba.higress.sdk.model.RoutePageQuery;
import com.alibaba.higress.sdk.model.WasmPluginInstance;
import com.alibaba.higress.sdk.model.WasmPluginInstanceScope;
import com.alibaba.higress.sdk.model.consumer.AllowList;
import com.alibaba.higress.sdk.model.consumer.AllowListOperation;
import com.alibaba.higress.sdk.model.route.Header;
import com.alibaba.higress.sdk.model.route.MockConfig;
import com.alibaba.higress.sdk.service.consumer.ConsumerService;
import com.alibaba.higress.sdk.service.kubernetes.KubernetesClientService;
import com.alibaba.higress.sdk.service.kubernetes.KubernetesModelConverter;
import com.alibaba.higress.sdk.util.MapUtil;

import io.kubernetes.client.openapi.ApiException;
import io.kubernetes.client.openapi.models.V1Ingress;
import lombok.extern.slf4j.Slf4j;

@Slf4j
class RouteServiceImpl implements RouteService {

    private static final RoutePageQuery DEFAULT_QUERY = new RoutePageQuery();
    private static final RouteAuthConfig DEFAULT_AUTH_CONFIG = new RouteAuthConfig(false, null, null);

    private final KubernetesClientService kubernetesClientService;
    private final KubernetesModelConverter kubernetesModelConverter;
    private final WasmPluginInstanceService wasmPluginInstanceService;
    private final ConsumerService consumerService;

    public RouteServiceImpl(KubernetesClientService kubernetesClientService,
        KubernetesModelConverter kubernetesModelConverter, WasmPluginInstanceService wasmPluginInstanceService,
        ConsumerService consumerService) {
        this.kubernetesClientService = kubernetesClientService;
        this.kubernetesModelConverter = kubernetesModelConverter;
        this.wasmPluginInstanceService = wasmPluginInstanceService;
        this.consumerService = consumerService;
    }

    @Override
    public PaginatedResult<Route> list(RoutePageQuery query) {
        List<V1Ingress> ingresses = listIngresses(query);

        if (CollectionUtils.isEmpty(ingresses)) {
            return PaginatedResult.createFromFullList(Collections.emptyList(), query);
        }

        List<AllowList> allowLists = consumerService.listAllowLists();
        Map<String, WasmPluginInstance> mockInstances = listMockInstances();

        return PaginatedResult.createFromFullList(ingresses, query, i -> {
            String routeName = Objects.requireNonNull(i.getMetadata()).getName();
            AllowList allowList = allowLists.stream()
                .filter(a -> a.getTargets().size() == 1
                    && Objects.equals(routeName, a.getTargets().get(WasmPluginInstanceScope.ROUTE)))
                .findFirst().orElse(null);
            Route route = this.ingress2Route(i, allowList);
            route.setMock(buildMockConfig(mockInstances.get(routeName)));
            return route;
        });
    }

    private List<V1Ingress> listIngresses(RoutePageQuery query) {
        try {
            if (query == null) {
                query = DEFAULT_QUERY;
            }

            if (StringUtils.isNotEmpty(query.getDomainName())) {
                if (Boolean.TRUE.equals(query.getAll())) {
                    throw new ValidationException(
                        "The query parameter 'all' is not supported when querying by domain.");
                }
                return kubernetesClientService.listIngressByDomain(query.getDomainName());
            }

            if (Boolean.TRUE.equals(query.getAll())) {
                return kubernetesClientService.listAllIngresses();
            } else {
                return kubernetesClientService.listIngress();
            }
        } catch (ApiException e) {
            throw new BusinessException("Error occurs when listing Ingresses.", e);
        }
    }

    @Override
    public Route query(String routeName) {
        V1Ingress ingress;
        try {
            ingress = kubernetesClientService.readIngress(routeName);
        } catch (ApiException e) {
            throw new BusinessException("Error occurs when reading the Ingress with name: " + routeName, e);
        }
        if (ingress == null) {
            return null;
        }
        AllowList allowList = consumerService.getAllowList(MapUtil.of(WasmPluginInstanceScope.ROUTE, routeName));
        Route route = this.ingress2Route(ingress, allowList);
        WasmPluginInstance mockInstance = wasmPluginInstanceService.query(WasmPluginInstanceScope.ROUTE, routeName,
            BuiltInPluginName.CUSTOM_RESPONSE, true);
        route.setMock(buildMockConfig(mockInstance));
        return route;
    }

    @Override
    public Route add(Route route) {
        V1Ingress ingress = kubernetesModelConverter.route2Ingress(route);
        V1Ingress newIngress;
        try {
            newIngress = kubernetesClientService.createIngress(ingress);
        } catch (ApiException e) {
            if (e.getCode() == HttpStatus.CONFLICT) {
                throw new ResourceConflictException();
            }
            throw new BusinessException(
                "Error occurs when updating the ingress generated by route with name: " + route.getName(), e);
        }
        writeAuthConfigResources(route.getName(), route.getAuthConfig());
        syncMockResponse(route);
        Route added = kubernetesModelConverter.ingress2Route(newIngress);
        added.setMock(route.getMock());
        return added;
    }

    @Override
    public Route update(Route route) {
        V1Ingress ingress = kubernetesModelConverter.route2Ingress(route);

        V1Ingress updatedIngress;
        try {
            updatedIngress = kubernetesClientService.replaceIngress(ingress);
        } catch (ApiException e) {
            if (e.getCode() == HttpStatus.CONFLICT) {
                throw new ResourceConflictException();
            }
            throw new BusinessException(
                "Error occurs when updating the ingress generated by route with name: " + route.getName(), e);
        }
        writeAuthConfigResources(route.getName(), route.getAuthConfig());
        syncMockResponse(route);
        Route updated = kubernetesModelConverter.ingress2Route(updatedIngress);
        updated.setMock(route.getMock());
        return updated;
    }

    @Override
    public void delete(String name) {
        try {
            kubernetesClientService.deleteIngress(name);
        } catch (ApiException e) {
            throw new BusinessException("Error occurs when deleting ingress with name: " + name, e);
        }

        // This also removes the route-scoped mock response (custom-response) plugin instance, if any.
        wasmPluginInstanceService.deleteAll(WasmPluginInstanceScope.ROUTE, name);
    }

    /**
     * Persist the mock response action as a route-scoped internal custom-response WasmPlugin instance. When the mock
     * action is disabled or removed, the managed instance is cleaned up. Plugin configuration fields follow the
     * custom-response plugin schema: status_code / body / headers.
     */
    private void syncMockResponse(Route route) {
        MockConfig mock = route.getMock();
        boolean mockEnabled = mock != null && !Boolean.FALSE.equals(mock.getEnabled());
        if (mockEnabled) {
            WasmPluginInstance instance = new WasmPluginInstance();
            instance.setPluginName(BuiltInPluginName.CUSTOM_RESPONSE);
            instance.setInternal(true);
            instance.setEnabled(true);
            instance.setTarget(WasmPluginInstanceScope.ROUTE, route.getName());
            Map<String, Object> configurations = new HashMap<>();
            configurations.put("status_code", mock.getStatus() != null ? mock.getStatus() : MockConfig.DEFAULT_STATUS);
            if (StringUtils.isNotEmpty(mock.getContent())) {
                configurations.put("body", mock.getContent());
            }
            if (CollectionUtils.isNotEmpty(mock.getHeaders())) {
                List<String> headers = new ArrayList<>();
                for (Header header : mock.getHeaders()) {
                    if (header != null && StringUtils.isNotEmpty(header.getKey())) {
                        headers.add(header.getKey() + Separators.EQUALS_SIGN
                            + (header.getValue() != null ? header.getValue() : StringUtils.EMPTY));
                    }
                }
                if (!headers.isEmpty()) {
                    configurations.put("headers", headers);
                }
            }
            instance.setConfigurations(configurations);
            wasmPluginInstanceService.addOrUpdate(instance);
        } else {
            wasmPluginInstanceService.delete(WasmPluginInstanceScope.ROUTE, route.getName(),
                BuiltInPluginName.CUSTOM_RESPONSE, true);
        }
    }

    private Map<String, WasmPluginInstance> listMockInstances() {
        Map<String, WasmPluginInstance> result = new HashMap<>();
        List<WasmPluginInstance> instances = wasmPluginInstanceService.list(BuiltInPluginName.CUSTOM_RESPONSE, true);
        if (CollectionUtils.isEmpty(instances)) {
            return result;
        }
        for (WasmPluginInstance instance : instances) {
            if (instance.getTargets() == null) {
                continue;
            }
            String routeName = instance.getTargets().get(WasmPluginInstanceScope.ROUTE);
            if (StringUtils.isNotEmpty(routeName)) {
                result.put(routeName, instance);
            }
        }
        return result;
    }

    private static MockConfig buildMockConfig(WasmPluginInstance instance) {
        if (instance == null || !Boolean.TRUE.equals(instance.getEnabled())) {
            return null;
        }
        MockConfig mock = new MockConfig();
        mock.setEnabled(true);
        mock.setStatus(MockConfig.DEFAULT_STATUS);
        Map<String, Object> configurations = instance.getConfigurations();
        if (MapUtils.isNotEmpty(configurations)) {
            Object status = configurations.get("status_code");
            if (status instanceof Number) {
                mock.setStatus(((Number)status).intValue());
            }
            Object body = configurations.get("body");
            if (body != null) {
                mock.setContent(String.valueOf(body));
            }
            Object headers = configurations.get("headers");
            if (headers instanceof List) {
                List<Header> headerList = new ArrayList<>();
                for (Object item : (List<?>)headers) {
                    if (item == null) {
                        continue;
                    }
                    String text = String.valueOf(item);
                    int separatorIndex = text.indexOf(Separators.EQUALS_SIGN);
                    if (separatorIndex <= 0) {
                        continue;
                    }
                    headerList.add(new Header(text.substring(0, separatorIndex),
                        text.substring(separatorIndex + Separators.EQUALS_SIGN.length())));
                }
                if (!headerList.isEmpty()) {
                    mock.setHeaders(headerList);
                }
            }
        }
        return mock;
    }

    private void writeAuthConfigResources(String routeName, RouteAuthConfig authConfig) {
        if (authConfig == null) {
            authConfig = DEFAULT_AUTH_CONFIG;
        }
        AllowList allowList = AllowList.forTarget(WasmPluginInstanceScope.ROUTE, routeName)
            .authEnabled(authConfig.getEnabled()).credentialTypes(authConfig.getAllowedCredentialTypes())
            .consumerNames(authConfig.getAllowedConsumers()).build();
        consumerService.updateAllowList(AllowListOperation.REPLACE, allowList);
    }

    private Route ingress2Route(V1Ingress ingress, AllowList allowList) {
        Route route = kubernetesModelConverter.ingress2Route(ingress);
        RouteAuthConfig authConfig = new RouteAuthConfig();
        if (allowList == null) {
            authConfig.setEnabled(false);
        } else {
            authConfig.setEnabled(allowList.getAuthEnabled());
            authConfig.setAllowedCredentialTypes(allowList.getCredentialTypes());
            authConfig.setAllowedConsumers(allowList.getConsumerNames());
        }
        route.setAuthConfig(authConfig);
        return route;
    }
}
