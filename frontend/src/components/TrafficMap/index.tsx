import { Empty, List, Segmented, Spin, Tag, Typography } from 'antd';
import * as echarts from 'echarts';
import { useCallback, useEffect, useRef, useState } from 'react';
import { getTrafficGeo, GeoItem, TrafficGeo } from '@/services/geo';
import WORLD_NAME_MAP from './worldNameMap';
import { CHART_TEXT_FALLBACK, getChartPalette, getMapBaseColors, getMapVisualRange, resolveCssVar } from '../chartPalette';

// 流量地图：中国视图按省份着色、全球视图按国家/地区着色（ECharts map）+ 省份/国家 Top5 列表。
// 底图 geoJSON 懒加载失败或无对应维度数据时降级为横向条形 Top10；自管 60s 刷新。

const GEO_JSON_URL = 'https://geo.datav.aliyun.com/areas_v3/bound/100000_full.json';
// 内置底图优先（离线可用），CDN 仅作兜底。
const LOCAL_GEO_JSON_URL = '/geo/china.json';
const WORLD_JSON_URL = 'https://cdn.jsdelivr.net/npm/echarts@4.9.0/map/json/world.json';
const LOCAL_WORLD_JSON_URL = '/geo/world.json';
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

// 国家名归一化：全角括号转半角 + 常见别名，对齐世界底图改写后的中文简称。
const COUNTRY_ALIASES: Record<string, string> = {
  阿联酋: '阿拉伯联合酋长国',
  东蒂汶: '东帝汶',
};
// 非国家/地区取值（geo-ip 对未知/私网地址的输出），不参与地图着色，仍保留在 Top5 列表。
const NON_COUNTRY_NAMES = new Set(['None', '内网IP', '未知', '']);
const normalizeCountry = (name: string): string => {
  const n = (name || '').trim().replace(/（/g, '(').replace(/）/g, ')');
  return COUNTRY_ALIASES[n] || n;
};

// 模块级缓存：geoJSON 只拉取并注册一次；失败时清空以便下次挂载重试。
let chinaMapPromise: Promise<Record<string, string> | null> | null = null;
let worldMapPromise: Promise<boolean> | null = null;

const fetchGeoJson = (url: string, signal: AbortSignal) =>
  fetch(url, { signal }).then((res) => {
    if (!res.ok) throw new Error(`geoJSON HTTP ${res.status}`);
    return res.json();
  });

function loadChinaMap(): Promise<Record<string, string> | null> {
  if (!chinaMapPromise) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 15000);
    chinaMapPromise = fetchGeoJson(LOCAL_GEO_JSON_URL, controller.signal)
      .catch(() => fetchGeoJson(GEO_JSON_URL, controller.signal))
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

function loadWorldMap(): Promise<boolean> {
  if (!worldMapPromise) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 15000);
    worldMapPromise = fetchGeoJson(LOCAL_WORLD_JSON_URL, controller.signal)
      .catch(() => fetchGeoJson(WORLD_JSON_URL, controller.signal))
      .then((json: any) => {
        if (!json || !Array.isArray(json.features) || json.features.length === 0) {
          throw new Error('geoJSON 格式异常');
        }
        // 注册前把英文国名改写为中文简称：数据/tooltip 直接用后端中文国名匹配，
        // 也规避 ECharts nameMap 在 world 地图上的标签偏移问题。
        json.features.forEach((f: any) => {
          const en = f && f.properties && f.properties.name;
          if (typeof en === 'string' && WORLD_NAME_MAP[en]) {
            f.properties.name = WORLD_NAME_MAP[en];
          }
        });
        echarts.registerMap('world', json);
        return true;
      })
      .catch(() => {
        worldMapPromise = null;
        return false;
      })
      .finally(() => clearTimeout(timer));
  }
  return worldMapPromise;
}

// 色板/文字色一律主题派生（chartPalette 常量 + CSS 变量解析），不再硬编码 hex。
const buildVisualMap = (max: number) => ({
  type: 'piecewise' as const,
  min: 0,
  max,
  splitNumber: 5,
  left: 12,
  bottom: 12,
  text: ['高', '低'],
  textStyle: { color: resolveCssVar('--hg-text-muted', CHART_TEXT_FALLBACK.textMuted), fontSize: 12 }, // 契约禁止 <12px
  inRange: { color: getMapVisualRange() },
});

