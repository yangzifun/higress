import request from './request';

// 流量地理分布服务层（fe-geo-map）。
// 后端契约：GET /v1/observability/geo?limit=N → {total, provinces, countries, cities}，
// name 为中文省份/国家/城市名，value 为请求计数，数组按 value 降序。
// 后端 ObservabilityController 统一 Response {success,message,data} 包裹，
// request.tsx 响应拦截器解包 data.data，这里直接拿到业务对象；兼容未解包形态。

export interface GeoItem {
  name: string; // 中文省份/国家/城市名
  value: number; // 请求计数
}

export interface TrafficGeo {
  total: number; // 聚合样本总数
  provinces: GeoItem[]; // 省份分布，降序
  countries: GeoItem[]; // 国家/地区分布，降序
  cities: GeoItem[]; // 城市分布，降序
}

const toItems = (arr: any): GeoItem[] => {
  if (!Array.isArray(arr)) return [];
  return arr
    .filter((x: any) => x && typeof x.name === 'string' && x.name)
    .map((x: any) => ({ name: x.name as string, value: Number(x.value) || 0 }))
    .sort((a: GeoItem, b: GeoItem) => b.value - a.value);
};

// GET /v1/observability/geo?limit=N → TrafficGeo，默认取最新 2000 条样本。
export const getTrafficGeo = (limit = 2000): Promise<TrafficGeo> => {
  return request.get<any, any>('/v1/observability/geo', { params: { limit } }).then((res: any) => {
    const data = res && res.data && typeof res.data === 'object' ? res.data : res || {};
    return {
      total: Number(data.total) || 0,
      provinces: toItems(data.provinces),
      countries: toItems(data.countries),
      cities: toItems(data.cities),
    };
  });
};
