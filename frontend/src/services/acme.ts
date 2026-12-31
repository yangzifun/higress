import request from './request';

// ACME 自动签发（Let's Encrypt）服务：后端契约 base /v1/tls-certificates/acme（原生 ACME 实现，零第三方依赖，DNS-01）。
// DNS 侧一次配置三条记录（续期复用）：NS 委托 + glue A + CNAME，见 AcmeState.dnsRecords；
// GET "" / POST "/setup" / POST "/verify" / POST "/issue" / PUT "/auto" 均返回同一状态结构 AcmeState；
// POST "/issue" 为异步：立即返回 status='issuing'，前端需轮询 GET（每 3s，至 status=ok/error，超时 180s）；
// writable=false 或请求失败表示 ACME 服务未配置 / 不可达，前端应禁用面板操作并以 Alert 展示 message。
// 请求风格与 services/alb.ts 一致：复用 request 实例，错误由响应拦截器统一弹窗提示。

// CA 选择：生产 letsencrypt / 测试 letsencrypt_staging。
export type AcmeCa = 'letsencrypt' | 'letsencrypt_staging';

// 签发状态：idle 未签发 / issuing 异步签发中（需轮询）/ ok 签发成功 / error 签发失败（见 lastError）。
export type AcmeStatus = 'idle' | 'issuing' | 'ok' | 'error';

// 需在域名 DNS 服务商添加的记录（共三条：NS 委托 / glue A / CNAME）。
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
  dnsRecords?: AcmeDnsRecord[]; // 三条 DNS 记录：NS 委托 / glue A / CNAME
  cnameVerified?: boolean; // CNAME 记录是否验证通过
  nsVerified?: boolean; // NS 委托是否验证通过
  status?: AcmeStatus; // 签发状态；issuing 表示异步签发进行中，需轮询 GET
  lastError?: string; // status=error 时的错误原因
  lastCert?: AcmeLastCert | null;
  writable?: boolean;
  message?: string; // writable=false 时的不可用原因
}

// POST /setup 请求体：delegationZone / publicIp 可选，缺省由后端取默认值。
export interface AcmeSetupPayload {
  domains: string[];
  ca: AcmeCa;
  delegationZone?: string; // 委托子域
  publicIp?: string; // 网关公网 IP（用于 glue A 记录）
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

// 初始化 / 保存 ACME 配置（域名 + CA + 可选委托子域 / 网关公网 IP），返回最新状态。
export const setupAcme = (payload: AcmeSetupPayload): Promise<AcmeState> => {
  return request.post<any, AcmeState>(`${ACME_BASE}/setup`, payload);
};

// 验证 DNS 记录（CNAME + NS 委托），返回最新状态（见 cnameVerified / nsVerified）。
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