const buildMapTooltip = () => ({
  trigger: 'item' as const,
  formatter: (p: any) => {
    const v = p && typeof p.value === 'number' && Number.isFinite(p.value) ? p.value : 0;
    return `${p.name}<br/>请求数：${v.toLocaleString()}`;
  },
});

const buildMapOption = (items: GeoItem[], nameMap: Record<string, string>): echarts.EChartsOption => {
  const max = items.reduce((m, x) => Math.max(m, x.value), 0) || 1;
  const base = getMapBaseColors();
  return {
    animation: false,
    tooltip: buildMapTooltip(),
    visualMap: buildVisualMap(max),
    series: [
      {
        type: 'map',
        map: 'china',
        roam: false,
        label: { show: false },
        itemStyle: { areaColor: base.areaColor, borderColor: base.borderColor, borderWidth: 1 },
        emphasis: {
          label: { show: true, color: base.emphasisLabelColor },
          itemStyle: { areaColor: base.emphasisAreaColor },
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

const buildWorldMapOption = (items: GeoItem[]): echarts.EChartsOption => {
  // 过滤 None/内网IP 等非国家取值；同名归一化后合并计数。
  const merged = new Map<string, number>();
  items.forEach((x) => {
    if (!x.name || NON_COUNTRY_NAMES.has(x.name.trim())) return;
    const name = normalizeCountry(x.name);
    merged.set(name, (merged.get(name) || 0) + (Number(x.value) || 0));
  });
  const data = Array.from(merged, ([name, value]) => ({ name, value }));
  const max = data.reduce((m, x) => Math.max(m, x.value), 0) || 1;
  const base = getMapBaseColors();
  return {
    animation: false,
    tooltip: buildMapTooltip(),
    visualMap: buildVisualMap(max),
    series: [
      {
        type: 'map',
        map: 'world',
        roam: false,
        label: { show: false },
        itemStyle: { areaColor: base.areaColor, borderColor: base.borderColor, borderWidth: 0.5 },
        emphasis: {
          // 世界地图跨日期线国家（俄罗斯/美国等）emphasis 标签中心易偏移，统一用 tooltip 展示。
          label: { show: false },
          itemStyle: { areaColor: base.emphasisAreaColor },
        },
        data,
      },
    ],
  };
};

const buildBarOption = (items: GeoItem[], dimLabel: string): echarts.EChartsOption => {
  // 横向条形取 Top10；y 轴类目自下而上，故反转使最大值在顶部。
  const top = [...items].sort((a, b) => b.value - a.value).slice(0, 10).reverse();
  // 轴/文字/分隔线走 CSS 变量，条形主色取统一色板首位（accent）。
  const textMuted = resolveCssVar('--hg-text-muted', CHART_TEXT_FALLBACK.textMuted);
  const textColor = resolveCssVar('--hg-text', CHART_TEXT_FALLBACK.text);
  const splitColor = resolveCssVar('--hg-glass-border', CHART_TEXT_FALLBACK.split);
  const accent = getChartPalette()[0];
  return {
    animation: false,
    title: {
      text: `${dimLabel} Top10`,
      left: 0,
      top: 0,
      textStyle: { fontSize: 12, color: textMuted, fontWeight: 400 },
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
      axisLabel: { color: textMuted },
      splitLine: { lineStyle: { color: splitColor } },
    },
    yAxis: {
      type: 'category',
      data: top.map((x) => x.name),
      axisLabel: { color: textColor },
      axisLine: { show: false },
      axisTick: { show: false },
    },
    series: [
      {
        type: 'bar',
        data: top.map((x) => x.value),
        barMaxWidth: 18,
        itemStyle: { color: accent, borderRadius: [0, 4, 4, 0] },
        label: {
          show: true,
          position: 'right',
          color: textMuted,
          formatter: (p: any) => Number(p.value || 0).toLocaleString(),
        },
      },
    ],
  };
};

type MapView = 'china' | 'world';

const TrafficMap = () => {
  const [loading, setLoading] = useState(true);
  const [geo, setGeo] = useState<TrafficGeo | null>(null);
  const [failed, setFailed] = useState(false); // geo 接口失败
  const [view, setView] = useState<MapView>('china');
  const [mapReady, setMapReady] = useState(false); // 中国底图注册成功
  const [mapFailed, setMapFailed] = useState(false); // 中国底图加载失败 → 条形降级
  const [worldReady, setWorldReady] = useState(false); // 世界底图注册成功
  const [worldFailed, setWorldFailed] = useState(false); // 世界底图加载失败 → 条形降级
  // 主题切换计数：ECharts 不读 CSS 变量，监听 <html data-hg-theme> 变化后重建图表取新色板。
  const [themeTick, setThemeTick] = useState(0);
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

  // 监听主题属性变化（layout.tsx 镜像 data-hg-theme），触发图表 effect 重建以应用新主题色。
  useEffect(() => {
    const observer = new MutationObserver(() => setThemeTick((n) => n + 1));
    observer.observe(document.documentElement, { attributes: true, attributeFilter: ['data-hg-theme'] });
    return () => observer.disconnect();
  }, []);

  // 懒加载中国/世界 geoJSON（模块级缓存，失败降级为条形图）；两张底图都预加载，切换视图无需等待。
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
    loadWorldMap().then((ok) => {
      if (cancelled) return;
      if (ok) {
        setWorldReady(true);
      } else {
        setWorldFailed(true);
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
    const items = view === 'world' ? ctry : prov.length > 0 ? prov : ctry;
    // 接口失败但已有旧数据时保留图表（渲染层仍展示旧数据）；无容器/无数据才释放。
    if (!el || items.length === 0) {
      if (chartRef.current) {
        chartRef.current.dispose();
        chartRef.current = null;
      }
      return;
    }
    // 容器曾卸载重建（如 empty→有数据、视图切换）时，旧实例已脱离 DOM，需重新初始化。
    if (chartRef.current && chartRef.current.getDom() !== el) {
      chartRef.current.dispose();
      chartRef.current = null;
    }
    if (!chartRef.current) {
      chartRef.current = echarts.init(el);
    }
    const chart = chartRef.current;
    let option: echarts.EChartsOption;
    if (view === 'world') {
      option = worldReady ? buildWorldMapOption(ctry) : buildBarOption(ctry, '国家/地区');
    } else {
      option =
        mapReady && prov.length > 0
          ? buildMapOption(prov, nameMapRef.current)
          : buildBarOption(items, prov.length > 0 ? '省份' : '国家/地区');
    }
    chart.setOption(option, true);
    const onResize = () => chart.resize();
    window.addEventListener('resize', onResize);
    return () => window.removeEventListener('resize', onResize);
  }, [geo, mapReady, worldReady, view, themeTick]);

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
      <div style={{ fontSize: 13, fontWeight: 600, color: 'var(--hg-text)', marginBottom: 4 }}>{title}</div>
      {items.length === 0 ? (
        <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} className="hg-empty-section" />
      ) : (
        // List.Item padding 走主题 List.itemPaddingSM（删内联覆盖）。
        <List
          size="small"
          dataSource={items.slice(0, 5)}
          renderItem={(x) => (
            <List.Item>
              <span style={{ color: 'var(--hg-text)', fontSize: 13 }}>{x.name}</span>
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
  if (view === 'world') {
    if (worldFailed && countries.length > 0) {
      modeNote = '全球底图加载失败，已切换为国家/地区 Top10 条形图';
    }
  } else if (mapFailed && provinces.length > 0) {
    modeNote = '地图底图加载失败，已切换为省份 Top10 条形图';
  } else if (provinces.length === 0 && countries.length > 0) {
    modeNote = '暂无省份数据，展示国家/地区 Top10';
  }

  return (
    <Spin spinning={loading && !geo}>
      {failed && !geo ? (
        <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} className="hg-empty-chart" description="流量地理数据加载失败，请稍后重试" />
      ) : !hasData && !loading ? (
        <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} className="hg-empty-chart" description="暂无流量地理数据" />
      ) : (
        <div style={{ display: 'flex', gap: 16, flexWrap: 'wrap', alignItems: 'stretch' }}>
          <div style={{ flex: '1 1 420px', minWidth: 0 }}>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 12, marginBottom: 8, flexWrap: 'wrap' }}>
              <Segmented
                value={view}
                onChange={(v) => setView(v as MapView)}
                options={[
                  { label: '中国地图', value: 'china' },
                  { label: '全球地图', value: 'world' },
                ]}
              />
              {modeNote ? (
                <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                  {modeNote}
                </Typography.Text>
              ) : null}
            </div>
            {view === 'world' && countries.length === 0 ? (
              <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} className="hg-empty-chart" description="暂无国家/地区数据" />
            ) : (
              <div ref={containerRef} style={{ width: '100%', height: 360 }} />
            )}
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
