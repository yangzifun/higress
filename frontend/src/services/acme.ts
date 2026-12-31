import request from './request';

// ACME 自动签发（Let's Encrypt）服务：后端契约 base /v1/tls-certificates/acme（原生 ACME 实现，零第三方依赖，DNS-01）。
// DNS 验证方式 dnsProvider：self 自建 DNS 服务（NS 委托 + glue A + CNAME 三条记录）/ cloudflare Cloudflare 代签发（仅 CNAME 一条，TXT 由后端自动写入 CF）；
// 记录见 AcmeState.dnsRecords，一次配置续期复用；
// GET "" / POST "/setup" / POST "/verify" / POST "/issue" / PUT "/auto" 均返回同一状态结构 AcmeState；
// POST "/issue" 为异步：立即返回 status='issuing'，前端需轮询 GET（每 3s，至 status=ok/error，超时 180s）；
// writable=false 或请求失败表示 ACME 服务未配置 / 不可达，前端应禁用面板操作并以 Alert 展示 message。
// 请求风格与 services/alb.ts 一致：复用 request 实例，错误由响应拦截器统一弹窗提示。

// CA 选择：生产 letsencrypt / 测试 letsencrypt_staging。
export type AcmeCa = 'letsencrypt' | 'letsencrypt_staging';

// 签发状态：idle 未签发 / issuing 异步签发中（需轮询）/ ok 签发成功 / error 签发失败（见 lastError）。
export type AcmeStatus = 'idle' | 'issuing' | 'ok' | 'error';

// DNS 验证方式：self 自建 DNS 服务（NS 委托 + glue A + CNAME）/ cloudflare Cloudflare 代签发（仅 CNAME 委托）。
export type AcmeDnsProvider = 'self' | 'cloudflare';

// 需在域名 DNS 服务商添加的记录（self：NS 委托 / glue A / CNAME 三条；cloudflare：仅 CNAME 一条）。
export interface AcmeDnsRecord {
  host: string; // 主机记录
  type: string; // 记录类型：NS / A / CNAME
  value: string; // 记录值
  purpose?: string; // 用途说明
}

// 最近一次签发的证书摘要。
export interface AcmeLastCert {
  notAfter?: string;
  domains?: string[];
  issuer?: string;
}

// ACME 状态：GET 与所有写操作（setup/verify/issue/auto）均返回该结构。
export interface AcmeState {
  configured: boolean;
  enabled: boolean; // 自动续期开关
  autoListen?: boolean; // 签发后自动监听域名（为域名启用 HTTPS 并绑定证书）
  domains: string[];
  ca: AcmeCa;
  delegationZone?: string; // 委托子域（NS 委托目标，默认 acme.sunglowsec.com）
  publicIp?: string; // 网关公网 IP（用于 glue A 记录）
  dnsProvider?: AcmeDnsProvider; // DNS 验证方式；缺省视为 self
  cfProxyDomain?: string; // Cloudflare 托管域名（cloudflare 模式，如 example.com）
  cfZone?: string; // Cloudflare zone（共用 zone 时系统生成随机挑战子域名）
  cfTokenConfigured?: boolean; // CF API Token 是否已配置（true 时 setup 的 cfApiToken 留空保持不变）
  dnsRecords?: AcmeDnsRecord[]; // DNS 记录：self 三条（NS 委托 / glue A / CNAME）；cloudflare 仅 CNAME
  cnameVerified?: boolean; // CNAME 记录是否验证通过
  nsVerified?: boolean; // NS 委托是否验证通过（仅 self 模式需要；cloudflare 模式忽略）
  status?: AcmeStatus; // 签发状态；issuing 表示异步签发进行中，需轮询 GET
  lastError?: string; // status=error 时的错误原因
  lastCert?: AcmeLastCert | null;
  writable?: boolean;
  message?: string; // writable=false 时的不可用原因
}

// POST /setup 请求体：delegationZone / publicIp 可选（self 模式），缺省由后端取默认值；
// dnsProvider / cfProxyDomain / cfApiToken 可选：cloudflare 模式需 cfProxyDomain，cfApiToken 需 Zone.DNS 编辑权限（已配置时留空保持不变）。
export interface AcmeSetupPayload {
  domains: string[];
  ca: AcmeCa;
  delegationZone?: string; // 委托子域
  publicIp?: string; // 网关公网 IP（用于 glue A 记录）
  dnsProvider?: AcmeDnsProvider; // DNS 验证方式，缺省 self
  cfProxyDomain?: string; // Cloudflare 托管域名（cloudflare 模式必填）
  cfZone?: string; // Cloudflare zone；提供时后端生成随机挑战子域名（隔离多系统）
  cfApiToken?: string; // CF API Token（Zone.DNS 编辑权限；已配置时留空保持不变）
}

// PUT /auto 请求体：enabled 自动续期；autoListen 签发后自动监听域名。
export interface AcmeAutoPayload {
  enabled: boolean;
  autoListen?: boolean;
}

// GET /cert 返回的证书内容（PEM）。
export interface AcmeCert {
  crt: string;
  key: string;
  notAfter?: string;
  domains?: string[];
}

const ACME_BASE = '/v1/tls-certificates/acme';

// 获取 ACME 状态（异步签发期间也用于轮询）。
export const getAcmeState = (): Promise<AcmeState> => {
  return request.get<any, AcmeState>(ACME_BASE);
};

// 初始化 / 保存 ACME 配置（域名 + CA + DNS 验证方式；self 可选委托子域 / 公网 IP，cloudflare 需 CF 托管域名 / API Token），返回最新状态。
export const setupAcme = (payload: AcmeSetupPayload): Promise<AcmeState> => {
  return request.post<any, AcmeState>(`${ACME_BASE}/setup`, payload);
};

// 验证 DNS 记录（self：CNAME + NS 委托；cloudflare：仅 CNAME），返回最新状态（见 cnameVerified / nsVerified）。
export const verifyAcmeDns = (): Promise<AcmeState> => {
  return request.post<any, AcmeState>(`${ACME_BASE}/verify`);
};

// 立即签发证书（异步）：返回 status='issuing'，需轮询 getAcmeState 至 ok/error（见 lastCert / lastError）。
export const issueAcme = (): Promise<AcmeState> => {
  return request.post<any, AcmeState>(`${ACME_BASE}/issue`);
};

// 开启 / 关闭自动续期与签发后自动监听域名，返回最新状态。
export const setAcmeAuto = (payload: AcmeAutoPayload): Promise<AcmeState> => {
  return request.put<any, AcmeState>(`${ACME_BASE}/auto`, payload);
};

// 获取当前已签发的证书内容（PEM）。
export const getAcmeCert = (): Promise<AcmeCert> => {
  return request.get<any, AcmeCert>(`${ACME_BASE}/cert`);
};
