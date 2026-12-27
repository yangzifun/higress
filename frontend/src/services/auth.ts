// 认证页服务层：复用现有插件实例 API（/v1/{global|domains|routes}/plugin-instances/{name}），不新增后端。
// 实例读写语义与 services/alb.ts 完全一致（getGlobalInstance/putGlobalInstance/getScopedInstance/putScopedInstance），
// 此处直接 re-export，避免重复实现端点拼接逻辑；消费者/域名/路由 likewise 复用现有服务。
//
// 重要后端约束（见 WasmPluginInstancesController / ConsumerServiceImpl）：
// 1) GET/PUT plugin-instances 仅作用于 internal=false 的实例；internal=true 的实例不可通过该端点更新。
// 2) key-auth 的全局实例由「消费者」服务以 internal=true 管理，凭证只写不回显（GET /v1/consumers 不返回 values）。
//    因此认证页对 key-auth 全局实例的读写是一份独立的非 internal 实例，消费者凭证仍建议在「消费者」页维护。

export {
  getGlobalInstance,
  putGlobalInstance,
  getScopedInstance,
  putScopedInstance,
} from './alb';
export type { AlbPluginInstance, AlbPluginInstancePayload, AlbInstanceScope } from './alb';

// 作用域目标与消费者绑定复用现有服务。
export { getConsumers } from './consumer';
export { getGatewayDomains } from './domain';
export { getGatewayRoutes } from './route';

// 认证页支持的插件（名称与后端 BuiltInPluginName / wasm 插件一致）。
export type AuthPluginName =
  | 'jwt-auth'
  | 'oidc'
  | 'basic-auth'
  | 'key-auth'
  | 'hmac-auth'
  | 'ext-auth'
  | 'opa';

export interface AuthPluginMeta {
  name: AuthPluginName;
  label: string;
  // 简介取自各插件 README（执行阶段均为认证阶段）。
  summary: string;
}

// 字段以各自 README 为准，不臆造：
// jwt-auth(wasm-cpp)  : consumers[{name,issuer,jwks,from_headers,from_params,from_cookies,clock_skew_seconds,keep_token}] + global_auth；域名/路由级 allow。
// oidc(wasm-go)       : client_id/client_secret/oidc_issuer_url/redirect_url/scope/service_name/service_port/service_host/cookie_*/match_* 等。
// basic-auth(wasm-cpp): consumers[{name,credential}] + global_auth；域名/路由级 allow。
// key-auth(wasm-cpp)  : consumers[{name,credential}]/keys/in_query/in_header + global_auth；域名/路由级 allow。
// hmac-auth(wasm-cpp) : consumers[{name,key,secret}]/date_offset + global_auth；域名/路由级 allow。
// ext-auth(wasm-go)   : http_service{endpoint_mode,endpoint{service_name,service_port,service_host,path_prefix/path,request_method},timeout,...}
//                       + failure_mode_allow/failure_mode_allow_header_add/status_on_error/match_type/match_list。
// opa(wasm-go)        : policy/timeout/serviceSource/serviceName/servicePort/namespace/host。
export const AUTH_PLUGINS: AuthPluginMeta[] = [
  {
    name: 'jwt-auth',
    label: 'JWT 认证',
    summary: '基于 JWT 的认证鉴权（优先级 340）。全局配置 consumers（name/issuer/jwks/from_headers 等）与 global_auth；域名/路由级配置 allow 鉴权。',
  },
  {
    name: 'oidc',
    label: 'OIDC 认证',
    summary: 'OpenID Connect 认证（优先级 350）。需配置 client_id/client_secret/oidc_issuer_url/redirect_url/scope 及 OIDC 服务 service_name/service_port 等。',
  },
  {
    name: 'basic-auth',
    label: 'Basic 认证',
    summary: 'HTTP Basic Auth 认证鉴权（优先级 320）。全局配置 consumers（name/credential，凭证为「用户名:密码」）与 global_auth；域名/路由级配置 allow。',
  },
  {
    name: 'key-auth',
    label: 'Key 认证',
    summary: '基于 API Key 的认证鉴权（优先级 310）。全局配置 consumers（name/credential）、keys、in_query/in_header 与 global_auth；域名/路由级配置 allow。',
  },
  {
    name: 'hmac-auth',
    label: 'HMAC 认证',
    summary: '基于 HMAC 签名的认证鉴权（优先级 330）。全局配置 consumers（name/key/secret）与 date_offset、global_auth；域名/路由级配置 allow。',
  },
  {
    name: 'ext-auth',
    label: '外部认证',
    summary: '调用外部授权服务认证鉴权（优先级 360）。核心为 http_service（endpoint_mode/endpoint/timeout），支持 failure_mode_allow、status_on_error 与黑白名单 match_list。',
  },
  {
    name: 'opa',
    label: 'OPA 策略',
    summary: 'OPA 策略控制（优先级 225）。需配置 policy、timeout、serviceSource（k8s/nacos/ip/route）及对应的 serviceName/servicePort/namespace/host。',
  },
];
