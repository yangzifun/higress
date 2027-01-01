import request from './request';
import { AlbInstanceScope, AlbPluginInstance } from './alb';

// Bot 防护 / 灰度发布页服务：复用现有 Wasm 插件实例 API（plugin-instances），不新增后端。
// 读写模式与 services/alb.ts 完全一致（先例：getGlobalPluginInstance / updateGlobalPluginInstance）：
//   global -> /v1/global/plugin-instances/{name}
//   domain -> /v1/domains/{domainName}/plugin-instances/{name}
//   route  -> /v1/routes/{routeName}/plugin-instances/{name}
// 实例不存在时后端返回 { pluginName, internal:false, enabled:false } 的占位对象（无 configurations）。
// 配置字段严格对照各插件 README（并与 wasm-go 源码解析逻辑核对），不引入 README 之外的字段。

export type SecurityScope = AlbInstanceScope;
export type SecurityPluginInstance = AlbPluginInstance;

export const BOT_DETECT_PLUGIN = 'bot-detect';
export const TRAFFIC_TAG_PLUGIN = 'traffic-tag';
export const FRONTEND_GRAY_PLUGIN = 'frontend-gray';

const scopedInstancePath = (scope: SecurityScope, target: string | null | undefined, name: string): string => {
  if (scope === 'domain' || scope === 'route') {
    const segment = scope === 'domain' ? 'domains' : 'routes';
    return `/v1/${segment}/${encodeURIComponent(target || '')}/plugin-instances/${name}`;
  }
  return `/v1/global/plugin-instances/${name}`;
};

// 获取指定作用域的插件实例（configurations 按插件类型泛型化）。
export const getSecurityInstance = <T = Record<string, any>>(
  name: string,
  scope: SecurityScope,
  target?: string | null,
): Promise<SecurityPluginInstance & { configurations?: T }> => {
  return request.get<any, SecurityPluginInstance & { configurations?: T }>(scopedInstancePath(scope, target, name));
};

// 新增/更新指定作用域的插件实例。PUT 请求体：{ pluginName, enabled, configurations, internal:false }。
// pluginName 固定为路径上的 name；internal 固定 false（后端禁止更新 internal=true 的实例）。
export const putSecurityInstance = <T = Record<string, any>>(
  name: string,
  scope: SecurityScope,
  target: string | null | undefined,
  body: { enabled: boolean; configurations: T },
): Promise<SecurityPluginInstance> => {
  const payload = {
    pluginName: name,
    enabled: body.enabled,
    configurations: body.configurations,
    internal: false,
  };
  return request.put<any, SecurityPluginInstance>(scopedInstancePath(scope, target, name), payload);
};

// 删除指定作用域的插件实例（用于按域名移除 Bot 防护等配置）。
export const deleteSecurityInstance = (
  name: string,
  scope: SecurityScope,
  target?: string | null,
): Promise<any> => {
  return request.delete<any, any>(scopedInstancePath(scope, target, name));
};

// ---------------------------------------------------------------------------
// bot-detect（Bot 拦截，授权阶段，优先级 310）
// README 真实字段：allow / deny（匹配 User-Agent 的正则表达式数组，均选填）、
// blocked_code（number，默认 403）、blocked_message（string，屏蔽时应答 Body）。
// allow/deny 均不配置时执行插件内置的默认爬虫判断正则集合。
// ---------------------------------------------------------------------------
export interface BotDetectConfig {
  allow?: string[];
  deny?: string[];
  blocked_code?: number;
  blocked_message?: string;
}

export const getBotDetectInstance = (
  scope: SecurityScope,
  target?: string | null,
): Promise<SecurityPluginInstance & { configurations?: BotDetectConfig }> =>
  getSecurityInstance<BotDetectConfig>(BOT_DETECT_PLUGIN, scope, target);

export const putBotDetectInstance = (
  scope: SecurityScope,
  target: string | null | undefined,
  body: { enabled: boolean; configurations: BotDetectConfig },
): Promise<SecurityPluginInstance> => putSecurityInstance(BOT_DETECT_PLUGIN, scope, target, body);

// ---------------------------------------------------------------------------
// traffic-tag（流量染色，默认阶段，优先级 400）
// README 真实字段：conditionGroups / weightGroups / defaultTagKey / defaultTagVal。
// conditionGroups[]：headerName、headerValue、logic（and/or，小写）、conditions[]；
// conditions[]：conditionType（header/parameter/cookie）、key、
// operator（equal/not_equal/prefix/in/not_in/regex/percentage）、value（string 数组，仅 in/not_in 支持多值）。
// weightGroups[]：headerName、headerValue、weight（整数百分比，总和不超过 100）。
// defaultTagKey 与 defaultTagVal 必须同时配置才生效。
// ---------------------------------------------------------------------------
export type TrafficTagConditionType = 'header' | 'parameter' | 'cookie';
export type TrafficTagOperator = 'equal' | 'not_equal' | 'prefix' | 'in' | 'not_in' | 'regex' | 'percentage';
export type TrafficTagLogic = 'and' | 'or';

