import request from './request';

// 运维服务：IaC 导入导出（/v1/ops/*）与操作审计（/v1/observability/audit）。
// 后端契约（backend-complete 确认）：端点走控制台统一 Response 包裹 {success, message, data}，
// request.tsx 响应拦截器会解包 data.data，因此这里函数拿到的是 data 部分。

// GET /v1/ops/export → YAML 多文档字符串（Response<String>，Content-Type 仍为 application/json）。
// 解包后直接是 "---\napiVersion:..." 文本；兼容未解包时取 res.data。
export const exportOpsBundle = (): Promise<string> => {
  return request.get<any, any>('/v1/ops/export').then((res: any) => {
    if (typeof res === 'string') return res;
    if (res && typeof res.data === 'string') return res.data;
    return '';
  });
};

// 导入失败明细：逐资源 apply，单个失败不中断后续资源。
export interface OpsImportFailure {
  kind?: string;
  name?: string;
  reason?: string;
  [key: string]: any;
}

// POST /v1/ops/import {bundle} → {total, success(成功条数，数字), failed}。
// 部分失败时 HTTP 仍 200（外层 success=true），按 success/failed 判断；
// bundle 为空 / 解析不出任何资源 / 含不支持的 kind → 400 ValidationException（全局异常弹窗）。
export interface OpsImportResult {
  total?: number;
  success?: number;
  failed?: OpsImportFailure[];
  [key: string]: any;
}

export const importOpsBundle = (bundle: string): Promise<OpsImportResult> => {
  return request.post<any, OpsImportResult>('/v1/ops/import', { bundle });
};

// 审计记录：仅记录写操作 POST/PUT/DELETE，最新在前；
// time 为 ISO-8601 带时区偏移字符串（如 2026-12-27T21:55:18+08:00）；user 未登录为 "anonymous"；
// status 为响应码（额外字段，可选展示）。
export interface AuditRecord {
  time: string;
  user: string;
  method: string;
  path: string;
  status?: number;
  [key: string]: any;
}

// GET /v1/observability/audit?limit=N → Array<AuditRecord>，默认取最新 100 条。
export const getAuditLogs = (limit = 100): Promise<AuditRecord[]> => {
  return request.get<any, any>('/v1/observability/audit', { params: { limit } }).then((res: any) => {
    if (Array.isArray(res)) return res as AuditRecord[];
    if (res && Array.isArray(res.data)) return res.data as AuditRecord[];
    return [];
  });
};
