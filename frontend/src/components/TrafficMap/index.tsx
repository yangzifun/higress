import { Empty, List, Spin, Tag, Typography } from 'antd';
import * as echarts from 'echarts';
import { useCallback, useEffect, useRef, useState } from 'react';
import { getTrafficGeo, GeoItem, TrafficGeo } from '@/services/geo';

// 流量地图：按省份着色的中国地图（ECharts map）+ 省份/国家 Top5 列表。
// 底图 geoJSON 懒加载失败或无省份数据时降级为横向条形 Top10；自管 60s 刷新。

const GEO_JSON_URL = 'https://geo.datav.aliyun.com/areas_v3/bound/100000_full.json';
// 内置底图优先（离线可用），CDN 仅作兜底。
const LOCAL_GEO_JSON_URL = '/geo/china.json';
const REFRESH_MS = 60000;
const GEO_LIMIT = 2000;

// 省份名称归一化：去掉 省/市/自治区/特别行政区 等后缀，
// 如 "广东省"→"广东"、"内蒙古自治区"→"内蒙古"、"北京市"→"北京"。
const normalizeProvince = (name: string): string =>
  (name || '')
    .trim()
    .replace(/(壮族|回族|维吾尔)?自治区$/, '')
    .replace(/特别行政区$/, '')
    .replace(/省$/, '')
    .replace(/市$/, '');

// 模块级缓存：geoJSON 只拉取并注册一次；失败时清空以便下次挂载重试。
let chinaMapPromise: Promise<Record<string, string> | null> | null = null;

function loadChinaMap(): Promise<Record<string, string> | null> {
  if (!chinaMapPromise) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 15000);
    const fetchJson = (url: string) =>
      fetch(url, { signal: controller.signal }).then((res) => {
        if (!res.ok) throw new Error(`geoJSON HTTP ${res.status}`);
        return res.json();
      });
    chinaMapPromise = fetchJson(LOCAL_GEO_JSON_URL)
      .catch(() => fetchJson(GEO_JSON_URL))
      .then((json: any) => {
        if (!json || !Array.isArray(json.features) || json.features.length === 0) {
          throw new Error('geoJSON 格式异常');
        }
        echarts.registerMap('china', json);
        // nameMap：归一化短名与 geoJSON 全名都指向全名，供后端 name 映射。
        const nameMap: Record<string, string> = {};
        json.features.forEach((f: any) => {
          const full = f && f.properties && f.properties.name;
          if (typeof full !== 'string' || !full) return;
          nameMap[full] = full;
          nameMap[normalizeProvince(full)] = full;
        });
        return nameMap;
      })
      .catch(() => {
        chinaMapPromise = null;
        return null;
      })
      .finally(() => clearTimeout(timer));
  }
  return chinaMapPromise;
}

const buildMapOption = (items: GeoItem[], nameMap: Record<string, string>): echarts.EChartsOption => {
  const max = items.reduce((m, x) => Math.max(m, x.value), 0) || 1;
  return {
    animation: false,
    tooltip: {
      trigger: 'item',
      formatter: (p: any) => {
        const v = p && typeof p.value === 'number' && Number.isFinite(p.value) ? p.value : 0;
        return `${p.name}<br/>请求数：${v.toLocaleString()}`;
      },
    },
    visualMap: {
      type: 'piecewise',
      min: 0,
      max,
      splitNumber: 5,
      left: 12,
      bottom: 12,
      text: ['高', '低'],
      textStyle: { color: '#8a94a6', fontSize: 11 },
      inRange: { color: ['#e6f4ff', '#bae0ff', '#69b1ff', '#1677ff', '#0958d9'] },
    },
    series: [
      {
        type: 'map',
        map: 'china',
        roam: false,
        label: { show: false },
        itemStyle: { areaColor: '#f0f5ff', borderColor: '#ffffff', borderWidth: 1 },
        emphasis: {
          label: { show: true, color: '#1f2733' },
          itemStyle: { areaColor: '#faad14' },
        },
        // 后端短名/全名统一映射到 geoJSON 全名（如 广东→广东省）；未匹配项不着色。
        data: items.map((x) => ({
          name: nameMap[normalizeProvince(x.name)] || nameMap[x.name] || x.name,
          value: x.value,
        })),
      },
    ],
  };
};

const buildBarOption = (items: GeoItem[], dimLabel: string): echarts.EChartsOption => {
  // 横向条形取 Top10；y 轴类目自下而上，故反转使最大值在顶部。
  const top = [...items].sort((a, b) => b.value - a.value).slice(0, 10).reverse();
  return {
    animation: false,
    title: {
      text: `${dimLabel} Top10`,
      left: 0,
      top: 0,
      textStyle: { fontSize: 12, color: '#8a94a6', fontWeight: 400 },
    },
    tooltip: {
      trigger: 'axis',
      axisPointer: { type: 'shadow' },
      formatter: (params: any) => {
        const p = Array.isArray(params) ? params[0] : params;
        return `${p.name}<br/>请求数：${Number(p.value || 0).toLocaleString()}`;
      },
    },
    grid: { left: 8, right: 48, top: 32, bottom: 8, containLabel: true },
    xAxis: {
      type: 'value',
      axisLabel: { color: '#8a94a6' },
      splitLine: { lineStyle: { color: '#f0f0f0' } },
    },
    yAxis: {
      type: 'category',
      data: top.map((x) => x.name),
      axisLabel: { color: '#1f2733' },
      axisLine: { show: false },
      axisTick: { show: false },
    },
    series: [
      {
        type: 'bar',
        data: top.map((x) => x.value),
        barMaxWidth: 18,
        itemStyle: { color: '#1677ff', borderRadius: [0, 4, 4, 0] },
        label: {
          show: true,
          position: 'right',
          color: '#8a94a6',
          formatter: (p: any) => Number(p.value || 0).toLocaleString(),
        },
      },
    ],
  };
};

