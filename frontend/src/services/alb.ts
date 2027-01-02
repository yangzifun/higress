import request from './request';
import { getWasmPlugins } from './plugin';

// ALB P0 安全页服务：复用现有全局 Wasm 插件实例 API（/v1/global/plugin-instances），不新增后端。
// 先例见 services/plugin.ts 的 getGlobalPluginInstance / updateGlobalPluginInstance。

// GET /v1/global/plugin-instances/{name} 返回的实例结构（与后端 WasmPluginInstance 对齐）。
// 实例不存在时后端返回 { pluginName, internal:false, enabled:false } 的占位对象（无 configurations）。
export interface AlbPluginInstance {
  pluginName: string;
  enabled: boolean;
  configurations?: Record<string, any>;
  rawConfigurations?: string;
  internal?: boolean;
  pluginVersion?: string;
  scope?: string;
  target?: any;
  version?: string;
  [key: string]: any;
}

// PUT 请求体：{ pluginName, enabled, configurations, internal:false }。
export interface AlbPluginInstancePayload {
  pluginName: string;
  enabled: boolean;
  configurations: Record<string, any>;
  internal: boolean;
}

// 获取全局指定插件实例。
export const getGlobalInstance = (name: string): Promise<AlbPluginInstance> => {
  return request.get<any, AlbPluginInstance>(`/v1/global/plugin-instances/${name}`);
};

// 新增/更新全局指定插件实例。body 至少包含 enabled 与 configurations；
// pluginName 固定为路径上的 name，internal 默认 false（后端禁止更新 internal=true 的实例）。
export const putGlobalInstance = (
  name: string,
  body: { enabled: boolean; configurations: Record<string, any>; pluginName?: string; internal?: boolean },
): Promise<AlbPluginInstance> => {
  const payload: AlbPluginInstancePayload = {
    pluginName: name,
    enabled: body.enabled,
    configurations: body.configurations,
    internal: body.internal === undefined ? false : body.internal,
  };
  return request.put<any, AlbPluginInstance>(`/v1/global/plugin-instances/${name}`, payload);
};

// 实例作用域：对应后端 WasmPluginInstancesController 的三组 plugin-instances 端点。
// global -> /v1/global/plugin-instances/{name}
// domain -> /v1/domains/{domainName}/plugin-instances/{name}
// route  -> /v1/routes/{routeName}/plugin-instances/{name}
export type AlbInstanceScope = 'global' | 'domain' | 'route';

const scopedInstancePath = (scope: AlbInstanceScope, target: string | null | undefined, name: string): string => {
  if (scope === 'domain' || scope === 'route') {
    const segment = scope === 'domain' ? 'domains' : 'routes';
    return `/v1/${segment}/${encodeURIComponent(target || '')}/plugin-instances/${name}`;
  }
  return `/v1/global/plugin-instances/${name}`;
};

// 获取指定作用域的插件实例。实例不存在时后端同样返回 enabled:false 的占位对象（无 configurations）。
export const getScopedInstance = (
  name: string,
  scope: AlbInstanceScope,
  target?: string | null,
): Promise<AlbPluginInstance> => {
  return request.get<any, AlbPluginInstance>(scopedInstancePath(scope, target, name));
};

// 新增/更新指定作用域的插件实例。body 语义与 putGlobalInstance 一致：
// pluginName 固定为路径上的 name，internal 默认 false（后端禁止更新 internal=true 的实例）。
export const putScopedInstance = (
  name: string,
  scope: AlbInstanceScope,
  target: string | null | undefined,
  body: { enabled: boolean; configurations: Record<string, any>; pluginName?: string; internal?: boolean },
): Promise<AlbPluginInstance> => {
  const payload: AlbPluginInstancePayload = {
    pluginName: name,
    enabled: body.enabled,
    configurations: body.configurations,
    internal: body.internal === undefined ? false : body.internal,
  };
  return request.put<any, AlbPluginInstance>(scopedInstancePath(scope, target, name), payload);
};

