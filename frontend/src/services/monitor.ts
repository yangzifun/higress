import request from './request';

// 原生监控（console 内置采集 + SQLite 存储）服务层（fe-monitor-native）。
// 后端 MonitorController /v1/monitor/*，统一 Response {success,message,data} 包裹，
// request.tsx 响应拦截器解包 data.data，这里直接拿到业务对象；兼容未解包/裸数据形态。
// 现有 /v1/metrics、/v1/logs、/v1/waf/stats 后端已内部路由 native，前端保持既有调用不变。

export type MonitorSource = 'native' | 'prometheus';

// GET/PUT /v1/monitor/settings 业务对象；DB 大小等只读附加字段原样透传。
export interface MonitorSettings {
  source: MonitorSource;
  metricsRetentionDays: number;
  logRetentionDays: number;
  [key: string]: any;
}

export interface MonitorSettingsUpdate {
  source?: MonitorSource;
  metricsRetentionDays?: number;
  logRetentionDays?: number;
}

// GET /v1/monitor/overview：最新分钟桶指标 + gauge；DB 状态字段随后端返回透传。
export interface MonitorOverview {
  source?: string;
  ts?: number | null; // 最新分钟桶（epoch ms）
  qps?: number | null; // 请求速率（次/秒）
  activeConnections?: number | null; // 活跃连接数
  errorRate?: number | null; // 错误率（0~1 比率，无数据 null）
  memoryBytes?: number | null; // 内存占用（字节）
  rq4xx?: number | null;
  rq5xx?: number | null;
  latencyP50?: number | null; // 毫秒
  latencyP90?: number | null;
  latencyP99?: number | null;
  bytesSent?: number | null;
  bytesRecv?: number | null;
  cxTotal?: number | null;
  cxFail?: number | null;
  upstreamCxActive?: number | null;
  tlsHandshake?: number | null;
  dbAvailable?: boolean; // DB 是否可用
  dbPath?: string; // SQLite 文件路径
  dbSizeBytes?: number | null; // DB 文件大小（字节）
  metricsRows?: number | null; // metrics_minute 行数
  accessLogRows?: number | null; // access_log 行数
  connectionEventRows?: number | null; // connection_event 行数
  lastCollectTs?: number | null; // 最近采集时间（epoch ms）
  [key: string]: any;
}

export interface MonitorSeriesPoint {
  ts: number; // epoch ms（step 桶起点）
  value: number;
}

export interface MonitorSeries {
  metric: string;
  points: MonitorSeriesPoint[];
}

export interface MonitorLogQuery {
  limit?: number;
  host?: string;
  path?: string;
  status?: number | string; // 精确状态码（403）或类别（4xx/5xx）
  route?: string;
}

// access_log 行：ts(epoch ms) 与 time(ISO-8601) 兼容，字段随后端返回透传。
export interface MonitorLogEntry {
  ts?: number;
  time?: string;
  host?: string;
  path?: string;
  route?: string;
  method?: string;
  status?: number;
  duration_ms?: number;
  bytes_sent?: number;
  bytes_received?: number;
  downstream_remote?: string;
  upstream_host?: string;
  connection_id?: string;
  sni?: string;
  protocol?: string;
  response_flags?: string;
  termination_details?: string;
  geo_country?: string;
  geo_province?: string;
  geo_city?: string;
  user_agent?: string;
  [key: string]: any;
}

export type ConnectionEventType = 'open' | 'close' | 'fail' | 'tls_fail';

// connection_event 行：open / close / fail / tls_fail。
export interface ConnectionEvent {
  ts?: number; // epoch ms（后端恒返回）
  time?: string; // ISO-8601 UTC（后端恒返回，与 ts 并存）
  connection_id?: string;
  downstream_remote?: string;
  sni?: string;
  protocol?: string;
  event?: ConnectionEventType | string;
  reason?: string; // response_flags / termination_details / upstream_transport_failure_reason
  [key: string]: any;
}

export interface ConnectionQuery {
  limit?: number; // 后端默认 50，上限 500
  event?: ConnectionEventType | string; // 缺省查全部事件
}

export type MonitorTopBy = 'qps' | 'errors' | 'latency';