const TrafficMap = () => {
  const [loading, setLoading] = useState(true);
  const [geo, setGeo] = useState<TrafficGeo | null>(null);
  const [failed, setFailed] = useState(false); // geo 接口失败
  const [mapReady, setMapReady] = useState(false); // 中国底图注册成功
  const [mapFailed, setMapFailed] = useState(false); // 底图加载失败 → 条形降级
  const containerRef = useRef<HTMLDivElement | null>(null);
  const chartRef = useRef<echarts.ECharts | null>(null);
  const nameMapRef = useRef<Record<string, string>>({});

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const res = await getTrafficGeo(GEO_LIMIT);
      setGeo(res);
      setFailed(false);
    } catch (e) {
      // 优雅降级：有旧数据则保留展示，无数据时渲染 Empty 提示
      setFailed(true);
    }
    setLoading(false);
  }, []);

  useEffect(() => {
    load();
    const timer = setInterval(load, REFRESH_MS);
    return () => clearInterval(timer);
  }, [load]);

  // 懒加载中国 geoJSON（模块级缓存，失败降级为条形图）
  useEffect(() => {
    let cancelled = false;
    loadChinaMap().then((nameMap) => {
      if (cancelled) return;
      if (nameMap) {
        nameMapRef.current = nameMap;
        setMapReady(true);
      } else {
        setMapFailed(true);
      }
    });
    return () => {
      cancelled = true;
    };
  }, []);

  const provinces = (geo && geo.provinces) || [];
  const countries = (geo && geo.countries) || [];
  const hasData = provinces.length > 0 || countries.length > 0;

  // 初始化/更新图表：地图优先、条形降级；无可绘制内容时释放实例。
  useEffect(() => {
    const el = containerRef.current;
    const prov = (geo && geo.provinces) || [];
    const ctry = (geo && geo.countries) || [];
    const items = prov.length > 0 ? prov : ctry;
    // 接口失败但已有旧数据时保留图表（渲染层仍展示旧数据）；无容器/无数据才释放。
    if (!el || items.length === 0) {
      if (chartRef.current) {
        chartRef.current.dispose();
        chartRef.current = null;
      }
      return;
    }
    // 容器曾卸载重建（如 empty→有数据）时，旧实例已脱离 DOM，需重新初始化。
    if (chartRef.current && chartRef.current.getDom() !== el) {
      chartRef.current.dispose();
      chartRef.current = null;
    }
    if (!chartRef.current) {
      chartRef.current = echarts.init(el);
    }
    const chart = chartRef.current;
    const option =
      mapReady && prov.length > 0
        ? buildMapOption(prov, nameMapRef.current)
        : buildBarOption(items, prov.length > 0 ? '省份' : '国家/地区');
    chart.setOption(option, true);
    const onResize = () => chart.resize();
    window.addEventListener('resize', onResize);
    return () => window.removeEventListener('resize', onResize);
  }, [geo, mapReady]);

  // 组件卸载时销毁图表实例
  useEffect(() => {
    return () => {
      if (chartRef.current) {
        chartRef.current.dispose();
        chartRef.current = null;
      }
    };
  }, []);

  const renderTopList = (title: string, items: GeoItem[]) => (
    <div style={{ marginBottom: 12 }}>
      <div style={{ fontSize: 13, fontWeight: 600, color: '#1f2733', marginBottom: 4 }}>{title}</div>
      {items.length === 0 ? (
        <Typography.Text type="secondary" style={{ fontSize: 12 }}>
          暂无数据
        </Typography.Text>
      ) : (
        <List
          size="small"
          dataSource={items.slice(0, 5)}
          renderItem={(x) => (
            <List.Item style={{ padding: '6px 0' }}>
              <span style={{ color: '#1f2733', fontSize: 13 }}>{x.name}</span>
              <Tag color="blue" style={{ marginRight: 0 }}>
                {x.value.toLocaleString()}
              </Tag>
            </List.Item>
          )}
        />
      )}
    </div>
  );

  let modeNote = '';
  if (mapFailed && provinces.length > 0) {
    modeNote = '地图底图加载失败，已切换为省份 Top10 条形图';
  } else if (provinces.length === 0 && countries.length > 0) {
    modeNote = '暂无省份数据，展示国家/地区 Top10';
  }

  return (
    <Spin spinning={loading && !geo}>
      {failed && !geo ? (
        <Empty style={{ padding: '48px 0' }} description="流量地理数据加载失败，请稍后重试" />
      ) : !hasData && !loading ? (
        <Empty style={{ padding: '48px 0' }} description="暂无流量地理数据" />
      ) : (
        <div style={{ display: 'flex', gap: 16, flexWrap: 'wrap', alignItems: 'stretch' }}>
          <div style={{ flex: '1 1 420px', minWidth: 0 }}>
            {modeNote ? (
              <Typography.Text type="secondary" style={{ display: 'block', fontSize: 12, marginBottom: 4 }}>
                {modeNote}
              </Typography.Text>
            ) : null}
            <div ref={containerRef} style={{ width: '100%', height: 360 }} />
          </div>
          <div style={{ flex: '0 1 260px', minWidth: 220 }}>
            <Typography.Text type="secondary" style={{ display: 'block', fontSize: 12, marginBottom: 8 }}>
              聚合样本 {(geo && geo.total ? geo.total : 0).toLocaleString()} 条 · 60s 自动刷新
            </Typography.Text>
            {renderTopList('省份 Top5', provinces)}
            {renderTopList('国家/地区 Top5', countries)}
          </div>
        </div>
      )}
    </Spin>
  );
};

export default TrafficMap;
export { TrafficMap };
