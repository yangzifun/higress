/*
 * Copyright (c) 2022-2024 Alibaba Group Holding Ltd.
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
package com.alibaba.higress.sdk.service.kubernetes.crd.istio;

import java.util.Map;

import io.kubernetes.client.openapi.models.V1ObjectMeta;
import lombok.Data;

/**
 * Istio DestinationRule custom resource. The API version is detected from the cluster CRD (v1beta1 preferred,
 * v1alpha3 as fallback), so {@link #apiVersion} is mutable instead of being fixed to a single version. The spec is
 * kept as a plain map because only a subset of trafficPolicy fields (outlierDetection, connectionPool, loadBalancer)
 * is managed by the console.
 */
@Data
public class V1DestinationRule implements io.kubernetes.client.common.KubernetesObject {

    public static final String API_GROUP = "networking.istio.io";

    public static final String VERSION_V1BETA1 = "v1beta1";

    public static final String VERSION_V1ALPHA3 = "v1alpha3";

    public static final String KIND = "DestinationRule";

    public static final String PLURAL = "destinationrules";

    public static final String CRD_NAME = PLURAL + "." + API_GROUP;

    private String apiVersion = API_GROUP + "/" + VERSION_V1BETA1;

    private String kind = KIND;

    private V1ObjectMeta metadata;

    private Map<String, Object> spec;

    @Override
    public V1ObjectMeta getMetadata() {
        return metadata;
    }
}
