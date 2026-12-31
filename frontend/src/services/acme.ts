import request from './request';

// ACME 自动签发（Let's Encrypt）服务：后端契约 base /v1/tls-certificates/acme（certd 集成，DNS-01 + CNAME 代理）。
// GET "" / POST "/setup" / POST "/verify" / POST "/issue" / PUT "/auto" 均返回同一状态结构 AcmeState；
// writable=false 或请求失败表示 certd 未配置 / 不可达，前端应禁用面板操作并以 Alert 展示 message。
// 请求风格与 services/alb.ts 一致：复用 request 实例，错误由响应拦截器统一弹窗提示。

// CA 选择：生产 letsencrypt / 测试 letsencrypt_staging。
export type AcmeCa = 'letsencrypt' | 'letsencrypt_staging';

// CNAME 代理记录：hostRecord 形如 _acme-challenge.<主域名>，recordValue 为 CNAME 记录值。
export interface AcmeCname {
  hostRecord?: string;
  recordValue?: string;
  status?: string;
  verified?: boolean;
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
  cname?: AcmeCname;
  pipelineId?: string;
  lastCert?: AcmeLastCert | null;
  writable?: boolean;
  message?: string; // writable=false 时的不可用原因
}

// POST /setup 请求体。
export interface AcmeSetupPayload {
  domains: string[];
  ca: AcmeCa;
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

// 获取 ACME 状态。
export const getAcmeState = (): Promise<AcmeState> => {
  return request.get<any, AcmeState>(ACME_BASE);
};

// 初始化 / 保存 ACME 配置（域名 + CA），返回最新状态。
export const setupAcme = (payload: AcmeSetupPayload): Promise<AcmeState> => {
  return request.post<any, AcmeState>(`${ACME_BASE}/setup`, payload);
};

// 验证 CNAME 记录，返回最新状态（见 cname.verified）。
export const verifyAcmeCname = (): Promise<AcmeState> => {
  return request.post<any, AcmeState>(`${ACME_BASE}/verify`);
};

// 立即签发证书，返回最新状态（见 lastCert）。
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
