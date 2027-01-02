import {
  BellOutlined,
  DashboardOutlined,
  DeleteOutlined,
  EditOutlined,
  PlusOutlined,
  ReloadOutlined,
  SearchOutlined,
  StopOutlined,
  ThunderboltOutlined,
} from '@ant-design/icons';
import { Alert, Button, Col, Empty, Form, Input, InputNumber, Modal, Row, Select, Space, Switch, Tag, Typography, message } from 'antd';
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { PageContainer } from '@ant-design/pro-components';
import FilterTable from '@/components/FilterTable';
import ListToolbar from '@/components/ListToolbar';
import SectionCard from '@/components/SectionCard';
import { DESC_COLOR, GAP, GUTTER, MODAL_W } from '@/components/tokens';
import IconAction, { IconConfirmAction } from '@/components/IconAction';
import StatCard from '@/components/StatCard';
import { instant, scalar } from '@/services/metrics';
import { getMetricsStats, MetricsStats, notify } from '@/services/observability';

const STORAGE_KEY = 'alb-alert-rules';
const WEBHOOK_KEY = 'alb-alert-webhook';
// 与概览页同口径的业务监听过滤（HTTP:8080 / HTTPS:8443）
const BIZ = 'http_conn_manager_prefix=~"outbound_0.0.0.0_8080|outbound_0.0.0.0_8443"';

type MetricKey = 'rate403' | 'qps' | 'p99';
type CompareOp = '>' | '>=' | '<' | '<=';

interface AlertRule {
  id: string;
  name: string;
  metric: MetricKey;
  op: CompareOp;
  threshold: number;
  enabled: boolean;
}

const METRIC_META: Record<MetricKey, { label: string; unit: string }> = {
  rate403: { label: '403 速率', unit: '次/秒' },
  qps: { label: 'QPS', unit: '次/秒' },
  p99: { label: 'P99 延迟', unit: 'ms' },
};

const OPS: { value: CompareOp; label: string }[] = [
  { value: '>', label: '大于 (>)' },
  { value: '>=', label: '大于等于 (≥)' },
  { value: '<', label: '小于 (<)' },
  { value: '<=', label: '小于等于 (≤)' },
];

const genId = () => Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 8);

// 从 localStorage 读取规则并做容错校验，损坏数据按空列表处理
const loadRules = (): AlertRule[] => {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return [];
    const arr = JSON.parse(raw);
    if (!Array.isArray(arr)) return [];
    return arr
      .filter((r) => r && typeof r.name === 'string' && METRIC_META[r.metric as MetricKey] && typeof r.threshold === 'number' && Number.isFinite(r.threshold))
      .map((r) => ({
        id: r.id ? String(r.id) : genId(),
        name: r.name,
        metric: r.metric as MetricKey,
        op: OPS.some((o) => o.value === r.op) ? (r.op as CompareOp) : '>',
        threshold: r.threshold,
        enabled: r.enabled !== false,
      }));
  } catch (e) {
    return [];
  }
};

const persistRules = (rules: AlertRule[]) => {
  try { localStorage.setItem(STORAGE_KEY, JSON.stringify(rules)); } catch (e) { /* 存储失败忽略 */ }
};

interface WebhookConfig {
  url: string;
  enabled: boolean;
}

// 从 localStorage 读取 Webhook 通知配置并做容错校验，损坏数据按未启用处理
const loadWebhook = (): WebhookConfig => {
  try {
    const raw = localStorage.getItem(WEBHOOK_KEY);
    if (!raw) return { url: '', enabled: false };
    const c = JSON.parse(raw);
    return {
      url: c && typeof c.url === 'string' ? c.url : '',
      enabled: !!(c && c.enabled === true),
    };
  } catch (e) {
    return { url: '', enabled: false };
  }
};

const persistWebhook = (c: WebhookConfig) => {
  try { localStorage.setItem(WEBHOOK_KEY, JSON.stringify(c)); } catch (e) { /* 存储失败忽略 */ }
};

const compare = (v: number, op: CompareOp, t: number): boolean => {
  if (op === '>') return v > t;
  if (op === '>=') return v >= t;
  if (op === '<') return v < t;
  return v <= t;
};

