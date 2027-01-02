import IconAction, { IconConfirmAction } from '@/components/IconAction';
import SectionCard from '@/components/SectionCard';
import { FILTER_PAD, GAP, GUTTER, MODAL_W } from '@/components/tokens';
import FilterTable from '@/components/FilterTable';
import { ServiceSource, ServiceSourceTypes } from '@/interfaces/service-source';
import { Service } from '@/interfaces/service';
import { AlbTargetGroupPolicy, getTargetGroupPolicy, putTargetGroupPolicy } from '@/services/alb';
import { getServiceSources, addServiceSource, updateServiceSource, deleteServiceSource } from '@/services/service-source';
import { getGatewayServices } from '@/services';
import { DeleteOutlined, EditOutlined, PlusOutlined, RedoOutlined, SearchOutlined, SettingOutlined } from '@ant-design/icons';
import { PageContainer } from '@ant-design/pro-components';
import { useRequest } from 'ahooks';
import { Alert, Button, Col, Divider, Empty, Form, Input, InputNumber, Modal, Row, Select, Space, Switch, Tag, Tooltip, Typography, message } from 'antd';
import { history } from 'ice';
import React, { useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';

// 健康检查/会话/慢启动：通过后端 GET/PUT /v1/target-groups/{name}/policy 读写（见 services/alb.ts）。
// API 不可用（writable=false / 404 / 请求失败）时回退 localStorage('alb-tg-policy') 兜底，并以 Alert 提示。
// 字段语义对齐 Istio DestinationRule.trafficPolicy；后端字段名为 session，前端表单沿用 sessionAffinity，在此映射。
const POLICY_LS_KEY = 'alb-tg-policy';

interface TgPolicy {
  outlierDetection: {
    enabled: boolean;
    consecutive5xx: number;
    interval: number; // 秒
    baseEjectionTime: number; // 秒
    maxEjectionPercent: number; // 0-100
  };
  sessionAffinity: {
    enabled: boolean;
    cookieName: string;
    ttl: number; // 秒，0 表示会话级 Cookie
  };
  slowStart: {
    enabled: boolean;
    window: number; // 秒
    aggression: number; // >= 1
  };
}

const DEFAULT_TG_POLICY: TgPolicy = {
  outlierDetection: { enabled: false, consecutive5xx: 5, interval: 10, baseEjectionTime: 30, maxEjectionPercent: 10 },
  sessionAffinity: { enabled: false, cookieName: 'alb-affinity', ttl: 0 },
  slowStart: { enabled: false, window: 60, aggression: 1 },
};

// 单个目标组策略的展示状态：source=api 来自后端；source=local 为 localStorage 兜底。
interface TgPolicyState {
  policy: TgPolicy;
  source: 'api' | 'local';
  message?: string; // writable=false / 404 等不可用原因
}

// localStorage 兜底读写（仅在 API 不可用时使用）
const loadLocalPolicies = (): Record<string, TgPolicy> => {
  try {
    const raw = localStorage.getItem(POLICY_LS_KEY);
    if (raw) {
      const obj = JSON.parse(raw);
      if (obj && typeof obj === 'object' && !Array.isArray(obj)) return obj;
    }
  } catch (e) { /* ignore */ }
  return {};
};

const persistLocalPolicy = (name: string, policy: TgPolicy) => {
  const next = { ...loadLocalPolicies(), [name]: policy };
  try { localStorage.setItem(POLICY_LS_KEY, JSON.stringify(next)); } catch (e) { /* ignore */ }
};

const removeLocalPolicy = (name: string) => {
  const cur = loadLocalPolicies();
  if (!cur[name]) return;
  const next = { ...cur };
  delete next[name];
  try { localStorage.setItem(POLICY_LS_KEY, JSON.stringify(next)); } catch (e) { /* ignore */ }
};

// 后端策略 -> 前端表单结构（session -> sessionAffinity），缺失字段用 base 补齐
const fromApiPolicy = (res: AlbTargetGroupPolicy | null | undefined, base: TgPolicy = DEFAULT_TG_POLICY): TgPolicy => ({
  outlierDetection: { ...base.outlierDetection, ...(res?.outlierDetection || {}) },
  sessionAffinity: { ...base.sessionAffinity, ...(res?.session || {}) },
  slowStart: { ...base.slowStart, ...(res?.slowStart || {}) },
});

// 前端表单结构 -> PUT 请求体（sessionAffinity -> session）
const toApiPayload = (p: TgPolicy) => ({
  outlierDetection: p.outlierDetection,
  session: p.sessionAffinity,
  slowStart: p.slowStart,
});

const TargetGroup: React.FC = () => {
  const { t } = useTranslation();
  const [form] = Form.useForm();
  const [open, setOpen] = useState(false);
  const [editing, setEditing] = useState<ServiceSource | null>(null);
  // 列表筛选：仅影响表格展示行，成员/策略/编辑/删除弹窗仍使用原始 sources。
  const [keyword, setKeyword] = useState('');
  const [typeFilter, setTypeFilter] = useState('');
  const { loading, data: sources, run } = useRequest(getServiceSources, { manual: true });
  const { data: services, run: runServices } = useRequest(getGatewayServices, { manual: true });
  const [policyMap, setPolicyMap] = useState<Record<string, TgPolicyState>>({});
  const [policyEditing, setPolicyEditing] = useState<ServiceSource | null>(null);
  const [policyOpen, setPolicyOpen] = useState(false);
  const [policyLoading, setPolicyLoading] = useState(false);
  const [policySaving, setPolicySaving] = useState(false);
  const [policyModalMeta, setPolicyModalMeta] = useState<{ source: 'api' | 'local'; message?: string } | null>(null);
  const policyLoadSeq = useRef(0);
  const [policyForm] = Form.useForm();
  const outlierOn = Form.useWatch(['outlierDetection', 'enabled'], policyForm);
  const sessionOn = Form.useWatch(['sessionAffinity', 'enabled'], policyForm);
  const slowStartOn = Form.useWatch(['slowStart', 'enabled'], policyForm);

  useEffect(() => { run(); runServices(); }, []);

  // 列表加载后逐个拉取后端策略；API 不可用（writable=false / 404 / 请求失败）时回退 localStorage
  useEffect(() => {
    if (!sources) return;
    let cancelled = false;
    const local = loadLocalPolicies();
    Promise.all(
      sources.map(async (src): Promise<[string, TgPolicyState | null]> => {
        const localPolicy = local[src.name];
        try {
          const res = await getTargetGroupPolicy(src.name);
          if (res === null) {
            return [src.name, localPolicy
              ? { policy: localPolicy, source: 'local', message: '策略接口不可用（404）：后端尚未提供目标组策略端点。' }
              : null];
          }
          if (res.writable === false) {
            return [src.name, {
              policy: localPolicy || fromApiPolicy(res),
              source: 'local',
              message: res.message || '后端策略不可写（writable=false）。',
            }];
          }
          return [src.name, { policy: fromApiPolicy(res), source: 'api' }];
        } catch (e) {
          // 其余错误已由 request 拦截器统一弹窗提示，这里仅做兜底
          return [src.name, localPolicy
            ? { policy: localPolicy, source: 'local', message: '策略接口请求失败，已回退到浏览器本地缓存。' }
            : null];
        }
      }),
    ).then((entries) => {
      if (cancelled) return;
      const next: Record<string, TgPolicyState> = {};
      entries.forEach(([name, st]) => { if (st) next[name] = st; });
      setPolicyMap(next);
    });
    return () => { cancelled = true; };
  }, [sources]);

  const svcList: Service[] = Array.isArray(services) ? services : ((services as any)?.data || []);
  const membersOf = (src: ServiceSource) =>
    svcList.filter((s) => s.name === src.name || (s.name || '').startsWith(src.name + '.'));

  // 类型筛选项：从当前数据去重，label 复用类型列的现有 t() 名称；未出现在数据中的类型不展示。
  const typeOptions = useMemo(() => {
    const opts: { value: string; label: string }[] = [{ value: '', label: '全部' }];
    const seen: Record<string, boolean> = {};
    (Array.isArray(sources) ? sources : []).forEach((src) => {
      const key = src.type || '';
      if (!key || seen[key]) {
        return;
      }
      seen[key] = true;
      const cfg = ServiceSourceTypes[key];
      opts.push({ value: key, label: cfg?.i18n ? t(cfg.name) : (cfg?.name || key) });
    });
    return opts;
  }, [sources, t]);

  // 关键字匹配组名 name / domain / 成员服务名 membersOf(src)；类型匹配 type 字段值。
  const filteredSources = useMemo(() => {
    const kw = keyword.trim().toLowerCase();
    return (Array.isArray(sources) ? sources : []).filter((src) => {
      if (typeFilter && src.type !== typeFilter) {
        return false;
      }
      if (!kw) {
        return true;
      }
      const name = String(src.name || '').toLowerCase();
      const domain = String(src.domain || '').toLowerCase();
      if (name.includes(kw) || domain.includes(kw)) {
        return true;
      }
      return membersOf(src).some((s) => String(s.name || '').toLowerCase().includes(kw));
    });
  }, [sources, keyword, typeFilter, svcList]);

  const fillPolicyForm = (p?: TgPolicy) => {
    policyForm.setFieldsValue({
      outlierDetection: { ...DEFAULT_TG_POLICY.outlierDetection, ...(p?.outlierDetection || {}) },
      sessionAffinity: { ...DEFAULT_TG_POLICY.sessionAffinity, ...(p?.sessionAffinity || {}) },
      slowStart: { ...DEFAULT_TG_POLICY.slowStart, ...(p?.slowStart || {}) },
    });
  };

  const openPolicy = async (src: ServiceSource) => {
    setPolicyEditing(src);
    setPolicyOpen(true);
    policyForm.resetFields();
    // 先用已知缓存回填，避免表单空白；随后以 GET 结果为准
    const cached = policyMap[src.name];
    fillPolicyForm(cached?.policy);
    setPolicyModalMeta(cached ? { source: cached.source, message: cached.message } : null);
    const seq = ++policyLoadSeq.current;
    setPolicyLoading(true);
    const localPolicy = loadLocalPolicies()[src.name];
    try {
      const res = await getTargetGroupPolicy(src.name);
      if (seq !== policyLoadSeq.current) return; // 已切换目标组，丢弃过期响应
      if (res === null) {
        const reason = '策略接口不可用（404）：后端尚未提供目标组策略端点。';
        fillPolicyForm(localPolicy);
        setPolicyModalMeta({ source: 'local', message: reason });
        if (localPolicy) setPolicyMap((prev) => ({ ...prev, [src.name]: { policy: localPolicy, source: 'local', message: reason } }));
      } else if (res.writable === false) {
        const p = localPolicy || fromApiPolicy(res);
        const reason = res.message || '后端策略不可写（writable=false）。';
        fillPolicyForm(p);
        setPolicyModalMeta({ source: 'local', message: reason });
        setPolicyMap((prev) => ({ ...prev, [src.name]: { policy: p, source: 'local', message: reason } }));
      } else {
        const p = fromApiPolicy(res);
        fillPolicyForm(p);
        setPolicyModalMeta({ source: 'api' });
        setPolicyMap((prev) => ({ ...prev, [src.name]: { policy: p, source: 'api' } }));
      }
    } catch (e) {
      if (seq !== policyLoadSeq.current) return;
      // 错误已由 request 拦截器统一弹窗提示；回退本地缓存
      fillPolicyForm(localPolicy);
      setPolicyModalMeta({ source: 'local', message: '策略接口请求失败，已回退到浏览器本地缓存。' });
    }
    if (seq === policyLoadSeq.current) setPolicyLoading(false);
  };

  const submitPolicy = async () => {
    const v = await policyForm.validateFields();
    if (!policyEditing) return;
    const name = policyEditing.name;
    const policy: TgPolicy = {
      outlierDetection: {
        enabled: !!v.outlierDetection?.enabled,
        consecutive5xx: v.outlierDetection?.consecutive5xx ?? DEFAULT_TG_POLICY.outlierDetection.consecutive5xx,
        interval: v.outlierDetection?.interval ?? DEFAULT_TG_POLICY.outlierDetection.interval,
        baseEjectionTime: v.outlierDetection?.baseEjectionTime ?? DEFAULT_TG_POLICY.outlierDetection.baseEjectionTime,
        maxEjectionPercent: v.outlierDetection?.maxEjectionPercent ?? DEFAULT_TG_POLICY.outlierDetection.maxEjectionPercent,
      },
      sessionAffinity: {
        enabled: !!v.sessionAffinity?.enabled,
        cookieName: v.sessionAffinity?.cookieName || DEFAULT_TG_POLICY.sessionAffinity.cookieName,
        ttl: v.sessionAffinity?.ttl ?? DEFAULT_TG_POLICY.sessionAffinity.ttl,
      },
      slowStart: {
        enabled: !!v.slowStart?.enabled,
        window: v.slowStart?.window ?? DEFAULT_TG_POLICY.slowStart.window,
        aggression: v.slowStart?.aggression ?? DEFAULT_TG_POLICY.slowStart.aggression,
      },
    };
    // 本地兜底保存：写入 localStorage 并提示不会下发到网关
    const saveLocal = (reason?: string) => {
      persistLocalPolicy(name, policy);
      setPolicyMap((prev) => ({ ...prev, [name]: { policy, source: 'local', message: reason } }));
      setPolicyOpen(false);
      message.warning(`策略接口不可用，已保存到浏览器 localStorage（${POLICY_LS_KEY}），不会下发到网关${reason ? `：${reason}` : ''}`);
    };
    if (policyModalMeta?.source === 'local') {
      saveLocal(policyModalMeta.message);
      return;
    }
    setPolicySaving(true);
    try {
      const res = await putTargetGroupPolicy(name, toApiPayload(policy));
      if (res === null) {
        saveLocal('策略接口不可用（404）：后端尚未提供目标组策略端点。');
      } else if (res.writable === false) {
        saveLocal(res.message || '后端策略不可写（writable=false）。');
      } else {
        const saved = fromApiPolicy(res, policy);
        setPolicyMap((prev) => ({ ...prev, [name]: { policy: saved, source: 'api' } }));
        removeLocalPolicy(name); // API 已可写，清理过期的本地兜底
        setPolicyOpen(false);
        message.success('策略已保存到服务端');
      }
    } catch (e) { /* 错误已由 request 拦截器统一弹窗提示；保留弹窗供重试 */ }
    setPolicySaving(false);
  };

  const openCreate = () => { setEditing(null); form.resetFields(); setOpen(true); };
  const openEdit = (src: ServiceSource) => {
    setEditing(src);
    form.setFieldsValue({ name: src.name, type: src.type, domain: src.domain, port: src.port, protocol: (src as any).protocol || '' });
    setOpen(true);
  };

  const submit = async () => {
    const v = await form.validateFields();
    const payload: ServiceSource = { ...editing, name: v.name, type: v.type, domain: v.domain, port: v.port, protocol: v.protocol || undefined } as ServiceSource;
    try {
      if (editing) {
        await updateServiceSource({ ...payload, version: editing.version });
        message.success(t('targetGroup.updateOk'));
      } else {
        await addServiceSource(payload);
        message.success(t('targetGroup.createOk'));
      }
      setOpen(false);
      run(); runServices();
    } catch (e) { /* interceptor shows error */ }
  };

  const remove = async (name: string) => {
    try {
      await deleteServiceSource(name);
      message.success(t('targetGroup.deleteOk'));
      removeLocalPolicy(name); // 清理本地兜底
      setPolicyMap((prev) => {
        if (!prev[name]) return prev;
        const next = { ...prev };
        delete next[name];
        return next;
      });
      run(); runServices();
    } catch (e) { /* interceptor */ }
  };

  const columns = [
    { title: t('targetGroup.columns.name'), dataIndex: 'name', key: 'name', width: 160 },
    {
      title: t('targetGroup.columns.type'), dataIndex: 'type', key: 'type', width: 120,
      render: (v) => <Tag>{ServiceSourceTypes[v]?.i18n ? t(ServiceSourceTypes[v].name) : (ServiceSourceTypes[v]?.name || v)}</Tag>,
    },
    {
      title: '域名/地址', dataIndex: 'domain', key: 'domain', width: 200,
      render: (v: string, src: ServiceSource) => (v
        ? <Typography.Text code copyable={{ text: v }}>{v}</Typography.Text>
        : <Typography.Text type="secondary">-</Typography.Text>),
    },
    {
      title: t('targetGroup.columns.members'), key: 'members',
      render: (_, src: ServiceSource) => (
        <Space size={[4, 4]} wrap>
          {membersOf(src).map((s, i) => <Tag key={i} color="blue">{s.name}:{s.port}</Tag>)}
        </Space>
      ),
    },
    { title: t('targetGroup.columns.count'), key: 'count', width: 90, render: (_, src) => membersOf(src).length },
    {
      title: t('targetGroup.columns.health'), key: 'health', width: 180,
      render: (_, src: ServiceSource) => {
        const entry = policyMap[src.name];
        if (!entry) return '-';
        const p = entry.policy;
        const anyEnabled = p.outlierDetection.enabled || p.sessionAffinity.enabled || p.slowStart.enabled;
        return (
          <Space size={[4, 4]} wrap>
            {p.outlierDetection.enabled && <Tag color="orange">离群检测</Tag>}
            {p.sessionAffinity.enabled && <Tag color="blue">会话保持</Tag>}
            {p.slowStart.enabled && <Tag color="green">慢启动</Tag>}
            {!anyEnabled && <Tag>未启用</Tag>}
            {entry.source === 'api' ? <Tag color="cyan">服务端</Tag> : <Tag color="warning">本地兜底</Tag>}
          </Space>
        );
      },
    },
    {
      title: t('targetGroup.columns.action'), key: 'action', width: 100,
      render: (_, src: ServiceSource) => (
        <Space size={4}>
          <IconAction icon={<EditOutlined />} tip={t('targetGroup.edit')} onClick={() => openEdit(src)} />
          <IconAction icon={<SettingOutlined />} tip="策略配置（健康检查/会话/慢启动）" onClick={() => openPolicy(src)} />
          <IconConfirmAction
            icon={<DeleteOutlined />}
            tip={t('targetGroup.delete')}
            confirmTitle={t('targetGroup.deleteConfirm')}
            onConfirm={() => remove(src.name)}
          />
        </Space>
      ),
    },
  ];

  return (
    // 描述迁移：PageContainer content 被壳层隐藏，改 SectionCard 顶部 12px 说明行（契约 §1.3.1）
    <PageContainer>
      <SectionCard
        title={t('targetGroup.cardTitle')}
        description={t('targetGroup.description')}
        style={{ marginBottom: GAP }}
        extra={
          <Space>
            <a onClick={() => history?.push('/route')}>{t('targetGroup.configureRoutes')}</a>
            <Button type="primary" icon={<PlusOutlined />} onClick={openCreate}>{t('targetGroup.create')}</Button>
            {/* 刷新钮补 Tooltip + aria（契约 §1.3.4） */}
            <Tooltip title={t('misc.refresh', '刷新')}>
              <Button icon={<RedoOutlined />} onClick={() => { run(); runServices(); }} aria-label={t('misc.refresh', '刷新')} />
            </Tooltip>
          </Space>
        }
      >
        <FilterTable
          loading={loading}
          dataSource={filteredSources}
          rowKey="name"
          columns={columns}
          size="middle"
          pagination={false}
          locale={{ emptyText: <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="暂无数据" className="hg-empty-list" /> }}
          filterBar={(
            <Space wrap size={8} style={{ padding: `${FILTER_PAD}px 0` }}>
              <Input
                allowClear
                prefix={<SearchOutlined />}
                placeholder="搜索组名 / 域名 / 成员"
                aria-label="搜索组名 / 域名 / 成员"
                value={keyword}
                onChange={(e) => setKeyword(e.target.value)}
                style={{ width: 240 }}
              />
              <Space size={6}>
                <Typography.Text type="secondary" style={{ fontSize: 13 }}>类型</Typography.Text>
                <Select
                  aria-label="类型筛选"
                  value={typeFilter}
                  onChange={(value) => setTypeFilter(value || '')}
                  options={typeOptions}
                  style={{ width: 140 }}
                />
              </Space>
            </Space>
          )}
        />
      </SectionCard>

      <Modal title={editing ? t('targetGroup.editTitle') : t('targetGroup.createTitle')} open={open} width={MODAL_W.form} onOk={submit} onCancel={() => setOpen(false)} destroyOnHidden>
        <Form form={form} layout="vertical">
          <Form.Item name="name" label={t('targetGroup.form.name')} rules={[{ required: true }]}>
            <Input disabled={!!editing} placeholder="my-backend" />
          </Form.Item>
          <Form.Item name="type" label={t('targetGroup.form.type')} initialValue="static" rules={[{ required: true }]}>
            <Select options={Object.values(ServiceSourceTypes).filter((x) => x.enabled).map((x) => ({ value: x.key, label: x.i18n ? t(x.name) : x.name }))} />
          </Form.Item>
          <Form.Item name="domain" label={t('targetGroup.form.domain')} rules={[{ required: true }]}>
            <Input placeholder="10.0.0.1 / backend.example.com" />
          </Form.Item>
          <Form.Item name="port" label={t('targetGroup.form.port')} initialValue={80} rules={[{ required: true }]}>
            <InputNumber min={1} max={65535} precision={0} style={{ width: '100%' }} />
          </Form.Item>
          <Form.Item name="protocol" label={t('targetGroup.form.protocol')} initialValue="">
            <Select options={[{ value: '', label: t('targetGroup.form.unspecified') }, { value: 'http', label: 'HTTP' }, { value: 'https', label: 'HTTPS' }]} />
          </Form.Item>
        </Form>
      </Modal>

      <Modal
        title={policyEditing ? `健康检查/会话/慢启动 - ${policyEditing.name}` : '健康检查/会话/慢启动'}
        open={policyOpen}
        onOk={submitPolicy}
        onCancel={() => setPolicyOpen(false)}
        okText="保存"
        cancelText="取消"
        width={MODAL_W.complex}
        forceRender
        loading={policyLoading}
        confirmLoading={policySaving}
        okButtonProps={{ disabled: policyLoading }}
      >
        {policyModalMeta?.source === 'local' && (
          <Alert
            type="warning"
            showIcon
            style={{ marginBottom: GAP }}
            message="策略接口不可用，已启用本地兜底"
            description={`${policyModalMeta.message || ''}以下配置仅保存在浏览器 localStorage（${POLICY_LS_KEY}），不会下发到网关。`}
          />
        )}
        {policyModalMeta?.source === 'api' && (
          <Alert
            type="info"
            showIcon
            style={{ marginBottom: GAP }}
            message="策略将保存到服务端"
            description="通过 GET/PUT /v1/target-groups/{name}/policy 读写；若接口不可用将自动回退到浏览器本地缓存。"
          />
        )}
        <Form form={policyForm} layout="vertical">
          {/* 卡内 Divider 一律 dashed（契约 §1.3.5）；Row gutter 统一 GUTTER；Col 补断点 */}
          <Divider dashed>被动离群检测（outlierDetection）</Divider>
          <Form.Item name={['outlierDetection', 'enabled']} label="启用被动离群检测" valuePropName="checked">
            <Switch />
          </Form.Item>
          <Row gutter={GUTTER}>
            <Col xs={24} md={12}>
              <Form.Item
                name={['outlierDetection', 'consecutive5xx']}
                label="连续 5xx 次数"
                rules={outlierOn ? [{ required: true, message: '请输入连续 5xx 次数' }] : []}
              >
                <InputNumber min={1} max={100} precision={0} disabled={!outlierOn} style={{ width: '100%' }} />
              </Form.Item>
            </Col>
            <Col xs={24} md={12}>
              <Form.Item
                name={['outlierDetection', 'interval']}
                label="检测间隔"
                rules={outlierOn ? [{ required: true, message: '请输入检测间隔' }] : []}
              >
                <InputNumber min={1} precision={0} addonAfter="秒" disabled={!outlierOn} style={{ width: '100%' }} />
              </Form.Item>
            </Col>
          </Row>
          <Row gutter={GUTTER}>
            <Col xs={24} md={12}>
              <Form.Item
                name={['outlierDetection', 'baseEjectionTime']}
                label="基础驱逐时间"
                rules={outlierOn ? [{ required: true, message: '请输入基础驱逐时间' }] : []}
              >
                <InputNumber min={1} precision={0} addonAfter="秒" disabled={!outlierOn} style={{ width: '100%' }} />
              </Form.Item>
            </Col>
            <Col xs={24} md={12}>
              <Form.Item
                name={['outlierDetection', 'maxEjectionPercent']}
                label="最大驱逐比例"
                rules={outlierOn ? [{ required: true, message: '请输入最大驱逐比例' }] : []}
              >
                <InputNumber min={0} max={100} precision={0} addonAfter="%" disabled={!outlierOn} style={{ width: '100%' }} />
              </Form.Item>
            </Col>
          </Row>
          <Divider dashed>会话保持（Cookie）</Divider>
          <Form.Item name={['sessionAffinity', 'enabled']} label="启用会话保持" valuePropName="checked">
            <Switch />
          </Form.Item>
          <Row gutter={GUTTER}>
            <Col xs={24} md={12}>
              <Form.Item
                name={['sessionAffinity', 'cookieName']}
                label="Cookie 名称"
                rules={[
                  { required: !!sessionOn, message: '请输入 Cookie 名称' },
                  { pattern: /^[A-Za-z0-9_-]+$/, message: '仅支持字母、数字、下划线和中划线' },
                ]}
              >
                <Input placeholder="alb-affinity" disabled={!sessionOn} />
              </Form.Item>
            </Col>
            <Col xs={24} md={12}>
              <Form.Item
                name={['sessionAffinity', 'ttl']}
                label="Cookie TTL"
                tooltip="0 表示会话级 Cookie（浏览器关闭即失效）"
                rules={sessionOn ? [{ required: true, message: '请输入 Cookie TTL' }] : []}
              >
                <InputNumber min={0} precision={0} addonAfter="秒" disabled={!sessionOn} style={{ width: '100%' }} />
              </Form.Item>
            </Col>
          </Row>
          <Divider dashed>慢启动（slowStart）</Divider>
          <Form.Item name={['slowStart', 'enabled']} label="启用慢启动" valuePropName="checked">
            <Switch />
          </Form.Item>
          <Row gutter={GUTTER}>
            <Col xs={24} md={12}>
              <Form.Item
                name={['slowStart', 'window']}
                label="慢启动窗口"
                rules={slowStartOn ? [{ required: true, message: '请输入慢启动窗口' }] : []}
              >
                <InputNumber min={1} precision={0} addonAfter="秒" disabled={!slowStartOn} style={{ width: '100%' }} />
              </Form.Item>
            </Col>
            <Col xs={24} md={12}>
              <Form.Item
                name={['slowStart', 'aggression']}
                label="激进系数（aggression）"
                tooltip="值越大，新实例权重上升越慢"
                rules={slowStartOn ? [{ required: true, message: '请输入激进系数' }] : []}
              >
                <InputNumber min={1} step={0.1} precision={1} disabled={!slowStartOn} style={{ width: '100%' }} />
              </Form.Item>
            </Col>
          </Row>
        </Form>
      </Modal>
    </PageContainer>
  );
};

export default TargetGroup;