// 复用现有 Wasm 插件列表服务（services/plugin.ts 的 getWasmPlugins）。
export const listWasmPlugins = (lang?: string): Promise<any> => {
  return getWasmPlugins(lang || 'zh-CN');
};

// ---- 目标组流量策略（被动离群检测 / 会话保持 / 慢启动） ----
// 后端契约：GET/PUT /v1/target-groups/{name}/policy
// 响应体：{ outlierDetection, slowStart, session, writable, message }
// - writable=false：后端不可写（如 DestinationRule 下发不可用），前端回退 localStorage；
// - 404：端点不存在（后端未就绪），同样回退。这里用 validateStatus 容忍 404 并返回 null，
//   避免触发 request 拦截器的全局错误弹窗；其余状态码仍走统一错误处理。
// 字段语义对齐 Istio DestinationRule.trafficPolicy；注意后端字段名为 session
//（前端表单沿用 sessionAffinity，由页面层做映射）。

export interface AlbTgOutlierDetection {
  enabled: boolean;
  consecutive5xx: number;
  interval: number; // 秒
  baseEjectionTime: number; // 秒
  maxEjectionPercent: number; // 0-100
}

export interface AlbTgSlowStart {
  enabled: boolean;
  window: number; // 秒
  aggression: number; // >= 1
}

export interface AlbTgSession {
  enabled: boolean;
  cookieName: string;
  ttl: number; // 秒，0 表示会话级 Cookie
}

export interface AlbTargetGroupPolicy {
  outlierDetection: AlbTgOutlierDetection;
  slowStart: AlbTgSlowStart;
  session: AlbTgSession;
  writable?: boolean;
  message?: string;
}

// PUT 请求体：仅三个策略段，writable/message 由后端返回。
export type AlbTargetGroupPolicyPayload = Pick<AlbTargetGroupPolicy, 'outlierDetection' | 'slowStart' | 'session'>;

// 2xx 时拦截器解包为响应体（无 status 字段）；被 validateStatus 容忍的 404
// 会以完整 AxiosResponse 返回（status=404），据此区分“端点不存在”。
const is404Response = (res: any): boolean => !!res && typeof res === 'object' && res.status === 404;

// 获取目标组策略；端点不存在（404）时返回 null，供前端回退 localStorage。
export const getTargetGroupPolicy = (name: string): Promise<AlbTargetGroupPolicy | null> => {
  return request
    .get<any, any>(`/v1/target-groups/${encodeURIComponent(name)}/policy`, {
      validateStatus: (s: number) => (s >= 200 && s < 300) || s === 404,
    })
    .then((res: any) => (is404Response(res) ? null : (res as AlbTargetGroupPolicy)));
};

// 保存目标组策略；端点不存在（404）时返回 null，供前端回退 localStorage。
export const putTargetGroupPolicy = (
  name: string,
  payload: AlbTargetGroupPolicyPayload,
): Promise<AlbTargetGroupPolicy | null> => {
  return request
    .put<any, any>(`/v1/target-groups/${encodeURIComponent(name)}/policy`, payload, {
      validateStatus: (s: number) => (s >= 200 && s < 300) || s === 404,
    })
    .then((res: any) => (is404Response(res) ? null : (res as AlbTargetGroupPolicy)));
};

// ---- 监听级 TLS/协议设置（HTTP/2、HTTP/3、HSTS、TLS 最低版本、mTLS） ----
// 后端契约：GET/PUT /v1/listeners/{key}/tls，key 为 `protocol:port`（如 https:443）。
// 响应体：{ key, http2, http3, hsts, tlsMinVersion, mtls:{enabled,caSecret}, writable, message, source }
// - writable=false：后端不可写，前端回退 localStorage('alb-listener-tls')；
// - 404：端点不存在（后端未就绪），同样回退。这里用 validateStatus 容忍 404 并返回 null，
//   避免触发 request 拦截器的全局错误弹窗；其余状态码仍走统一错误处理。
// tlsMinVersion 取值 TLSv1_2 / TLSv1_3；mtls.caSecret 复用现有 TLS 证书列表的证书名。