const fmtVal = (metric: MetricKey, v: number): string =>
  v.toLocaleString(undefined, { maximumFractionDigits: metric === 'p99' ? 1 : 3 });

const EMPTY_STATS: MetricsStats = { qps: null, rate403: null, p99: null };

const Alerts: React.FC = () => {
  const [rules, setRules] = useState<AlertRule[]>(loadRules);
  const [stats, setStats] = useState<MetricsStats>(EMPTY_STATS);
  const [lastEval, setLastEval] = useState<Date | null>(null);
  const [evaluating, setEvaluating] = useState(false);
  const [webhook, setWebhook] = useState<WebhookConfig>(loadWebhook);
  const [testing, setTesting] = useState(false);
  const [notifyError, setNotifyError] = useState<string | null>(null);
  const [open, setOpen] = useState(false);
  const [editing, setEditing] = useState<AlertRule | null>(null);
  // 列表筛选：关键字（匹配规则名称）与状态（全部/启用/停用/已触发）
  const [keyword, setKeyword] = useState('');
  const [statusFilter, setStatusFilter] = useState('all');
  const [form] = Form.useForm();
  // /v1/metrics/stats 可用性：null=未探测，true/false=探测结果（不可用后不再重复探测）
  const statsApiOk = useRef<boolean | null>(null);

  const updateRules = (next: AlertRule[]) => {
    setRules(next);
    persistRules(next);
  };

  const updateWebhook = (next: WebhookConfig) => {
    setWebhook(next);
    persistWebhook(next);
  };

  const evaluate = useCallback(async () => {
    setEvaluating(true);
    let s: MetricsStats | null = null;
    if (statsApiOk.current !== false) {
      s = await getMetricsStats();
      statsApiOk.current = s !== null;
    }
    if (!s) {
      // 回退：现有 metrics 服务即时查询（与概览页同口径；上游失败时后端返回空结果，不弹错）
      try {
        const [qps, r403, p99] = await Promise.all([
          instant(`sum(rate(envoy_http_downstream_rq_total{${BIZ}}[5m]))`),
          instant('sum(rate(envoy_cluster_external_upstream_rq_403[5m]))'),
          instant(`histogram_quantile(0.99, sum by (le) (rate(envoy_http_downstream_rq_time_bucket{${BIZ}}[5m])))`),
        ]);
        s = { qps: scalar(qps), rate403: scalar(r403), p99: scalar(p99) };
      } catch (e) {
        s = EMPTY_STATS;
      }
    }
    setStats(s);
    setLastEval(new Date());
    setEvaluating(false);
  }, []);

  // 挂载即评估一次，此后每 30s 轮询
  useEffect(() => {
    evaluate();
    const timer = setInterval(evaluate, 30000);
    return () => clearInterval(timer);
  }, [evaluate]);

  // 触发判定在渲染期派生：规则或指标任一变化即时反映
  const triggeredIds = new Set<string>();
  rules.forEach((r) => {
    const v = stats[r.metric];
    if (r.enabled && v !== null && compare(v, r.op, r.threshold)) triggeredIds.add(r.id);
  });
  const triggeredRules = rules.filter((r) => triggeredIds.has(r.id));
  const metricTriggered = (m: MetricKey) => triggeredRules.some((r) => r.metric === m);

  // Webhook 自动通知：仅在"新触发"（未触发→触发）时发送一次，持续触发期间不重复推送；
  // notify 失败静默返回（不弹全局错误框），仅页内提示。
  const notifiedRef = useRef<Set<string>>(new Set());
  const triggeredKey = triggeredRules.map((r) => r.id).sort().join(',');
  useEffect(() => {
    const prev = notifiedRef.current;
    const newly = triggeredRules.filter((r) => !prev.has(r.id));
    notifiedRef.current = new Set(triggeredRules.map((r) => r.id));
    const url = (webhook.url || '').trim();
    if (!webhook.enabled || !url || newly.length === 0) return;
    newly.forEach((r) => {
      notify(url, {
        rule: r.name,
        metric: r.metric,
        value: stats[r.metric],
        threshold: r.threshold,
        time: new Date().toISOString(),
      }).then((res) => {
        if (res.ok) {
          setNotifyError(null);
        } else {
          setNotifyError(`Webhook 通知发送失败${res.status ? `（HTTP ${res.status}）` : ''}，告警仍在本页展示，请检查通知渠道配置。`);
        }
      });
    });
    // 仅在触发集合变化时评估新触发；webhook/stats 取变化当次的最新值
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [triggeredKey]);

  // 列表筛选：关键字匹配规则名称；状态口径与「状态」列一致（已触发优先，其余按启用/停用划分）
  const filteredRules = useMemo(() => {
    const kw = keyword.trim().toLowerCase();
    const triggered = new Set(triggeredKey ? triggeredKey.split(',') : []);
    return rules.filter((r) => {
      if (kw && !r.name.toLowerCase().includes(kw)) return false;
      if (statusFilter === 'triggered') return triggered.has(r.id);
      if (statusFilter === 'enabled') return r.enabled && !triggered.has(r.id);
      if (statusFilter === 'disabled') return !r.enabled;
      return true;
    });
  }, [rules, keyword, statusFilter, triggeredKey]);
  const hasRuleFilter = keyword.trim() !== '' || statusFilter !== 'all';

  const testWebhook = async () => {
    const url = (webhook.url || '').trim();
    if (!url) { message.warning('请先填写 Webhook URL'); return; }
    if (!/^https?:\/\//i.test(url)) { message.warning('Webhook URL 需以 http:// 或 https:// 开头'); return; }
    setTesting(true);
    const res = await notify(url, { test: true });
    setTesting(false);
    if (res.ok) {
      setNotifyError(null);
      message.success(`测试通知发送成功${res.status ? `（HTTP ${res.status}）` : ''}`);
    } else {
      message.error(`测试通知失败${res.status ? `（HTTP ${res.status}）` : ''}${res.message ? `：${res.message}` : ''}`);
    }
  };

  const openCreate = () => { setEditing(null); form.resetFields(); setOpen(true); };
  const openEdit = (r: AlertRule) => {
    setEditing(r);
    form.setFieldsValue({ name: r.name, metric: r.metric, op: r.op, threshold: r.threshold, enabled: r.enabled });
    setOpen(true);
  };

  const submit = async () => {
    const v = await form.validateFields();
    const rule: AlertRule = {
      id: editing ? editing.id : genId(),
      name: (v.name || '').trim(),
      metric: v.metric,
      op: v.op,
      threshold: v.threshold,
      enabled: v.enabled !== false,
    };
    updateRules(editing ? rules.map((r) => (r.id === editing.id ? rule : r)) : [...rules, rule]);
    message.success(editing ? '告警规则已更新' : '告警规则已创建');
    setOpen(false);
  };

  const remove = (id: string) => {
    updateRules(rules.filter((r) => r.id !== id));
    message.success('告警规则已删除');
  };

  const valueText = (m: MetricKey) => (stats[m] === null ? '-' : fmtVal(m, stats[m] as number));

  return (
    <PageContainer>
      {/* 描述迁移：PageContainer content 被壳层隐藏，改内容顶部 12px 说明行（契约 §1.3.1） */}
      <div style={{ fontSize: 12, color: DESC_COLOR, lineHeight: 1.5, marginBottom: GAP }}>
        Webhook 通知渠道已支持（见下方「通知渠道」），邮件 / 钉钉待接入。规则保存在浏览器 localStorage（alb-alert-rules），每 30 秒自动评估一次。
      </div>
      {triggeredRules.length > 0 && (
        <Alert
          type="error"
          showIcon
          style={{ marginBottom: GAP }}
          message={`已触发 ${triggeredRules.length} 条告警规则`}
          description={
            // 间距走刻度 4（弃 size=2 字面量，§1.2）
            <Space direction="vertical" size={4}>
              {triggeredRules.map((r) => (
                <span key={r.id}>
                  {r.name}：当前 {METRIC_META[r.metric].label} {valueText(r.metric)} {METRIC_META[r.metric].unit}，条件 {r.op} {r.threshold} {METRIC_META[r.metric].unit}
                </span>
              ))}
            </Space>
          }
        />
      )}
      {/* Row gutter 统一 GUTTER（§1.4 裁定） */}
      <Row gutter={GUTTER} style={{ marginBottom: GAP }}>
        <Col xs={12} sm={8} lg={6}>
          <StatCard icon={<StopOutlined />} tone={metricTriggered('rate403') ? 'red' : 'blue'} title="403 速率" value={valueText('rate403')} subnote="次/秒" />
        </Col>
        <Col xs={12} sm={8} lg={6}>
          <StatCard icon={<ThunderboltOutlined />} tone={metricTriggered('qps') ? 'red' : 'blue'} title="QPS" value={valueText('qps')} subnote="次/秒" />
        </Col>
        <Col xs={12} sm={8} lg={6}>
          <StatCard icon={<DashboardOutlined />} tone={metricTriggered('p99') ? 'red' : 'blue'} title="P99 延迟" value={valueText('p99')} subnote="ms" />
        </Col>
        <Col xs={12} sm={8} lg={6}>
          <StatCard
            icon={<BellOutlined />}
            tone={triggeredRules.length > 0 ? 'red' : 'green'}
            title="触发告警"
            value={triggeredRules.length}
            subnote={lastEval ? `最近评估 ${lastEval.toLocaleTimeString()}` : '等待首次评估'}
          />
        </Col>
      </Row>

      {/* 峰巢形态：工具条在卡之上，左关键字搜索，右立即评估/新建；状态筛选集成「状态」列头 */}
      <ListToolbar
        search={(
          <Input
            allowClear
            prefix={<SearchOutlined />}
            placeholder="搜索规则名称"
            aria-label="搜索规则名称"
            value={keyword}
            onChange={(e) => setKeyword(e.target.value)}
            style={{ width: 200 }}
          />
        )}
        extra={(
          <Space>
            <Button icon={<ReloadOutlined />} loading={evaluating} onClick={evaluate}>立即评估</Button>
            <Button type="primary" icon={<PlusOutlined />} onClick={openCreate}>新建规则</Button>
          </Space>
        )}
      />
      <SectionCard
        title="告警规则"
        description="规则存储于浏览器本地（localStorage）；指标来源：内置统计接口 /v1/metrics/stats（若可用）或 Prometheus 即时查询。"
        style={{ marginBottom: GAP }}
      >
        <FilterTable
          rowKey="id"
          size="middle"
          loading={evaluating}
          dataSource={filteredRules}
          pagination={false}
          headerFilters={{
            status: (
              <Select
                value={statusFilter}
                onChange={(v) => setStatusFilter(v)}
                style={{ width: 120 }}
                options={[
                  { value: 'all', label: '全部' },
                  { value: 'enabled', label: '启用' },
                  { value: 'disabled', label: '停用' },
                  { value: 'triggered', label: '已触发' },
                ]}
              />
            ),
          }}
          // 触发行底色走语义变量（弃 #fff1f0，深色适配）
          onRow={(r) => ({ style: triggeredIds.has(r.id) ? { background: 'var(--hg-error-soft)' } : {} })}
          locale={{ emptyText: <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description={hasRuleFilter ? '无匹配的告警规则' : '暂无告警规则，点击上方工具条「新建规则」'} className="hg-empty-list" /> }}
          columns={[
            { title: '名称', dataIndex: 'name', key: 'name', ellipsis: true },
            { title: '指标', dataIndex: 'metric', key: 'metric', width: 120, render: (v: MetricKey) => <Tag color="blue">{METRIC_META[v] ? METRIC_META[v].label : v}</Tag> },
            { title: '触发条件', key: 'cond', width: 180, render: (_: any, r: AlertRule) => `${r.op} ${r.threshold} ${METRIC_META[r.metric].unit}` },
            // 数字列 tabular-nums 等宽数字（契约 §1.3.8）
            { title: '当前值', key: 'cur', width: 120, render: (_: any, r: AlertRule) => <span style={{ fontVariantNumeric: 'tabular-nums' }}>{valueText(r.metric)}</span> },
            {
              title: '启用', dataIndex: 'enabled', key: 'enabled', width: 80,
              render: (v: boolean, r: AlertRule) => (
                <Switch size="small" checked={v} onChange={(checked) => updateRules(rules.map((x) => (x.id === r.id ? { ...x, enabled: checked } : x)))} />
              ),
            },
            {
              title: '状态', key: 'status', width: 100,
              render: (_: any, r: AlertRule) => {
                if (!r.enabled) return <Tag>已停用</Tag>;
                if (stats[r.metric] === null) return <Tag>无数据</Tag>;
                return triggeredIds.has(r.id) ? <Tag color="red">已触发</Tag> : <Tag color="green">正常</Tag>;
              },
            },
            {
              title: '操作', key: 'action', width: 80,
              render: (_: any, r: AlertRule) => (
                <Space size={4}>
                  <IconAction icon={<EditOutlined />} tip="编辑" onClick={() => openEdit(r)} />
                  <IconConfirmAction
                    icon={<DeleteOutlined />}
                    tip="删除"
                    confirmTitle="确认删除该告警规则？"
                    onConfirm={() => remove(r.id)}
                  />
                </Space>
              ),
            },
          ]}
        />
      </SectionCard>

      <SectionCard
        title="通知渠道"
        description="告警新触发时经后端 /v1/observability/notify 转发至 Webhook；配置保存在浏览器 localStorage（alb-alert-webhook）。"
        style={{ marginBottom: GAP }}
      >
        <Space direction="vertical" size={8} style={{ width: '100%' }}>
          <Space wrap>
            <span>启用 Webhook 通知</span>
            <Switch checked={webhook.enabled} onChange={(checked) => updateWebhook({ ...webhook, enabled: checked })} />
            <Typography.Text type="secondary">启用后规则新触发时自动推送告警内容（规则、指标、当前值、阈值、时间），持续触发期间不重复发送。</Typography.Text>
          </Space>
          <Space.Compact style={{ width: '100%' }}>
            <Input
              addonBefore="Webhook URL"
              placeholder="如 https://example.com/alert-webhook"
              value={webhook.url}
              onChange={(e) => updateWebhook({ ...webhook, url: e.target.value })}
              allowClear
            />
            <Button loading={testing} onClick={testWebhook}>测试</Button>
          </Space.Compact>
          {notifyError && (
            <Alert type="warning" showIcon closable message={notifyError} onClose={() => setNotifyError(null)} />
          )}
          <Alert type="info" showIcon message="邮件 / 钉钉渠道待接入；当前支持通用 Webhook。通知失败不影响页内告警展示。" />
        </Space>
      </SectionCard>

      <Modal title={editing ? '编辑告警规则' : '新建告警规则'} open={open} width={MODAL_W.form} onOk={submit} onCancel={() => setOpen(false)} forceRender>
        <Form form={form} layout="vertical" initialValues={{ metric: 'rate403', op: '>', enabled: true }}>
          <Form.Item name="name" label="规则名称" rules={[{ required: true, message: '请输入规则名称' }]}>
            <Input placeholder="如 403 拦截速率过高" maxLength={60} />
          </Form.Item>
          <Form.Item name="metric" label="指标" rules={[{ required: true }]}>
            <Select options={(Object.keys(METRIC_META) as MetricKey[]).map((k) => ({ value: k, label: `${METRIC_META[k].label}（${METRIC_META[k].unit}）` }))} />
          </Form.Item>
          <Form.Item name="op" label="比较符" rules={[{ required: true }]}>
            <Select options={OPS} />
          </Form.Item>
          <Form.Item name="threshold" label="阈值" rules={[{ required: true, message: '请输入阈值' }]}>
            <InputNumber min={0} style={{ width: '100%' }} placeholder="如 10" />
          </Form.Item>
          <Form.Item name="enabled" label="启用" valuePropName="checked">
            <Switch />
          </Form.Item>
        </Form>
      </Modal>
    </PageContainer>
  );
};

export default Alerts;