export interface MonitorTopItem {
  name: string; // 服务/路由名
  value?: number; // 当前 by 维度的聚合值
  count?: number; // 窗口内请求数（最近 24h）
  qps?: number;
  errors?: number;
  latency?: number;
  [key: string]: any;
}

export interface MonitorGeoItem {
  name: string; // 中文省份/国家/城市名
  value: number; // 请求计数
}

export interface MonitorGeo {
  total: number;
  provinces: MonitorGeoItem[];
  countries: MonitorGeoItem[];
  cities: MonitorGeoItem[];
}

// ---- 内部工具 ----

// 兼容裸数组与 {items/rows/list/data/...} 包裹形态，统一取出数组。
const unwrapList = (res: any, keys: string[]): any[] => {
  if (Array.isArray(res)) return res;
  if (res && typeof res === 'object') {
    for (const k of keys) {
      if (Array.isArray(res[k])) return res[k];
    }
    if (res.data && typeof res.data === 'object' && !Array.isArray(res.data)) {
      for (const k of keys) {
        if (Array.isArray(res.data[k])) return res.data[k];
      }
    }
    if (Array.isArray(res.data)) return res.data;
  }
  return [];
};

const toPositiveInt = (v: any, fallback: number): number => {
  const n = typeof v === 'string' ? parseInt(v, 10) : v;
  return typeof n === 'number' && Number.isFinite(n) && n > 0 ? Math.floor(n) : fallback;
};

// 文档默认保留策略：指标 30 天、日志/连接事件 7 天（见 Higress-原生监控与数据库存储方案.md §三）。
const SETTINGS_DEFAULTS = { source: 'native' as MonitorSource, metricsRetentionDays: 30, logRetentionDays: 7 };

const hasSettingsFields = (d: any): boolean =>
  !!d && typeof d === 'object' && (d.source !== undefined || d.metricsRetentionDays !== undefined || d.logRetentionDays !== undefined);

// 归一化 settings：缺省字段补文档默认值；非法 source 回落 native。
const normalizeSettings = (res: any, fallback?: MonitorSettingsUpdate): MonitorSettings => {
  const data = res && res.data && typeof res.data === 'object' && hasSettingsFields(res.data) ? res.data : res;
  const src = hasSettingsFields(data) ? data : (fallback || {});
  return {
    ...(data && typeof data === 'object' ? data : {}),
    source: src.source === 'prometheus' ? 'prometheus' : SETTINGS_DEFAULTS.source,
    metricsRetentionDays: toPositiveInt(src.metricsRetentionDays, SETTINGS_DEFAULTS.metricsRetentionDays),
    logRetentionDays: toPositiveInt(src.logRetentionDays, SETTINGS_DEFAULTS.logRetentionDays),
  };
};

// ---- API ----

// GET /v1/monitor/overview：当前 QPS/活跃连接/错误率/内存 + DB 状态。
export const getMonitorOverview = (): Promise<MonitorOverview> =>
  request.get<any, any>('/v1/monitor/overview').then((res: any) => {
    const data = res && res.data && typeof res.data === 'object' ? res.data : res;
    return data && typeof data === 'object' ? data : {};
  });

// GET /v1/monitor/series?metric&from&to&step&labels：范围序列。
// from/to 为 epoch ms（后端对 <1e12 自动按秒兼容）；step 秒，默认 60；labels 可选 "listener=xxx"/"cluster=xxx"。
// 返回 {metric,from,to,step,points:[{ts,value}]}；兼容 {values:[[ts,val]]} / 裸点数组形态。
export const getMonitorSeries = (metric: string, from: number, to: number, step?: number, labels?: string): Promise<MonitorSeries> => {
  const params: Record<string, string> = { metric, from: String(from), to: String(to) };
  if (step) params.step = String(step);
  if (labels) params.labels = labels;
  return request.get<any, any>('/v1/monitor/series', { params }).then((res: any) => {
    const data = res && res.data && typeof res.data === 'object' && !Array.isArray(res.data) ? res.data : res;
    const obj = data && typeof data === 'object' && !Array.isArray(data) ? data : {};
    const rawPoints = Array.isArray(data) ? data : (obj.points || obj.values || obj.series || []);
    const points: MonitorSeriesPoint[] = (Array.isArray(rawPoints) ? rawPoints : [])
      .map((p: any) => {
        if (Array.isArray(p)) return { ts: Number(p[0]), value: Number(p[1]) };
        if (p && typeof p === 'object') return { ts: Number(p.ts ?? p.time), value: Number(p.value) };
        return { ts: NaN, value: NaN };
      })
      .filter((p: MonitorSeriesPoint) => Number.isFinite(p.ts) && Number.isFinite(p.value));
    return { metric: obj.metric || metric, points };
  });
};