export interface AlbListenerMtls {
  enabled: boolean;
  caSecret?: string;
}

export interface AlbListenerTls {
  key: string;
  http2: boolean;
  http3: boolean;
  hsts: boolean;
  tlsMinVersion: 'TLSv1_2' | 'TLSv1_3';
  mtls: AlbListenerMtls;
  writable?: boolean;
  message?: string;
  source?: string; // 后端返回的配置来源，仅展示用
}

// PUT 请求体：仅配置字段，key/writable/message/source 由后端返回。
export type AlbListenerTlsPayload = Pick<AlbListenerTls, 'http2' | 'http3' | 'hsts' | 'tlsMinVersion' | 'mtls'>;

// 获取监听 TLS/协议设置；端点不存在（404）时返回 null，供前端回退 localStorage。
export const getListenerTls = (key: string): Promise<AlbListenerTls | null> => {
  return request
    .get<any, any>(`/v1/listeners/${encodeURIComponent(key)}/tls`, {
      validateStatus: (s: number) => (s >= 200 && s < 300) || s === 404,
    })
    .then((res: any) => (is404Response(res) ? null : (res as AlbListenerTls)));
};

// 保存监听 TLS/协议设置；端点不存在（404）时返回 null，供前端回退 localStorage。
export const putListenerTls = (
  key: string,
  payload: AlbListenerTlsPayload,
): Promise<AlbListenerTls | null> => {
  return request
    .put<any, any>(`/v1/listeners/${encodeURIComponent(key)}/tls`, payload, {
      validateStatus: (s: number) => (s >= 200 && s < 300) || s === 404,
    })
    .then((res: any) => (is404Response(res) ? null : (res as AlbListenerTls)));
};

// ---- 全局连接超时（WebSocket/SSE/长连接空闲、请求总时长） ----
// 后端契约：GET/PUT /v1/listeners/connection-settings（higress-config downstream.idleTimeout/routeTimeout，秒）。
// idleTimeout：流/连接空闲超时，WS 静默超过该值即断开；0=不限；最大 86400。全局生效。
export interface AlbConnectionSettings {
  idleTimeout: number;
  routeTimeout: number;
  writable?: boolean;
  message?: string | null;
  source?: string | null;
  note?: string;
}

export type AlbConnectionSettingsPayload = Partial<Pick<AlbConnectionSettings, 'idleTimeout' | 'routeTimeout'>>;

export const getConnectionSettings = (): Promise<AlbConnectionSettings | null> => {
  return request
    .get<any, any>('/v1/listeners/connection-settings', {
      validateStatus: (s: number) => (s >= 200 && s < 300) || s === 404,
    })
    .then((res: any) => (is404Response(res) ? null : (res as AlbConnectionSettings)));
};

export const putConnectionSettings = (
  payload: AlbConnectionSettingsPayload,
): Promise<AlbConnectionSettings | null> => {
  return request
    .put<any, any>('/v1/listeners/connection-settings', payload, {
      validateStatus: (s: number) => (s >= 200 && s < 300) || s === 404,
    })
    .then((res: any) => (is404Response(res) ? null : (res as AlbConnectionSettings)));
};

// ---- 全局 XFF（X-Forwarded-For）处理 ----
// 后端契约：GET/PUT /v1/listeners/xff
// 响应体：{ enabled, mode, trustedHops, insertClientIp, insertTrueIp, writable, message, source }
// - enabled：是否开启 XFF 处理；
// - mode：append=追加建连IP（默认）/ preserve=保留原始XFF / rewrite=改写为真实客户端IP；
// - trustedHops：WAF/CDN 等前置代理层数（0-10），用于从 XFF 推导真实客户端 IP；
// - insertClientIp：插入 X-Client-IP（XFF 经信任跳数推导的真实 IP）；
// - insertTrueIp：插入 X-True-IP（与网关建连的对端 IP）。
// - writable=false：后端不可写，前端禁用保存并降级提示；
// - 404：端点不存在（后端未就绪），同样降级。这里用 validateStatus 容忍 404 并返回 null，
//   避免触发 request 拦截器的全局错误弹窗；其余状态码仍走统一错误处理。

