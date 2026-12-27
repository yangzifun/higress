import request from './request';

// Same-origin built-in monitoring data layer. Talks to the console backend MetricsController,
// which proxies Prometheus. No external dashboard container / iframe is involved.

export interface PromSample {
  metric: Record<string, string>;
  value?: [number, string];
  values?: [number, string][];
}

const pad = (n: number) => (n < 10 ? '0' + n : '' + n);

function fmtTime(tsSeconds: number, fmt: string): string {
  const d = new Date(tsSeconds * 1000);
  const hm = pad(d.getHours()) + ':' + pad(d.getMinutes());
  if (fmt === 'HH:mm') {
    return hm;
  }
  return pad(d.getMonth() + 1) + '-' + pad(d.getDate()) + ' ' + hm;
}

async function fetchResult(path: string, params: Record<string, any>): Promise<PromSample[]> {
  // The response interceptor unwraps the upstream Prometheus body to its `data` field,
  // i.e. { resultType, result }. On upstream failure the backend returns an empty result
  // with HTTP 200 so the page degrades gracefully without error modals.
  // Build the query string ourselves with encodeURIComponent so PromQL brackets/braces
  // are percent-encoded; axios' default serializer leaves raw [ ] which Tomcat rejects (400).
  const qs = Object.keys(params)
    .map((k) => `${k}=${encodeURIComponent(String(params[k]))}`)
    .join('&');
  const res = await request.get<any, any>(`${path}?${qs}`);
  return (res && res.result) || [];
}

export function instant(query: string): Promise<PromSample[]> {
  return fetchResult('/v1/metrics/query', { query });
}

export function range(query: string, start: number, end: number, step: number): Promise<PromSample[]> {
  return fetchResult('/v1/metrics/query_range', { query, start, end, step });
}

export function scalar(res: PromSample[]): number | null {
  if (!res || !res.length) {
    return null;
  }
  const v = res[0].value;
  return v ? parseFloat(v[1]) : null;
}

export function toSeries(res: PromSample[], fmt = 'HH:mm'): { time: string; value: number; series: string }[] {
  const out: { time: string; value: number; series: string }[] = [];
  for (const s of res || []) {
    const name =
      s.metric.cluster_name ||
      s.metric.http_conn_manager_prefix ||
      s.metric.series ||
      Object.values(s.metric).find((v) => v && v !== s.metric.__name__) ||
      'value';
    for (const [ts, val] of s.values || []) {
      const n = parseFloat(val);
      if (Number.isFinite(n)) {
        out.push({ time: fmtTime(ts, fmt), value: n, series: name });
      }
    }
  }
  return out;
}

export function rangeParams(hours: number) {
  const end = Math.floor(Date.now() / 1000);
  const start = end - hours * 3600;
  const step = hours <= 1 ? 15 : hours <= 6 ? 60 : 300;
  const fmt = hours <= 6 ? 'HH:mm' : 'MM-DD HH:mm';
  return { start, end, step, fmt };
}

export interface MetricsHealth {
  gatewayUp: boolean;
  metricsUp: boolean;
}

export function getMetricsHealth(): Promise<MetricsHealth> {
  return request.get<any, MetricsHealth>('/v1/metrics/health');
}