// GET /v1/monitor/logs?host&path&status&route&limit：访问日志（access_log，最新在前）。
// limit 后端默认 50 上限 500；status 支持精确码（403）或类别（4xx）。
export const getMonitorLogs = (q: MonitorLogQuery = {}): Promise<MonitorLogEntry[]> => {
  const params: Record<string, string> = {};
  if (q.limit) params.limit = String(q.limit);
  if (q.host) params.host = q.host;
  if (q.path) params.path = q.path;
  if (typeof q.status === 'number' || (typeof q.status === 'string' && q.status.trim() !== '')) params.status = String(q.status);
  if (q.route) params.route = q.route;
  return request.get<any, any>('/v1/monitor/logs', { params }).then((res: any) =>
    unwrapList(res, ['items', 'rows', 'list', 'logs']));
};

// GET /v1/monitor/connections?limit&event：连接日志（connection_event，最新在前）。
// limit 后端默认 50 上限 500；event 精确过滤 open|close|fail|tls_fail。
export const getMonitorConnections = (q: ConnectionQuery = {}): Promise<ConnectionEvent[]> => {
  const params: Record<string, string> = {};
  if (q.limit) params.limit = String(q.limit);
  if (q.event) params.event = q.event;
  return request.get<any, any>('/v1/monitor/connections', { params }).then((res: any) =>
    unwrapList(res, ['items', 'rows', 'list', 'connections', 'events']));
};

// GET /v1/monitor/top?by=qps|errors|latency&limit：服务/路由排行（固定最近 24h 窗口，value 降序）。
// limit 后端默认 10 上限 100；name=route（非空）否则 host。
export const getMonitorTop = (by: MonitorTopBy = 'qps', limit = 10): Promise<MonitorTopItem[]> =>
  request.get<any, any>('/v1/monitor/top', { params: { by, limit } }).then((res: any) =>
    unwrapList(res, ['items', 'rows', 'list', 'top']).map((x: any) => ({
      ...x,
      name: String(x?.name ?? x?.route ?? x?.service ?? x?.key ?? '-'),
      value: Number(x?.value ?? x?.[by]) || 0,
    })));

// GET /v1/monitor/geo：地理聚合（access_log geo 字段），结构同 services/geo.ts。
export const getMonitorGeo = (): Promise<MonitorGeo> => {
  const toItems = (arr: any): MonitorGeoItem[] => {
    if (!Array.isArray(arr)) return [];
    return arr
      .filter((x: any) => x && typeof x.name === 'string' && x.name)
      .map((x: any) => ({ name: x.name as string, value: Number(x.value) || 0 }))
      .sort((a: MonitorGeoItem, b: MonitorGeoItem) => b.value - a.value);
  };
  return request.get<any, any>('/v1/monitor/geo').then((res: any) => {
    const data = res && res.data && typeof res.data === 'object' ? res.data : res || {};
    return {
      total: Number(data.total) || 0,
      provinces: toItems(data.provinces),
      countries: toItems(data.countries),
      cities: toItems(data.cities),
    };
  });
};

// GET /v1/monitor/settings：source(native/prometheus) + 保留天数。
export const getMonitorSettings = (): Promise<MonitorSettings> =>
  request.get<any, any>('/v1/monitor/settings').then((res: any) => normalizeSettings(res));

// PUT /v1/monitor/settings：写操作返回与 GET 相同结构，直接应用即为最新状态；
// 后端未回显有效字段时以提交值回填，避免表单被默认值覆盖。
export const putMonitorSettings = (body: MonitorSettingsUpdate): Promise<MonitorSettings> =>
  request.put<any, any>('/v1/monitor/settings', body).then((res: any) => normalizeSettings(res, body));