export type AlbXffMode = 'append' | 'preserve' | 'rewrite';

export interface AlbListenerXff {
  enabled: boolean;
  mode: AlbXffMode;
  trustedHops: number; // 0-10
  insertClientIp: boolean;
  insertTrueIp: boolean;
  writable?: boolean;
  message?: string | null;
  source?: string | null; // 后端返回的配置来源，仅展示用
}

// PUT 请求体：仅配置字段，writable/message/source 由后端返回。
export type AlbListenerXffPayload = Pick<AlbListenerXff, 'enabled' | 'mode' | 'trustedHops' | 'insertClientIp' | 'insertTrueIp'>;

// 获取全局 XFF 配置；端点不存在（404）时返回 null，供前端降级提示。
export const getListenerXff = (): Promise<AlbListenerXff | null> => {
  return request
    .get<any, any>('/v1/listeners/xff', {
      validateStatus: (s: number) => (s >= 200 && s < 300) || s === 404,
    })
    .then((res: any) => (is404Response(res) ? null : (res as AlbListenerXff)));
};

// 保存全局 XFF 配置；端点不存在（404）时返回 null，供前端降级提示。
export const putListenerXff = (
  payload: AlbListenerXffPayload,
): Promise<AlbListenerXff | null> => {
  return request
    .put<any, any>('/v1/listeners/xff', payload, {
      validateStatus: (s: number) => (s >= 200 && s < 300) || s === 404,
    })
    .then((res: any) => (is404Response(res) ? null : (res as AlbListenerXff)));
};

// ---- ESA（阿里云边缘安全加速）真实客户端 IP 识别 ----
// 后端契约：GET/PUT /v1/listeners/esa-realip
// 响应体：{ enabled, headerName, accessLogPatched, writable, message, source }
// 浏览器与网关之间存在 ESA/CDN 时，TCP 对端为 ESA 边缘节点；ESA 通过请求头（默认 ali-real-client-ip）
// 传递访客真实 IP。开启后后端在 HTTP 过滤器链最前插入 Lua 过滤器，用该头重写
// x-envoy-external-address / X-Forwarded-For，并把解析出的客户端 IP 发布为 x-real-client-ip，
// 使 geo-ip / WAF / 限流 / XFF 头注入 / 访问日志均识别 ESA 访客 IP；无该头的请求保持原 XFF 行为。

export interface AlbEsaRealIp {
  enabled: boolean;
  headerName: string;
  accessLogPatched?: boolean;
  writable?: boolean;
  message?: string | null;
  source?: string | null;
}

export type AlbEsaRealIpPayload = Pick<AlbEsaRealIp, 'enabled' | 'headerName'>;

export const getEsaRealIp = (): Promise<AlbEsaRealIp | null> => {
  return request
    .get<any, any>('/v1/listeners/esa-realip', {
      validateStatus: (s: number) => (s >= 200 && s < 300) || s === 404,
    })
    .then((res: any) => (is404Response(res) ? null : (res as AlbEsaRealIp)));
};

export const putEsaRealIp = (
  payload: AlbEsaRealIpPayload,
): Promise<AlbEsaRealIp | null> => {
  return request
    .put<any, any>('/v1/listeners/esa-realip', payload, {
      validateStatus: (s: number) => (s >= 200 && s < 300) || s === 404,
    })
    .then((res: any) => (is404Response(res) ? null : (res as AlbEsaRealIp)));
};
