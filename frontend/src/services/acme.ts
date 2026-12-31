import request from './request';

// ACME 自动签发（Let's Encrypt）服务：后端契约 base /v1/tls-certificates/acme（原生 ACME 实现，零第三方依赖，DNS-01）。
// DNS 验证方式 dnsProvider：self 自建 DNS 服务（NS 委托 + glue A + CNAME 三条记录）/ cloudflare Cloudflare 代签发（仅 CNAME 一条，TXT 由后端自动写入 CF）/ worker Worker 代签（DCV，仅 CNAME 一条，TXT 由 DCV Worker 自动应答）；
// 记录见 AcmeState.dnsRecords，一次配置续期复用；
// 多 CA 机构：GET 返回 caOptions（value/label/requiresEab）/ caRequiresEab / eabConfigured；requiresEab=true 的机构需随 setup 提交 eabKid / eabHmac（已配置时留空保持不变）。
// GET "" / POST "/setup" / POST "/verify" / POST "/issue" / PUT "/auto" 均返回同一状态结构 AcmeState；
// POST "/issue" 为异步：立即返回 status='issuing'，前端需轮询 GET（每 3s，至 status=ok/error，超时 180s）；
// writable=false 或请求失败表示 ACME 服务未配置 / 不可达，前端应禁用面板操作并以 Alert 展示 message。
// 请求风格与 services/alb.ts 一致：复用 request 实例，错误由响应拦截器统一弹窗提示。

// CA 选择：内置生产 letsencrypt / 测试 letsencrypt_staging；后端 caOptions 可返回更多机构（如 ZeroSSL），故放宽为 string。
export type AcmeCa = string;

// CA 机构选项（GET status 的 caOptions）：value 机构标识 / label 展示名 / requiresEab 是否需 EAB 凭据。
export interface AcmeCaOption {
  value: string;
  label: string;
  requiresEab?: boolean; // 是否需 External Account Binding（EAB Key ID + HMAC Key）；缺省视为不需要
}

// 签发状态：idle 未签发 / issuing 异步签发中（需轮询）/ ok 签发成功 / error 签发失败（见 lastError）。
export type AcmeStatus = 'idle' | 'issuing' | 'ok' | 'error';

// DNS 验证方式：self 自建 DNS 服务（NS 委托 + glue A + CNAME）/ cloudflare Cloudflare 代签发（仅 CNAME 委托）/ worker Worker 代签（DCV，仅 CNAME 委托）。
export type AcmeDnsProvider = 'self' | 'cloudflare' | 'worker';

// 需在域名 DNS 服务商添加的记录（self：NS 委托 / glue A / CNAME 三条；cloudflare / worker：仅 CNAME 一条）。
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
  caOptions?: AcmeCaOption[]; // 支持的 CA 机构列表（后端驱动）；未返回时前端回落内置生产/测试两项
  caRequiresEab?: boolean; // 当前已保存 CA 是否需 EAB
  eabConfigured?: boolean; // EAB 凭据是否已配置（true 时 setup 的 eabKid/eabHmac 留空保持不变）
  delegationZone?: string; // 委托子域（NS 委托目标，默认 acme.sunglowsec.com）
  publicIp?: string; // 网关公网 IP（用于 glue A 记录）
  dnsProvider?: AcmeDnsProvider; // DNS 验证方式；缺省视为 self
  cfProxyDomain?: string; // Cloudflare 托管域名（cloudflare 模式，如 example.com）
  cfZone?: string; // Cloudflare zone（共用 zone 时系统生成随机挑战子域名）
  cfTokenConfigured?: boolean; // CF API Token 是否已配置（true 时 setup 的 cfApiToken 留空保持不变）
  dcvWorkerUrl?: string; // DCV Worker 服务地址（worker 模式，默认 https://dcv.yangzifun.org）
  dcvWorkerConfigured?: boolean; // DCV 共享密钥是否已配置（true 时 setup 的 dcvWorkerKey 留空保持不变）
  dnsRecords?: AcmeDnsRecord[]; // DNS 记录：self 三条（NS 委托 / glue A / CNAME）；cloudflare / worker 仅 CNAME（worker 为 _acme-challenge.<域名> → 随机子域）
  cnameVerified?: boolean; // CNAME 记录是否验证通过
  nsVerified?: boolean; // NS 委托是否验证通过（仅 self 模式需要；cloudflare 模式忽略）
  status?: AcmeStatus; // 签发状态；issuing 表示异步签发进行中，需轮询 GET
  lastError?: string; // status=error 时的错误原因
  lastCert?: AcmeLastCert | null;
  writable?: boolean;
  message?: string; // writable=false 时的不可用原因
}

// POST /setup 请求体：部分更新，所有字段均可选，省略的字段后端保留当前值：
// - 系统设置「证书签发」子页仅提交签发配置（ca / dnsProvider / cf* / eab*），不传 domains，后端保留已保存域名；
// - 证书签发向导仅提交 domains，后端保留已保存的 CA / DNS 验证方式 / Cloudflare / EAB 配置。
// delegationZone / publicIp 可选（self 模式），缺省由后端取默认值；
// dnsProvider / cfProxyDomain / cfApiToken 可选：cloudflare 模式需 cfZone/cfProxyDomain，cfApiToken 需 Zone.DNS 编辑权限（已配置时留空保持不变）；
// dcvWorkerUrl / dcvWorkerKey 可选：worker 模式使用，dcvWorkerUrl 缺省取默认 https://dcv.yangzifun.org，dcvWorkerKey 已配置时留空保持不变；
// eabKid / eabHmac 可选：requiresEab=true 的机构需要（已配置时留空保持不变，留空字段省略不提交）。
export interface AcmeSetupPayload {
  domains?: string[]; // 证书域名；省略时后端保留已保存域名（系统设置仅更新签发配置）
  ca?: AcmeCa; // CA 机构；省略时后端保留已保存 CA（签发向导仅更新域名）
  delegationZone?: string; // 委托子域
  publicIp?: string; // 网关公网 IP（用于 glue A 记录）
  dnsProvider?: AcmeDnsProvider; // DNS 验证方式，缺省 self
  cfProxyDomain?: string; // Cloudflare 托管域名（cloudflare 模式必填）
  cfZone?: string; // Cloudflare zone；提供时后端生成随机挑战子域名（隔离多系统）
  cfApiToken?: string; // CF API Token（Zone.DNS 编辑权限；已配置时留空保持不变）
  dcvWorkerUrl?: string; // DCV Worker 服务地址（worker 模式；留空使用后端默认 https://dcv.yangzifun.org）
  dcvWorkerKey?: string; // DCV 共享密钥（worker 模式；已配置时留空保持不变，后端不回显）
  eabKid?: string; // EAB Key ID（requiresEab=true 的机构需要；已配置时留空保持不变）
  eabHmac?: string; // EAB HMAC Key（同上；后端不回显）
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

// 初始化 / 保存 ACME 配置（部分更新：省略字段保留现值）。系统设置子页仅传签发配置（ca/dnsProvider/cf/eab），
// 签发向导仅传 domains；self 可选委托子域 / 公网 IP，cloudflare 需 CF zone / API Token。返回最新状态。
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
