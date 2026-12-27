import axios from 'axios';
import request from './request';

// 可观测（访问日志 / 链路追踪）服务层。
// 后端 ObservabilityController 统一 Response {success,message,data} 包裹，
// request.tsx 响应拦截器解包 data.data，这里直接拿到业务对象。
// 操作审计接口由 services/ops.ts 封装（fe-nav-ops），此处不重复封装。

export interface AccessLogEntry {
  time: string; // ISO-8601（带时区偏移），最新在前
  host: string;
  path: string;
  route: string;
  method: string;
  status: number;
  upstream: string;
  flags?: string;
  duration?: number; // 请求耗时（毫秒）
  [key: string]: any;
}

export interface LogQuery {
  limit?: number;
  host?: string;
  path?: string;
  status?: number;
  route?: string;
}

export const getObservabilityLogs = (q: LogQuery = {}): Promise<AccessLogEntry[]> => {
  const params: Record<string, string> = {};
  if (q.limit) params.limit = String(q.limit);
  if (q.host) params.host = q.host;
  if (q.path) params.path = q.path;
  if (typeof q.status === 'number') params.status = String(q.status);
  if (q.route) params.route = q.route;
  return request.get<any, AccessLogEntry[]>('/v1/observability/logs', { params });
};

export interface TracingConfig {
  enabled: boolean;
  sampling: number; // 0~100 百分比
  writable?: boolean; // false 表示只读（后端未开放写入）
  message?: string | null; // 只读等场景的说明文案
}

export const getTracingConfig = (): Promise<TracingConfig> =>
  request.get<any, TracingConfig>('/v1/observability/tracing');

// PUT body 支持部分字段；不可写时后端返回 writable=false + message（不报 500）。
export const putTracingConfig = (body: { enabled?: boolean; sampling?: number }): Promise<TracingConfig> =>
  request.put<any, TracingConfig>('/v1/observability/tracing', body);

// ---- 告警评估数据源 ----

export interface MetricsStats {
  qps: number | null; // 请求速率（次/秒）
  rate403: number | null; // 403 拦截速率（次/秒）
  p99: number | null; // P99 延迟（毫秒）
}

const toNum = (v: any): number | null => {
  const n = typeof v === 'string' ? parseFloat(v) : v;
  return typeof n === 'number' && Number.isFinite(n) ? n : null;
};

// 兼容裸数值与 Prometheus 即时结果 {data:{result}} / {result} 两种形态。
const promScalar = (v: any): number | null => {
  if (v == null) return null;
  if (typeof v === 'number' || typeof v === 'string') return toNum(v);
  const result = (v.data && v.data.result) || v.result;
  if (Array.isArray(result) && result.length && result[0] && result[0].value) {
    return toNum(result[0].value[1]);
  }
  return null;
};

const pick = (obj: any, keys: string[]): number | null => {
  for (const k of keys) {
    if (obj && obj[k] !== undefined) {
      const n = promScalar(obj[k]);
      if (n !== null) return n;
    }
  }
  return null;
};

// 可选聚合端点 /v1/metrics/stats：用原生 axios 静默探测（携带 token），
// 404/失败返回 null，避免 request.tsx 拦截器在 30s 轮询场景反复弹全局错误框。
// 端点不存在时告警页回退到 services/metrics.ts 的 instant PromQL 查询。
export async function getMetricsStats(): Promise<MetricsStats | null> {
  try {
    const baseURL = process.env.ICE_CORE_MODE === 'development' ? '/api' : '';
    const token = localStorage.getItem('token');
    const res = await axios.get(`${baseURL}/v1/metrics/stats`, {
      timeout: 8000,
      params: { ts: Date.now() },
      headers: token ? { Authorization: token } : undefined,
    });
    const body = res && res.data;
    if (!body || typeof body !== 'object') return null;
    const stats: MetricsStats = {
      qps: pick(body, ['qps', 'QPS']),
      rate403: pick(body, ['rate403', 'block403', 'rate_403', 'forbiddenRate']),
      p99: pick(body, ['p99', 'p99Ms', 'p99_ms', 'latencyP99']),
    };
    if (stats.qps === null && stats.rate403 === null && stats.p99 === null) return null;
    return stats;
  } catch (e) {
    return null;
  }
}

// ---- 告警通知转发 ----

export interface NotifyResult {
  ok: boolean; // 目标 Webhook 是否通知成功
  status: number; // 目标 Webhook 返回的 HTTP 状态码；请求本身失败时为 0
  message?: string; // 失败说明（后端 message 或网络错误信息）
}

// POST /v1/observability/notify {url,payload} → {ok,status}。
// 与 getMetricsStats 一致，用原生 axios 静默调用（携带 token）：告警自动通知失败时
// 不能触发 request.tsx 拦截器的全局错误弹框，失败统一返回 {ok:false}，由调用方页内提示。
export async function notify(url: string, payload: Record<string, any>): Promise<NotifyResult> {
  try {
    const baseURL = process.env.ICE_CORE_MODE === 'development' ? '/api' : '';
    const token = localStorage.getItem('token');
    const res = await axios.post(`${baseURL}/v1/observability/notify`, { url, payload }, {
      timeout: 10000,
      headers: token ? { Authorization: token } : undefined,
    });
    const body = res && res.data;
    // 兼容后端统一 Response {success,message,data} 包裹与裸 {ok,status} 两种形态
    const data = body && body.data && typeof body.data === 'object' ? body.data : body;
    if (!data || typeof data !== 'object') return { ok: false, status: 0, message: '响应格式异常' };
    const msg = typeof data.message === 'string'
      ? data.message
      : (body && typeof body.message === 'string' ? body.message : undefined);
    return { ok: !!data.ok, status: typeof data.status === 'number' ? data.status : 0, message: msg };
  } catch (e: any) {
    const status = e && e.response && typeof e.response.status === 'number' ? e.response.status : 0;
    return { ok: false, status, message: e && e.message ? String(e.message) : '请求失败' };
  }
}
