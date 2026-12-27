import request from './request';

export type WafScope = 'global' | 'domain' | 'route';
export type WafFailStrategy = 'FAIL_OPEN' | 'FAIL_CLOSE';

export interface WafConfig {
  enabled: boolean;
  mode: 'on' | 'detection' | 'off';
  useCRS: boolean;
  secRules: string[];
  scope?: WafScope;
  target?: string | null;
  failStrategy?: WafFailStrategy;
  ruleCount?: number;
}

export const getWafConfig = (scope?: WafScope, target?: string | null): Promise<WafConfig> => {
  const params: Record<string, string> = {};
  if (scope) params.scope = scope;
  if (target) params.target = target;
  return request.get<any, WafConfig>('/v1/waf/config', { params });
};

export const putWafConfig = (cfg: Partial<WafConfig>): Promise<WafConfig> =>
  request.put<any, WafConfig>('/v1/waf/config', cfg);

export const toggleWaf = (body: {
  enabled?: boolean;
  mode?: string;
  scope?: WafScope;
  target?: string | null;
  failStrategy?: WafFailStrategy;
}): Promise<WafConfig> => request.post<any, WafConfig>('/v1/waf/toggle', body);

export const getWafStats = (): Promise<any> => request.get<any, any>('/v1/waf/stats');

export const testWaf = (body: { host: string; path: string; method: string; body?: string }): Promise<{ status: number; blocked: boolean }> =>
  request.post<any, { status: number; blocked: boolean }>('/v1/waf/test', body);

export interface WafLogEntry {
  time: string;
  host: string;
  path: string;
  route: string;
  method: string;
  status: number;
  upstream: string;
  flags?: string;
}

export interface WafTopEntry {
  cluster: string;
  service: string;
  count: number;
}

export type WafTopWindow = '1h' | '6h' | '24h';

export const getWafLogs = (limit?: number): Promise<WafLogEntry[]> => {
  const params: Record<string, string> = {};
  if (limit) params.limit = String(limit);
  return request.get<any, WafLogEntry[]>('/v1/waf/logs', { params });
};

export const getWafTop = (window?: WafTopWindow): Promise<WafTopEntry[]> => {
  const params: Record<string, string> = {};
  if (window) params.window = window;
  return request.get<any, WafTopEntry[]>('/v1/waf/top', { params });
};
