import request from './request';

// ACME 自动签发服务：后端契约 base /v1/tls-certificates/acme（原生 ACME 实现，零第三方依赖，DNS-01）。
// DNS 验证方式仅支持 worker Worker 代签（DCV，仅 CNAME 一条，TXT 由 DCV Worker 自动应答）；
// 历史版本的 self 自建 DNS / cloudflare 代签发已移除（类型与字段保留兼容，前端不再提供入口）；
// 记录见 AcmeState.dnsRecords，一次配置续期复用；
// 多 CA 机构：GET 返回 caOptions（value/label/requiresEab）/ caRequiresEab / eabConfigured；CA 由签发向导每次签发时选定（单值），
// requiresEab=true 的机构需随 setup 提交 eabKid / eabHmac（已配置时留空保持不变）。
// GET "" / POST "/setup" / POST "/verify" / POST "/issue" / PUT "/auto" / POST "/auto-issue" 均返回同一状态结构 AcmeState；
// POST "/issue" 为异步：立即返回 status='issuing'，前端需轮询 GET（每 3s，至 status=ok/error，超时 180s）；
// GET "/jobs" 返回签发任务列表 AcmeJob[]（pending/issuing/ok/error），证书列表页每 60s 轮询展示；
// DELETE "/jobs/{id}" 删除单条签发任务（证书列表页删除仅任务行：签发中 / 失败 / 证书不在列表的成功记录）；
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

// DNS 验证方式：仅支持 worker Worker 代签（DCV，仅 CNAME 委托）。
// 历史版本曾支持 self / cloudflare，现已移除；保留类型导出以兼容旧引用，后端旧值一律按 worker 对待。
export type AcmeDnsProvider = 'worker';

// 需在域名 DNS 服务商添加的记录（worker：仅 CNAME 一条，_acme-challenge.<域名> → Worker 托管子域）。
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

// ACME 状态：GET 与所有写操作（setup/verify/issue/auto/auto-issue）均返回该结构。
export interface AcmeState {
  configured: boolean;
  enabled: boolean; // 自动续期开关
  autoListen?: boolean; // 签发后自动监听域名（为域名启用 HTTPS 并绑定证书）
  autoIssue?: boolean; // DNS 验证通过后自动签发（后端每 60s 自动验证 pending 的 CNAME，通过后自动签发；缺省 true）
  domains: string[];
  ca: AcmeCa;
  keyType?: string; // 已保存的证书密钥类型（setup 提交；后端返回时向导回填，缺省 RSA-2048）
  caOptions?: AcmeCaOption[]; // 支持的 CA 机构列表（后端驱动）；未返回时前端回落内置生产/测试两项
  caRequiresEab?: boolean; // 当前已保存 CA 是否需 EAB
  eabConfigured?: boolean; // EAB 凭据是否已配置（true 时 setup 的 eabKid/eabHmac 留空保持不变）
  delegationZone?: string; // 委托子域（历史 self 模式字段，保留兼容）
  publicIp?: string; // 网关公网 IP（历史 self 模式 glue A 记录字段，保留兼容）
  dnsProvider?: AcmeDnsProvider; // DNS 验证方式；仅 worker（DCV），缺省视为 worker
  cfProxyDomain?: string; // 历史 cloudflare 模式字段，保留兼容（前端不再使用）
  cfZone?: string; // 历史 cloudflare 模式字段，保留兼容（前端不再使用）
  cfTokenConfigured?: boolean; // 历史 cloudflare 模式字段，保留兼容（前端不再使用）
  dcvWorkerUrl?: string; // DCV Worker 服务地址（默认 https://dcv.yangzifun.org）
  dcvWorkerConfigured?: boolean; // DCV 共享密钥是否已配置（true 时 setup 的 dcvWorkerKey 留空保持不变）
  dnsRecords?: AcmeDnsRecord[]; // DNS 记录：worker 仅 CNAME（_acme-challenge.<域名> → Worker 托管子域）
  cnameVerified?: boolean; // CNAME 记录是否验证通过
  nsVerified?: boolean; // NS 委托是否验证通过（历史 self 模式字段；worker 模式忽略）
  status?: AcmeStatus; // 签发状态；issuing 表示异步签发进行中，需轮询 GET
  lastError?: string; // status=error 时的错误原因
  lastCert?: AcmeLastCert | null;
  writable?: boolean;
  message?: string; // writable=false 时的不可用原因
}

