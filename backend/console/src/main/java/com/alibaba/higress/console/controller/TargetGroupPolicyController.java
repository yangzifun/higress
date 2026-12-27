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
package com.alibaba.higress.console.controller;

import javax.annotation.Resource;
import javax.validation.constraints.NotBlank;

import org.springframework.http.ResponseEntity;
import org.springframework.validation.annotation.Validated;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.PathVariable;
import org.springframework.web.bind.annotation.PutMapping;
import org.springframework.web.bind.annotation.RequestBody;
import org.springframework.web.bind.annotation.RequestMapping;
import org.springframework.web.bind.annotation.RestController;

import com.alibaba.higress.console.controller.dto.Response;
import com.alibaba.higress.console.controller.util.ControllerUtil;
import com.alibaba.higress.console.model.TargetGroupPolicy;
import com.alibaba.higress.console.service.TargetGroupPolicyService;

import io.swagger.v3.oas.annotations.Operation;
import io.swagger.v3.oas.annotations.responses.ApiResponse;
import io.swagger.v3.oas.annotations.responses.ApiResponses;
import io.swagger.v3.oas.annotations.tags.Tag;

/**
 * Target group (service source) traffic policy APIs. The policy is persisted as an istio DestinationRule named after
 * the target group in the controller namespace (higress-system by default).
 */
@RestController("TargetGroupPolicyController")
@RequestMapping("/v1/target-groups")
@Validated
@Tag(name = "Target Group Policy APIs")
public class TargetGroupPolicyController {

    private TargetGroupPolicyService targetGroupPolicyService;

    @Resource
    public void setTargetGroupPolicyService(TargetGroupPolicyService targetGroupPolicyService) {
        this.targetGroupPolicyService = targetGroupPolicyService;
    }

    @GetMapping("/{name}/policy")
    @Operation(summary = "Get the traffic policy of a target group. Returns a default empty policy when the backing "
        + "DestinationRule does not exist, and writable=false with a message when the policy cannot be persisted "
        + "(e.g. DestinationRule CRD missing).")
    @ApiResponses(value = {@ApiResponse(responseCode = "200", description = "Policy returned successfully"),
        @ApiResponse(responseCode = "400", description = "Target group name is not valid"),
        @ApiResponse(responseCode = "500", description = "Internal server error")})
    public ResponseEntity<Response<TargetGroupPolicy>> getPolicy(@PathVariable("name") @NotBlank String name) {
        return ControllerUtil.buildResponseEntity(targetGroupPolicyService.getPolicy(name));
    }

    @PutMapping("/{name}/policy")
    @Operation(summary = "Create or replace the traffic policy of a target group. Real DestinationRule fields are "
        + "applied directly; cookie session affinity uses consistentHash.httpCookie and is mirrored to ConfigMap "
        + "alb-session; slow start uses warmupDurationSecs when supported, otherwise an annotation placeholder. "
        + "Returns writable=false with a message instead of failing when the cluster cannot accept the policy.")
    @ApiResponses(value = {@ApiResponse(responseCode = "200", description = "Policy applied successfully"),
        @ApiResponse(responseCode = "400", description = "Policy data is not valid"),
        @ApiResponse(responseCode = "409", description = "The backing DestinationRule was modified concurrently"),
        @ApiResponse(responseCode = "500", description = "Internal server error, e.g. DestinationRule CRD missing")})
    public ResponseEntity<Response<TargetGroupPolicy>> updatePolicy(@PathVariable("name") @NotBlank String name,
        @RequestBody TargetGroupPolicy policy) {
        return ControllerUtil.buildResponseEntity(targetGroupPolicyService.updatePolicy(name, policy));
    }
}
