import { Area, Column, Gauge, Line, Pie } from '@ant-design/charts';
import {
  CloudOutlined,
  DatabaseOutlined,
  LinkOutlined,
  SafetyOutlined,
  StopOutlined,
  ThunderboltOutlined,
} from '@ant-design/icons';
import { Alert, Button, Col, Empty, Row, Space, Spin, Tag, Typography } from 'antd';
import React, { useCallback, useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { history } from 'ice';
import { PageContainer } from '@ant-design/pro-components';
import ChartCard from '@/components/ChartCard';
import SegmentedRange from '@/components/SegmentedRange';
import StatCard from '@/components/StatCard';
import TrafficMap from '@/components/TrafficMap';
import { getChartPalette, getChartSemantic } from '@/components/chartPalette';
import { EMPTY_H, GAP, GUTTER } from '@/components/tokens';
import { getMetricsHealth, instant, MetricsHealth, range, rangeParams, scalar, toSeries } from '@/services/metrics';

const BIZ = 'http_conn_manager_prefix=~"outbound_0.0.0.0_8080|outbound_0.0.0.0_8443"';

const lineCfg = (data: any[]) => ({
  data,
  xField: 'time',
  yField: 'value',
  seriesField: 'series',
  smooth: true,
  height: EMPTY_H.chart, // 图表统一固定高 260（EMPTY_H.chart）
  animation: false as const,
  legend: { position: 'bottom' as const },
  xAxis: { tickCount: 6 },
  tooltip: { shared: true, formatter: (d: any) => ({ name: d.series, value: fmtRate(d.value) }) },
  // 统一主题色板 [accent, success, warning, error, purple, cyan]，随浅/深主题切换，弃旧硬编码色板
  color: getChartPalette(),
});

// Adaptive precision: integers stay integers, trailing zeros trimmed, decimals scale with magnitude.
const trim = (n: number, dec: number) => n.toFixed(dec).replace(/\.?0+$/, '');
const fmtInt = (v: number | null) => (v == null ? '-' : Math.round(v).toLocaleString());
const fmtRate = (v: number | null) => {
  if (v == null) return '-';
  if (v === 0) return '0';
  if (v >= 1000) return Math.round(v).toLocaleString();
  if (v >= 100) return trim(v, 1);
  if (v >= 1) return trim(v, 2);
  return trim(v, 3);
};
const fmtPct = (v: number | null) => (v == null ? '-' : v === 0 ? '0' : v >= 100 ? trim(v, 0) : trim(v, 1));
const fmtGiB = (v: number | null) => (v == null ? '-' : trim(v / 1073741824, 2));
const humanDur = (ms: number) => {
  if (ms < 1000) return trim(ms, 1) + 'ms';
  if (ms < 60000) return trim(ms / 1000, 1) + 's';
  if (ms < 3600000) return trim(ms / 60000, 1) + 'm';
  return trim(ms / 3600000, 1) + 'h';
};
const listenerLabel = (s: string) => {
  const m = /_(\d+)$/.exec(s || '');
  if (!m) return s;
  const port = m[1];
  // External published ports: 80->http, 443->https (container internal 8080/8443).
  if (port === '8443' || port === '443') return 'HTTPS :443';
  if (port === '8080' || port === '80') return 'HTTP :80';
  return ':' + port;
};
const backendLabel = (cn: string) => {
  const parts = (cn || '').split('|');
  const svc = parts.length >= 4 ? parts[3] : cn;
  return svc.replace(/\.static$/, '').replace(/\.svc.*$/, '');
};

const Dashboard: React.FC = () => {
  const { t } = useTranslation();
  const [hours, setHours] = useState(1);
  const [loading, setLoading] = useState(true);
  const [health, setHealth] = useState<MetricsHealth>({ gatewayUp: true, metricsUp: true });
  const [d, setD] = useState<any>({});

  const load = useCallback(async () => {
    setLoading(true);
    const { start, end, step, fmt } = rangeParams(hours);
    const R = (q: string) => range(q, start, end, step);
    try {
      const h = await getMetricsHealth();
      setHealth(h || { gatewayUp: false, metricsUp: false });
      const [live, qps, cx, mem, cpu, qpsListener, lat, proto, upQps, memRatio, protoPieI, sec, latDist] =
        await Promise.all([
          instant('envoy_server_live'),
          instant(`sum(rate(envoy_http_downstream_rq_total{${BIZ}}[5m]))`),
          instant(`sum(envoy_http_downstream_cx_active{${BIZ}})`),
          instant('container_memory_usage_bytes{name="higress-ai-gateway"}'),
          instant('sum(rate(container_cpu_usage_seconds_total{name="higress-ai-gateway",cpu="total"}[5m]))*100'),
          R(`sum by (http_conn_manager_prefix) (rate(envoy_http_downstream_rq_total{${BIZ}}[5m]))`),
          Promise.all([0.5, 0.9, 0.99].map((p) => R(`histogram_quantile(${p}, sum by (le) (rate(envoy_http_downstream_rq_time_bucket{${BIZ}}[5m])))`))),
          Promise.all(['http1', 'http2', 'http3'].map((v) => R(`sum(rate(envoy_http_downstream_rq_${v}_total{${BIZ}}[5m]))`))),
          instant('sum by (cluster_name) (rate(envoy_cluster_external_upstream_rq[5m]))'),
          instant('container_memory_usage_bytes{name="higress-ai-gateway"}/container_spec_memory_limit_bytes{name="higress-ai-gateway"}*100'),
          Promise.all(['http1', 'http2', 'http3'].map((v) => instant(`sum(rate(envoy_http_downstream_rq_${v}_total{${BIZ}}[5m]))`))),
          Promise.all([
            R('sum(rate(envoy_cluster_external_upstream_rq_403[5m]))'),
            R('sum(rate(envoy_cluster_external_upstream_rq_404[5m]))'),
            R('sum(rate({__name__=~"envoy_cluster_external_upstream_rq_5.*"}[5m]))'),
          ]),
          instant(`sum by (le) (increase(envoy_http_downstream_rq_time_bucket{${BIZ}}[${hours}h]))`),
        ]);
      const latSeries: any[] = [];
      ['P50', 'P90', 'P99'].forEach((name, i) => toSeries(lat[i], fmt).forEach((x) => latSeries.push({ ...x, series: name })));
      const protoSeries: any[] = [];
      ['HTTP/1.1', 'HTTP/2', 'HTTP/3'].forEach((name, i) => toSeries(proto[i], fmt).forEach((x) => protoSeries.push({ ...x, series: name })));
      const secSeries: any[] = [];
      ['403 拦截', '404', '5xx'].forEach((name, i) => toSeries(sec[i], fmt).forEach((x) => secSeries.push({ ...x, series: name })));
      const latDistData = (latDist || [])
        .map((s) => ({ le: parseFloat(s.metric.le), count: parseFloat(s.value ? s.value[1] : '0') }))
        .filter((x) => Number.isFinite(x.le) && Number.isFinite(x.count))
        .sort((a, b) => a.le - b.le);
      const block403 = scalar(await instant('sum(rate(envoy_cluster_external_upstream_rq_403[5m]))'));
      setD({
        live: scalar(live),
        qps: scalar(qps),
        cx: scalar(cx),
        mem: scalar(mem),
        cpu: scalar(cpu),
        memRatio: scalar(memRatio),
        block403,
        qpsListener: toSeries(qpsListener, fmt).map((x) => ({ ...x, series: listenerLabel(x.series) })),
        lat: latSeries,
        proto: protoSeries,
        sec: secSeries,
        latDist: latDistData,
        upQps: (upQps || [])
          .filter((s) => !/prometheus_stats|xds_cluster|agent|istio/.test(s.metric.cluster_name || ''))
          .map((s) => ({
            cluster: backendLabel(s.metric.cluster_name || ''),
            value: parseFloat(s.value ? s.value[1] : '0'),
          })),
        protoPie: ['http1', 'http2', 'http3'].map((v, i) => ({
          type: ['HTTP/1.1', 'HTTP/2', 'HTTP/3'][i],
          value: scalar(protoPieI[i]) || 0,
        })),
      });
    } catch (e) {
      // degrade gracefully; health banner explains the state
    }
    setLoading(false);
  }, [hours]);

  useEffect(() => {
    load();
    const timer = setInterval(load, 30000);
    return () => clearInterval(timer);
  }, [load]);

  const pieData = (d.protoPie || []).filter((x: any) => x.value > 0);
  const pieTotal = pieData.reduce((a: number, b: any) => a + b.value, 0);
  const topProto = [...pieData].sort((a: any, b: any) => b.value - a.value)[0];
  const topProtoStr = topProto && pieTotal ? ((topProto.value / pieTotal) * 100).toFixed(0) + '%' : '-';

  // Gateway status comes from the real readiness probe, not from metric availability,
  // so a Prometheus outage no longer produces a false "abnormal".
  const gatewayNormal = health.gatewayUp;

  // 当前主题语义色：Gauge 区间/指针与 Column 单色序列共用（渲染时取值，主题切换后随重渲染更新）
  const chartSem = getChartSemantic();

  // 空数据时以固定高度 Empty 占位，避免图表卡片整块留白、行高塌陷。
  const chartOrEmpty = (data: any[] | undefined, node: React.ReactNode) =>
    data && data.length ? node : (
      <Empty
        image={Empty.PRESENTED_IMAGE_SIMPLE}
        description="暂无数据"
        style={{ height: 260, display: 'flex', flexDirection: 'column', justifyContent: 'center', margin: 0 }}
      />
    );

  return (
    <PageContainer title={t('menu.dashboard')}>
      {/* 顶部说明行（左，12px 弱色，PageContainer content 描述迁移）+ 页面级工具条（右对齐），§1.3.1/§1.3.2 */}
      <div
        style={{
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          flexWrap: 'wrap',
          gap: GAP,
          marginBottom: GAP,
        }}
      >
        <span style={{ fontSize: 12, color: 'var(--hg-text-muted)', lineHeight: 1.5 }}>
          网关流量、延迟、协议、上游后端、安全拦截与资源水位总览，30s 自动刷新。
        </span>
        <Space>
          <span>{t('dashboard.timeRange') || '时间范围'}</span>
          <SegmentedRange
            value={hours}
            onChange={(v) => setHours(Number(v))}
            options={[
              { value: 1, label: '近 1 小时' },
              { value: 6, label: '近 6 小时' },
              { value: 24, label: '近 24 小时' },
            ]}
          />
          <Tag color={loading ? 'processing' : 'success'}>{loading ? '刷新中' : '30s 自动刷新'}</Tag>
        </Space>
      </div>

      {!health.metricsUp && (
        <Alert
          type="warning"
          showIcon
          style={{ marginBottom: GAP }}
          message="监控数据源（Prometheus）不可用"
          description="网关本身就绪状态仍以下方“网关状态”为准；指标图表将在数据源恢复后自动回填。"
        />
      )}

      <Spin spinning={loading && !d.qpsListener}>
        <Row gutter={GUTTER} align="stretch">
          <Col xs={12} sm={8} lg={4}>
            <StatCard
              icon={<SafetyOutlined />}
              tone={gatewayNormal ? 'green' : 'red'}
              title="网关状态"
              value={gatewayNormal ? '正常' : '异常'}
              subnote="就绪探针"
            />
          </Col>
          <Col xs={12} sm={8} lg={4}>
            <StatCard icon={<ThunderboltOutlined />} tone="blue" title="下游 QPS" value={fmtRate(d.qps ?? 0)} subnote="req/s · 业务监听器汇总" />
          </Col>
          <Col xs={12} sm={8} lg={4}>
            <StatCard icon={<LinkOutlined />} tone="cyan" title="活跃连接" value={fmtInt(d.cx ?? 0)} subnote="下游连接数" />
          </Col>
          <Col xs={12} sm={8} lg={4}>
            <StatCard icon={<DatabaseOutlined />} tone="purple" title="容器内存" value={fmtGiB(d.mem ?? 0)} subnote="GiB · 网关容器占用" />
          </Col>
          <Col xs={12} sm={8} lg={4}>
            <StatCard icon={<CloudOutlined />} tone="orange" title="容器 CPU" value={fmtPct(d.cpu ?? 0)} subnote="% · 容器 CPU 占用" />
          </Col>
          <Col xs={12} sm={8} lg={4}>
            <StatCard
              icon={<StopOutlined />}
              tone={(d.block403 || 0) > 0 ? 'orange' : 'green'}
              title="403 拦截"
              value={fmtRate(d.block403 ?? 0)}
              subnote="/s · 近5m速率"
            />
          </Col>
        </Row>
        <Row gutter={GUTTER} style={{ marginTop: GAP }} align="stretch">
          <Col xs={24} lg={12}>
            <ChartCard
              title="下游请求速率（按监听器）"
              description="按监听器统计下游请求速率"
              style={{ height: '100%' }}
              extra={
                <Button type="link" onClick={() => history?.push('/listeners')}>
                  查看监听器
                </Button>
              }
            >
              {chartOrEmpty(d.qpsListener, <Line {...lineCfg(d.qpsListener || [])} />)}
            </ChartCard>
          </Col>
          <Col xs={24} lg={12}>
            <ChartCard title="下游延迟分位（P50 / P90 / P99，ms）" description="请求延迟分位数趋势" style={{ height: '100%' }}>
              {chartOrEmpty(d.lat, <Line {...lineCfg(d.lat || [])} />)}
            </ChartCard>
          </Col>
        </Row>
        <Row gutter={GUTTER} style={{ marginTop: GAP }} align="stretch">
          <Col xs={24} lg={12}>
            <ChartCard title="协议分布（HTTP/1.1 · HTTP/2 · HTTP/3）" description="按 HTTP 协议版本统计请求速率趋势" style={{ height: '100%' }}>
              {chartOrEmpty(d.proto, <Area {...lineCfg(d.proto || [])} />)}
            </ChartCard>
          </Col>
          <Col xs={24} lg={12}>
            <ChartCard
              title="上游各后端请求速率"
              description="按上游后端服务统计请求速率"
              style={{ height: '100%' }}
              extra={
                <Button type="link" onClick={() => history?.push('/service')}>
                  查看服务
                </Button>
              }
            >
              {/* padding 字面量保留：为顶部标签/坐标轴预留绘制区（功能必需）；颜色走主题语义色 */}
              {chartOrEmpty(d.upQps, (
                <Column
                  data={d.upQps || []}
                  xField="cluster"
                  yField="value"
                  height={EMPTY_H.chart}
                  animation={false}
                  padding={[28, 16, 40, 48]}
                  label={{ position: 'top', formatter: (v: any) => fmtRate(v.value), layout: [{ type: 'hide-overlap' }] }}
                  xAxis={{ label: { autoRotate: true, autoHide: false } }}
                  color={chartSem.accent}
                  tooltip={{ formatter: (d: any) => ({ name: d.cluster, value: fmtRate(d.value) }) }}
                />
              ))}
            </ChartCard>
          </Col>
        </Row>
        <Row gutter={GUTTER} style={{ marginTop: GAP }} align="stretch">
          <Col xs={24} lg={12}>
            <ChartCard
              title="安全态势：拦截与错误趋势（403 / 404 / 5xx）"
              description="403 拦截与 404 / 5xx 错误速率趋势"
              style={{ height: '100%' }}
              extra={
                <Button type="link" onClick={() => history?.push('/waf')}>
                  查看WAF明细
                </Button>
              }
            >
              {chartOrEmpty(d.sec, <Line {...lineCfg(d.sec || [])} />)}
            </ChartCard>
          </Col>
          <Col xs={24} lg={12}>
            <ChartCard title="下游延迟分布（请求数 / 耗时区间）" description="按耗时区间统计请求数分布" style={{ height: '100%' }}>
              {chartOrEmpty(d.latDist, (
                <Column
                  data={d.latDist || []}
                  xField="le"
                  yField="count"
                  height={EMPTY_H.chart}
                  animation={false}
                  xAxis={{ label: { formatter: (v: any) => humanDur(parseFloat(v)), autoRotate: true } }}
                  label={{ position: 'top', formatter: (v: any) => fmtInt(v.count), layout: [{ type: 'hide-overlap' }] }}
                  color={chartSem.accent}
                  tooltip={{ formatter: (v: any) => ({ name: '请求数', value: fmtInt(v.count) }) }}
                />
              ))}
            </ChartCard>
          </Col>
        </Row>
        <Row gutter={GUTTER} style={{ marginTop: GAP }} align="stretch">
          <Col xs={24} md={12} lg={8}>
            <ChartCard title="内存使用率（占限额）" description="容器内存占限额的百分比" style={{ height: '100%' }}>
              {/* 无数据时 Empty 兜底（.hg-empty-chart 固定高 260）；区间/指针色走主题语义色 */}
              {d.memRatio == null ? (
                <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="暂无数据" className="hg-empty-chart" />
              ) : (
                <Gauge
                  percent={(d.memRatio || 0) / 100}
                  height={EMPTY_H.chart}
                  range={{ color: [chartSem.success, chartSem.warning, chartSem.error] }}
                  indicator={{ pointer: { style: { stroke: chartSem.accent } } }}
                  statistic={{ title: { formatter: () => '内存' }, content: { formatter: () => fmtPct(d.memRatio) + '%' } }}
                />
              )}
            </ChartCard>
          </Col>
          <Col xs={24} md={12} lg={8}>
            <ChartCard
              title="协议占比"
              description={`当前请求速率中各协议占比${topProto ? ` · 主导协议 ${topProto.type} ${topProtoStr}` : ''}`}
              style={{ height: '100%' }}
            >
              {chartOrEmpty(pieData, (
                <Pie
                  data={pieData}
                  angleField="value"
                  colorField="type"
                  height={EMPTY_H.chart}
                  radius={0.8}
                  innerRadius={0.7}
                  color={getChartPalette()}
                  label={{ type: 'outer', formatter: (d: any) => `${d.type} ${trim((d.percent || 0) * 100, 1)}%` }}
                  legend={{ position: 'bottom' }}
                  statistic={{
                    title: { formatter: () => '合计请求 (req/s)' },
                    // 统计值字号走契约阶梯 20（§1.2：统计值 20–26），弃 22px 字面量
                    content: { formatter: () => fmtRate(pieTotal), style: { fontSize: 20 } },
                  }}
                  interactions={[{ type: 'element-active' }]}
                />
              ))}
            </ChartCard>
          </Col>
          <Col xs={24} md={12} lg={8}>
            <ChartCard title="说明" style={{ height: '100%' }}>
              <Typography.Paragraph type="secondary">
                数据源：控制台原生监控（PostgreSQL 存储，采集网关 Envoy 指标与访问日志），流量地图为访问来源地理聚合。本面板为控制台内置页面，使用 antd + Ant Design Charts + ECharts 渲染，不依赖外部容器或 iframe。含流量/延迟/协议/上游后端/安全拦截/延迟分布/资源水位/流量地图。
              </Typography.Paragraph>
            </ChartCard>
          </Col>
        </Row>
        <Row gutter={GUTTER} style={{ marginTop: GAP }} align="stretch">
          <Col span={24}>
            <ChartCard title="流量地图" description="按请求来源聚合的省份 / 国家分布 · 中国 / 全球双视图 · 60s 自动刷新" style={{ height: '100%' }}>
              <TrafficMap />
            </ChartCard>
          </Col>
        </Row>
      </Spin>
    </PageContainer>
  );
};

export default Dashboard;