export interface TrafficTagCondition {
  conditionType: TrafficTagConditionType;
  key: string;
  operator: TrafficTagOperator;
  value: string[];
}

export interface TrafficTagConditionGroup {
  headerName: string;
  headerValue: string;
  logic: TrafficTagLogic;
  conditions: TrafficTagCondition[];
}

export interface TrafficTagWeightGroup {
  headerName: string;
  headerValue: string;
  weight: number;
}

export interface TrafficTagConfig {
  conditionGroups?: TrafficTagConditionGroup[];
  weightGroups?: TrafficTagWeightGroup[];
  defaultTagKey?: string;
  defaultTagVal?: string;
}

export const getTrafficTagInstance = (
  scope: SecurityScope,
  target?: string | null,
): Promise<SecurityPluginInstance & { configurations?: TrafficTagConfig }> =>
  getSecurityInstance<TrafficTagConfig>(TRAFFIC_TAG_PLUGIN, scope, target);

export const putTrafficTagInstance = (
  scope: SecurityScope,
  target: string | null | undefined,
  body: { enabled: boolean; configurations: TrafficTagConfig },
): Promise<SecurityPluginInstance> => putSecurityInstance(TRAFFIC_TAG_PLUGIN, scope, target, body);

// ---------------------------------------------------------------------------
// frontend-gray（前端灰度，默认阶段，优先级 1000）
// README 真实字段：grayKey / useManifestAsEntry / localStorageGrayKey / graySubKey / storeMaxAge /
// indexPaths / skippedPaths / skippedByHeaders / rules / rewrite / baseDeployment / grayDeployments /
// backendGrayTag（默认 x-mse-tag）/ uniqueGrayTag（默认 x-higress-uid）/ injection。
// rules[]：name（必填，与 grayDeployments[].name 关联）、grayKeyValue（用户 ID 白名单）、
// grayTagKey / grayTagValue（来自 Cookie 的用户分类标签）。
// rewrite：host、indexRouting / fileRouting（路径前缀 → 目标映射，{version} 运行时替换为版本号）。
// baseDeployment / grayDeployments[]：version、backendVersion、versionPredicates；
// grayDeployments 另含 name、enabled、weight（按比例灰度，正权重优先于按用户灰度生效）。
// 注：README 将 versionPredicates 的类型写作 string，但其语义为「按路由映射不同版本」，
// 插件源码（config.go convertToStringMap）实际按 map[string]string 解析，故此处类型为映射。
// injection：globalConfig（key/featureKey/value/enabled）、head（string 数组）、body（first/last 数组）。
// ---------------------------------------------------------------------------
export interface FrontendGrayRule {
  name: string;
  grayKeyValue?: string[];
  grayTagKey?: string;
  grayTagValue?: string[];
}

export interface FrontendGrayRewrite {
  host?: string;
  indexRouting?: Record<string, string>;
  fileRouting?: Record<string, string>;
}

export interface FrontendGrayDeployment {
  version?: string;
  backendVersion?: string;
  versionPredicates?: Record<string, string>;
  // 以下字段仅 grayDeployments 使用（baseDeployment 为兜底基线，无 name/enabled/weight）
  name?: string;
  enabled?: boolean;
  weight?: number;
}

export interface FrontendGrayInjectionGlobalConfig {
  key?: string;
  featureKey?: string;
  value?: string;
  enabled?: boolean;
}

export interface FrontendGrayInjection {
  globalConfig?: FrontendGrayInjectionGlobalConfig;
  head?: string[];
  body?: { first?: string[]; last?: string[] };
}

export interface FrontendGrayConfig {
  grayKey?: string;
  useManifestAsEntry?: boolean;
  localStorageGrayKey?: string;
  graySubKey?: string;
  storeMaxAge?: number;
  indexPaths?: string[];
  skippedPaths?: string[];
  skippedByHeaders?: Record<string, string>;
  rules?: FrontendGrayRule[];
  rewrite?: FrontendGrayRewrite;
  baseDeployment?: FrontendGrayDeployment;
  grayDeployments?: FrontendGrayDeployment[];
  backendGrayTag?: string;
  uniqueGrayTag?: string;
  injection?: FrontendGrayInjection;
}

export const getFrontendGrayInstance = (
  scope: SecurityScope,
  target?: string | null,
): Promise<SecurityPluginInstance & { configurations?: FrontendGrayConfig }> =>
  getSecurityInstance<FrontendGrayConfig>(FRONTEND_GRAY_PLUGIN, scope, target);

export const putFrontendGrayInstance = (
  scope: SecurityScope,
  target: string | null | undefined,
  body: { enabled: boolean; configurations: FrontendGrayConfig },
): Promise<SecurityPluginInstance> => putSecurityInstance(FRONTEND_GRAY_PLUGIN, scope, target, body);