// POST /setup 请求体：部分更新，所有字段均可选，省略的字段后端保留当前值：
// - 系统设置「证书签发」子页仅提交签发配置（ca / dnsProvider:'worker' / dcvWorker* / eab*），不传 domains，后端保留已保存域名；
// - 证书签发向导提交 domains + ca（每次签发选定一个 CA，ca 必填单值，缺省 letsencrypt）+ dnsProvider:'worker'，
//   requiresEab=true 的机构按需附带 eabKid / eabHmac（留空省略）；DCV Worker 配置仍在系统设置维护。
// dnsProvider 固定 'worker'（仅支持 DCV）；
// dcvWorkerUrl / dcvWorkerKey 可选：dcvWorkerUrl 缺省取默认 https://dcv.yangzifun.org，dcvWorkerKey 已配置时留空保持不变；
// eabKid / eabHmac 可选：requiresEab=true 的机构需要（已配置时留空保持不变，留空字段省略不提交）；
// delegationZone / publicIp / cf* 为历史 self / cloudflare 模式字段，保留兼容，前端不再提交。
export interface AcmeSetupPayload {
  domains?: string[]; // 证书域名；省略时后端保留已保存域名（系统设置仅更新签发配置）
  ca?: AcmeCa; // CA 机构；省略时后端保留已保存 CA（系统设置部分更新）；签发向导每次签发必填单值
  autoIssue?: boolean; // DNS 验证通过后自动签发（缺省 true；省略时后端保留当前值）
  delegationZone?: string; // 委托子域（历史 self 模式字段，保留兼容）
  publicIp?: string; // 网关公网 IP（历史 self 模式字段，保留兼容）
  dnsProvider?: AcmeDnsProvider; // DNS 验证方式，固定 'worker'（DCV）
  cfProxyDomain?: string; // 历史 cloudflare 模式字段，保留兼容（前端不再提交）
  cfZone?: string; // 历史 cloudflare 模式字段，保留兼容（前端不再提交）
  cfApiToken?: string; // 历史 cloudflare 模式字段，保留兼容（前端不再提交）
  dcvWorkerUrl?: string; // DCV Worker 服务地址（留空使用后端默认 https://dcv.yangzifun.org）
  dcvWorkerKey?: string; // DCV 共享密钥（已配置时留空保持不变，后端不回显）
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

// 签发任务（GET /jobs 列表项）：setup 成功生成代签记录后即产生 status='pending' 的任务，issue 复用该任务转 issuing→ok/error。
export interface AcmeJob {
  id: string; // 任务 ID
  domains: string[]; // 证书域名
  ca: AcmeCa; // CA 机构
  keyType?: string; // 证书密钥类型（RSA-2048 / RSA-4096 / ECC-P256 / ECC-P384；后端返回时优先展示）
  status: AcmeStatus | 'pending'; // pending 待签发（setup 已生成代签记录）/ issuing 签发中 / ok 成功 / error 失败
  createdAt?: string | number; // 创建时间（后端返回 epoch 毫秒；兼容 ISO 字符串）
  updatedAt?: string | number; // 更新时间（同上）
  error?: string; // status=error 时的失败原因
  certName?: string; // 签发成功后生成的证书名
}

const ACME_BASE = '/v1/tls-certificates/acme';

// 获取 ACME 状态（异步签发期间也用于轮询）。
export const getAcmeState = (): Promise<AcmeState> => {
  return request.get<any, AcmeState>(ACME_BASE);
};

// 初始化 / 保存 ACME 配置（部分更新：省略字段保留现值）。系统设置子页仅传签发配置（ca/dnsProvider:'worker'/dcvWorker*/eab），
// 签发向导传 domains + ca + dnsProvider:'worker'（每次签发选定一个 CA，EAB 机构附带 eabKid/eabHmac）。返回最新状态。
export const setupAcme = (payload: AcmeSetupPayload): Promise<AcmeState> => {
  return request.post<any, AcmeState>(`${ACME_BASE}/setup`, payload);
};

// 验证 DNS 记录（worker：仅 CNAME），返回最新状态（见 cnameVerified；nsVerified 为历史字段，worker 忽略）。
export const verifyAcmeDns = (): Promise<AcmeState> => {
  return request.post<any, AcmeState>(`${ACME_BASE}/verify`);
};

// 从 DCV Worker 回读（/v1/lookup）服务端生成的委托子域并刷新 dnsRecords；解析值始终由 DCV 生成。
export const refreshAcmeDns = (): Promise<AcmeState> => {
  return request.post<any, AcmeState>(`${ACME_BASE}/refresh-dns`);
};

// 立即签发证书（异步）：返回 status='issuing'，需轮询 getAcmeState 至 ok/error（见 lastCert / lastError）。
export const issueAcme = (): Promise<AcmeState> => {
  return request.post<any, AcmeState>(`${ACME_BASE}/issue`);
};

// 开启 / 关闭自动续期与签发后自动监听域名，返回最新状态。
export const setAcmeAuto = (payload: AcmeAutoPayload): Promise<AcmeState> => {
  return request.put<any, AcmeState>(`${ACME_BASE}/auto`, payload);
};

// 开启 / 关闭「DNS 验证通过后自动签发」（POST /auto-issue）：后端每 60s 自动验证 pending 任务的 CNAME，
// 验证通过后自动签发（pending→issuing→ok），无需手动点击验证/签发；返回最新状态。
export const setAcmeAutoIssue = (payload: { autoIssue: boolean }): Promise<AcmeState> => {
  return request.post<any, AcmeState>(`${ACME_BASE}/auto-issue`, payload);
};

// 获取当前已签发的证书内容（PEM）。
export const getAcmeCert = (): Promise<AcmeCert> => {
  return request.get<any, AcmeCert>(`${ACME_BASE}/cert`);
};

// 获取签发任务列表（签发记录：pending/issuing/ok/error），供证书列表页统一证书列表轮询展示。
export const getAcmeJobs = (): Promise<AcmeJob[]> => {
  return request.get<any, AcmeJob[]>(`${ACME_BASE}/jobs`);
};

// 删除单条签发任务（DELETE /jobs/{id}）：证书列表页删除仅任务行（签发中 / 失败 / 证书不在列表的成功记录）。
// 已生成真实证书的行应优先 deleteTlsCertificate(certName)，再按需清理本任务。
export const deleteAcmeJob = (id: string): Promise<any> => {
  return request.delete<any, any>(`${ACME_BASE}/jobs/${id}`);
};
