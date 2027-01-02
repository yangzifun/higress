import React, { useCallback, useEffect, useRef, useState } from 'react';
import { Alert, Button, Divider, Form, Input, InputNumber, message, Select, Space, Switch, Tabs, Typography } from 'antd';
import { PageContainer } from '@ant-design/pro-components';
import { useTranslation } from 'react-i18next';
import SectionCard, { SubSection } from '@/components/SectionCard';
import IconAction from '@/components/IconAction';
import { GAP } from '@/components/tokens';
import { DeleteOutlined } from '@ant-design/icons';
import { AlbInstanceScope, getScopedInstance, putScopedInstance } from '@/services/alb';
import { getGatewayDomains } from '@/services/domain';
import { getGatewayRoutes } from '@/services/route';

// 限流页：两个独立插件配置，互不覆盖。
// 1) key-rate-limit（wasm-cpp key_rate_limit，本地限流）：
//    README 真实字段：limit_by_header / limit_by_param（二选一）+ limit_keys[{ key, query_per_second/minute/hour/day }]。
//    该插件不支持 consumer / rule_items / rule_name（那些属于 cluster-key-rate-limit）；键值为精确匹配，无 * 通配。
//    支持全局/域名/路由三种作用域，按作用域读写对应 plugin-instances 端点；简化表单管理 QPS（query_per_second）。
// 2) cluster-key-rate-limit（wasm-go，Redis 集群级限流，仅全局作用域）：
//    README 真实字段：rule_name（必填）+ redis（必填，service_name 必填）+ global_threshold / rule_items（至少一项，可混合配置，
//    所有命中规则 all-match OR 叠加，任一触发即拒绝）+ show_limit_quota_header / rejected_code / rejected_msg / failure_mode。
//    rule_items 每条（最多 10 条）limit_by_header/param/consumer/cookie/per_header/per_param/per_consumer/per_cookie/per_ip 中选填一项 + limit_keys；
//    per_*（除 per_ip）键值仅接受 * 或 regexp:...；per_ip 来源为 from-header-<header名> 或 from-remote-addr，IP/CIDR 写在 limit_keys。

const { Text } = Typography;

interface LimitKeyRow {
  key: string;
  qps: number | null;
}

// ---- cluster-key-rate-limit 相关常量与类型（字段名严格对照 README） ----

// 阈值时间单位，对应 query_per_second / query_per_minute / query_per_hour / query_per_day
type ClusterUnit = 'second' | 'minute' | 'hour' | 'day';
const CLUSTER_UNITS: ClusterUnit[] = ['second', 'minute', 'hour', 'day'];
const CLUSTER_UNIT_OPTIONS = [
  { value: 'second', label: '每秒（query_per_second）' },
  { value: 'minute', label: '每分钟（query_per_minute）' },
  { value: 'hour', label: '每小时（query_per_hour）' },
  { value: 'day', label: '每天（query_per_day）' },
];

// rule_items 的 limit_by_* 类型（README：limit_by_* 中选填一项）
type ClusterLimitBy =
  | 'header'
  | 'param'
  | 'consumer'
  | 'cookie'
  | 'per_header'
  | 'per_param'
  | 'per_consumer'
  | 'per_cookie'
  | 'per_ip';
const LIMIT_BY_OPTIONS: { value: ClusterLimitBy; label: string }[] = [
  { value: 'header', label: '请求头精确匹配（limit_by_header）' },
  { value: 'param', label: 'URL 参数精确匹配（limit_by_param）' },
  { value: 'consumer', label: 'Consumer 精确匹配（limit_by_consumer）' },
  { value: 'cookie', label: 'Cookie 精确匹配（limit_by_cookie）' },
  { value: 'per_header', label: '按请求头值分别限流（limit_by_per_header）' },
  { value: 'per_param', label: '按 URL 参数值分别限流（limit_by_per_param）' },
  { value: 'per_consumer', label: '按 Consumer 分别限流（limit_by_per_consumer）' },
  { value: 'per_cookie', label: '按 Cookie 值分别限流（limit_by_per_cookie）' },
  { value: 'per_ip', label: '按客户端 IP 限流（limit_by_per_ip）' },
];
const LIMIT_BY_FIELD: Record<ClusterLimitBy, string> = {
  header: 'limit_by_header',
  param: 'limit_by_param',
  consumer: 'limit_by_consumer',
  cookie: 'limit_by_cookie',
  per_header: 'limit_by_per_header',
  per_param: 'limit_by_per_param',
  per_consumer: 'limit_by_per_consumer',
  per_cookie: 'limit_by_per_cookie',
  per_ip: 'limit_by_per_ip',
};
// per_*（除 per_ip）类型的 limit_keys 仅接受 * 或 regexp:...（README 常见错误）
const isPerWildcardType = (t: ClusterLimitBy) =>
  t === 'per_header' || t === 'per_param' || t === 'per_consumer' || t === 'per_cookie';
// consumer / per_consumer 无需来源名称（README：无需添加实际值，配置为空字符串）
const isConsumerType = (t: ClusterLimitBy) => t === 'consumer' || t === 'per_consumer';

interface ClusterKeyRow {
  key: string;
  unit: ClusterUnit;
  count: number | null;
}
interface ClusterRuleRow {
  limitBy: ClusterLimitBy;
  source: string;
  keys: ClusterKeyRow[];
}

// 从配置对象中取第一个存在的 query_per_*（README 要求四选一）；multiple 表示同时配了多个单位
const pickThreshold = (obj: any): { unit: ClusterUnit; count: number | null; multiple: boolean } => {
  const present = CLUSTER_UNITS.filter((u) => obj && obj[`query_per_${u}`] != null);
  const unit: ClusterUnit = present[0] || 'second';
  const v = obj ? obj[`query_per_${unit}`] : null;
  return { unit, count: typeof v === 'number' ? v : null, multiple: present.length > 1 };
};

const RateLimit: React.FC = () => {
  const { t } = useTranslation();
  // ---- key-rate-limit（本地限流，全局/域名/路由多作用域） ----
  const [form] = Form.useForm();
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [scope, setScope] = useState<AlbInstanceScope>('global');
  const [target, setTarget] = useState<string | null>(null);
  const [domainOptions, setDomainOptions] = useState<{ value: string; label: string }[]>([]);
  const [routeOptions, setRouteOptions] = useState<{ value: string; label: string }[]>([]);
  const loadSeq = useRef(0);

  // ---- cluster-key-rate-limit（集群级限流，仅全局） ----
  const [clusterForm] = Form.useForm();
  const [clusterLoading, setClusterLoading] = useState(false);
  const [clusterSaving, setClusterSaving] = useState(false);

  const needTarget = scope !== 'global' && !target;

  const resetKeyForm = useCallback(() => {
    form.setFieldsValue({ enabled: false, keyType: 'header', keyName: '', limit_keys: [{ key: '', qps: 10 }] });
  }, [form]);

  const load = useCallback(async () => {
    const seq = ++loadSeq.current;
    if (scope !== 'global' && !target) {
      // 尚未选择目标：不拉取配置并重置表单，避免展示/保存错误作用域的配置
      resetKeyForm();
      setLoading(false);
      return;
    }
    setLoading(true);
    try {
      const inst = await getScopedInstance('key-rate-limit', scope, scope === 'global' ? null : target);
      if (seq !== loadSeq.current) return; // 作用域已切换，丢弃过期响应
      const cfg: Record<string, any> = (inst && inst.configurations) || {};
      const isParam = typeof cfg.limit_by_param === 'string' && cfg.limit_by_param !== '';
      const keyType = isParam ? 'param' : 'header';
      const keyName = isParam ? cfg.limit_by_param : cfg.limit_by_header || '';
      const rawKeys: any[] = Array.isArray(cfg.limit_keys) ? cfg.limit_keys : [];
      const rows: LimitKeyRow[] = rawKeys.map((it) => ({
        key: it && it.key != null ? String(it.key) : '',
        qps: it && typeof it.query_per_second === 'number' ? it.query_per_second : null,
      }));
      const hasNonQps = rawKeys.some(
        (it) =>
          it &&
          it.query_per_second == null &&
          (it.query_per_minute != null || it.query_per_hour != null || it.query_per_day != null),
      );
      form.setFieldsValue({
        enabled: !!(inst && inst.enabled),
        keyType,
        keyName,
        limit_keys: rows.length ? rows : [{ key: '', qps: 10 }],
      });
      if (hasNonQps) {
        message.warning('检测到分钟/小时/天级限流规则：简化表单仅管理 QPS（每秒），保存时将以 QPS 为准');
      }
    } catch (e) {
      // 错误已由 request 拦截器统一弹窗提示
    }
    if (seq === loadSeq.current) setLoading(false);
  }, [form, scope, target, resetKeyForm]);

  useEffect(() => {
    load();
  }, [load]);

  // 域名/路由目标选项（复用 getGatewayDomains / getGatewayRoutes）
  useEffect(() => {
    getGatewayDomains()
      .then((ds) => setDomainOptions((ds || []).map((d) => ({ value: d.name, label: d.name }))))
      .catch(() => { /* 域名列表加载失败不阻塞页面 */ });
    getGatewayRoutes()
      .then((rs) => {
        const list = Array.isArray(rs) ? rs : ((rs && rs.data) || []);
        setRouteOptions(list.map((r: any) => ({ value: r.name, label: r.name })));
      })
      .catch(() => { /* 路由列表加载失败不阻塞页面 */ });
  }, []);

  const save = async () => {
    if (needTarget) {
      message.warning('请先选择作用域目标（域名/路由）');
      return;
    }
    const values = await form.validateFields();
    const keyName = (values.keyName || '').trim();
    if (!keyName) {
      message.error('请输入键来源名称（请求头或参数名）');
      return;
    }
    const rows: LimitKeyRow[] = values.limit_keys || [];
    const limit_keys = rows
      .map((it) => ({ key: (it.key || '').trim(), query_per_second: Number(it.qps) }))
      .filter((it) => it.key.length > 0);
    if (!limit_keys.length) {
      message.error('请至少配置一条限流键值');
      return;
    }
    for (const it of limit_keys) {
      if (!Number.isFinite(it.query_per_second) || it.query_per_second <= 0) {
        message.error(`键值 ${it.key} 的 QPS 必须为正数`);
        return;
      }
    }
    const configurations: Record<string, any> = { limit_keys };
    if (values.keyType === 'param') {
      configurations.limit_by_param = keyName;
    } else {
      configurations.limit_by_header = keyName;
    }
    setSaving(true);
    try {
      await putScopedInstance('key-rate-limit', scope, scope === 'global' ? null : target, {
        enabled: !!values.enabled,
        configurations,
      });
      message.success('限流配置已保存');
      await load();
    } catch (e) {
      // 错误已由 request 拦截器统一弹窗提示
    }
    setSaving(false);
  };

  // ---- cluster-key-rate-limit 加载回填 ----
  const loadCluster = useCallback(async () => {
    setClusterLoading(true);
    try {
      const inst = await getScopedInstance('cluster-key-rate-limit', 'global');
      const cfg: Record<string, any> = (inst && inst.configurations) || {};
      const redis = cfg.redis || {};
      const gt = pickThreshold(cfg.global_threshold);
      let hasMultiUnit = gt.multiple;
      const rawItems: any[] = Array.isArray(cfg.rule_items) ? cfg.rule_items : [];
      const rules: ClusterRuleRow[] = rawItems.map((raw) => {
        const item = raw || {};
        const limitBy =
          (Object.keys(LIMIT_BY_FIELD) as ClusterLimitBy[]).find((t) => typeof item[LIMIT_BY_FIELD[t]] === 'string') ||
          'header';
        const source = isConsumerType(limitBy) ? '' : String(item[LIMIT_BY_FIELD[limitBy]] ?? '');
        const rawKeys: any[] = Array.isArray(item.limit_keys) ? item.limit_keys : [];
        const keys: ClusterKeyRow[] = rawKeys.map((k) => {
          const t = pickThreshold(k);
          if (t.multiple) hasMultiUnit = true;
          return { key: k && k.key != null ? String(k.key) : '', unit: t.unit, count: t.count };
        });
        return { limitBy, source, keys: keys.length ? keys : [{ key: '', unit: 'second' as ClusterUnit, count: 10 }] };
      });
      clusterForm.setFieldsValue({
        enabled: !!(inst && inst.enabled),
        rule_name: typeof cfg.rule_name === 'string' ? cfg.rule_name : '',
        redis: {
          service_name: typeof redis.service_name === 'string' ? redis.service_name : '',
          service_port: typeof redis.service_port === 'number' ? redis.service_port : null,
          username: typeof redis.username === 'string' ? redis.username : '',
          password: typeof redis.password === 'string' ? redis.password : '',
          timeout: typeof redis.timeout === 'number' ? redis.timeout : null,
          database: typeof redis.database === 'number' ? redis.database : null,
        },
        globalUnit: gt.unit,
        globalCount: gt.count,
        rule_items: rules,
        show_limit_quota_header: !!cfg.show_limit_quota_header,
        failure_mode: cfg.failure_mode === 'fail_closed' ? 'fail_closed' : 'fail_open',
        rejected_code: typeof cfg.rejected_code === 'number' ? cfg.rejected_code : 429,
        rejected_msg: typeof cfg.rejected_msg === 'string' ? cfg.rejected_msg : 'Too many requests',
      });
      if (hasMultiUnit) {
        message.warning('检测到同一键值配置了多个时间单位阈值：表单每键仅管理一个时间单位，保存时将以表单值为准');
      }
    } catch (e) {
      // 错误已由 request 拦截器统一弹窗提示
    }
    setClusterLoading(false);
  }, [clusterForm]);

  useEffect(() => {
    loadCluster();
  }, [loadCluster]);

  // ---- cluster-key-rate-limit 保存下发 ----
  const saveCluster = async () => {
    const values = await clusterForm.validateFields();
    const ruleName = (values.rule_name || '').trim();
    if (!ruleName) {
      message.error('请输入限流规则名称（rule_name）');
      return;
    }
    const redisSrc = values.redis || {};
    const serviceName = (redisSrc.service_name || '').trim();
    if (!serviceName) {
      message.error('请输入 Redis 服务名称（redis.service_name）');
      return;
    }
    const redis: Record<string, any> = { service_name: serviceName };
    if (redisSrc.service_port != null) redis.service_port = Number(redisSrc.service_port);
    if ((redisSrc.username || '').trim()) redis.username = redisSrc.username.trim();
    if (redisSrc.password) redis.password = redisSrc.password;
    if (redisSrc.timeout != null) redis.timeout = Number(redisSrc.timeout);
    if (redisSrc.database != null) redis.database = Number(redisSrc.database);

    const globalCount = Number(values.globalCount);
    const hasGlobal = Number.isFinite(globalCount) && globalCount > 0;
    const ruleRows: ClusterRuleRow[] = values.rule_items || [];
    if (!hasGlobal && !ruleRows.length) {
      message.error('全局阈值（global_threshold）与规则项（rule_items）至少配置一项');
      return;
    }
    if (ruleRows.length > 10) {
      message.error('rule_items 最多支持 10 条规则');
      return;
    }
    const rule_items: Record<string, any>[] = [];
    for (let i = 0; i < ruleRows.length; i++) {
      const row = ruleRows[i] || ({} as ClusterRuleRow);
      const limitBy: ClusterLimitBy = row.limitBy || 'header';
      let source = (row.source || '').trim();
      if (isConsumerType(limitBy)) {
        source = ''; // README：consumer / per_consumer 无需添加实际值
      }
      if (limitBy === 'per_ip') {
        if (source !== 'from-remote-addr' && !/^from-header-.+/.test(source)) {
          message.error(`规则 #${i + 1}：per_ip 来源必须为 from-remote-addr 或 from-header-<header名>`);
          return;
        }
      } else if (!isConsumerType(limitBy) && !source) {
        message.error(`规则 #${i + 1}：请输入 ${LIMIT_BY_FIELD[limitBy]} 的来源名称`);
        return;
      }
      const keys = (row.keys || [])
        .map((k) => ({ key: (k.key || '').trim(), unit: k.unit || ('second' as ClusterUnit), count: Number(k.count) }))
        .filter((k) => k.key.length > 0);
      if (!keys.length) {
        message.error(`规则 #${i + 1}：请至少配置一条限流键值（limit_keys）`);
        return;
      }
      for (const k of keys) {
        if (!Number.isFinite(k.count) || k.count <= 0) {
          message.error(`规则 #${i + 1} 键值 ${k.key} 的阈值必须为正数`);
          return;
        }
        if (isPerWildcardType(limitBy) && k.key !== '*' && !k.key.startsWith('regexp:')) {
          message.error(`规则 #${i + 1}：${LIMIT_BY_FIELD[limitBy]} 的键值仅接受 * 或 regexp:...（精确匹配请改用非 per_ 类型）`);
          return;
        }
      }
      rule_items.push({
        [LIMIT_BY_FIELD[limitBy]]: source,
        limit_keys: keys.map((k) => ({ key: k.key, [`query_per_${k.unit}`]: k.count })),
      });
    }
    const configurations: Record<string, any> = {
      rule_name: ruleName,
      redis,
      show_limit_quota_header: !!values.show_limit_quota_header,
      failure_mode: values.failure_mode === 'fail_closed' ? 'fail_closed' : 'fail_open',
      rejected_code: Number(values.rejected_code) > 0 ? Number(values.rejected_code) : 429,
      rejected_msg: values.rejected_msg || 'Too many requests',
    };
    if (hasGlobal) {
      configurations.global_threshold = { [`query_per_${values.globalUnit || 'second'}`]: globalCount };
    }
    if (rule_items.length) {
      configurations.rule_items = rule_items;
    }
    setClusterSaving(true);
    try {
      await putScopedInstance('cluster-key-rate-limit', 'global', null, {
        enabled: !!values.enabled,
        configurations,
      });
      message.success('集群限流配置已保存');
      await loadCluster();
    } catch (e) {
      // 错误已由 request 拦截器统一弹窗提示
    }
    setClusterSaving(false);
  };

  // ---- Tab 1：key-rate-limit（本地限流，多作用域） ----
  const keyTab = (
    <SectionCard title="Key 限流（key-rate-limit）" loading={loading}>
      <Alert
        type="info"
        showIcon
        style={{ marginBottom: 16 }}
        message="基于 key-rate-limit 插件，按请求头或 URL 参数的键值做精确匹配限流，支持全局/域名/路由作用域。简化表单管理 QPS（query_per_second）；键值为精确匹配，不支持通配符。"
      />
      <Space wrap style={{ marginBottom: 16 }}>
        <span>作用域</span>
        <Select
          value={scope}
          style={{ width: 160 }}
          onChange={(v) => {
            setScope(v as AlbInstanceScope);
            setTarget(null);
          }}
          options={[
            { value: 'global', label: '全局' },
            { value: 'domain', label: '域名' },
            { value: 'route', label: '路由' },
          ]}
        />
        {scope !== 'global' && (
          <>
            <span>{scope === 'domain' ? '目标域名' : '目标路由'}</span>
            <Select
              value={target || undefined}
              placeholder={scope === 'domain' ? '请选择域名' : '请选择路由'}
              style={{ width: 280 }}
              showSearch
              optionFilterProp="label"
              onChange={(v) => setTarget(v)}
              options={scope === 'domain' ? domainOptions : routeOptions}
            />
          </>
        )}
      </Space>
      {needTarget && (
        <Alert
          type="info"
          showIcon
          style={{ marginBottom: 16 }}
          message="请先选择目标域名/路由，选择后自动加载对应作用域的配置；未选择目标时禁止保存。"
        />
      )}
      <Form
        form={form}
        layout="vertical"
        initialValues={{ enabled: false, keyType: 'header', keyName: '', limit_keys: [{ key: '', qps: 10 }] }}
      >
        <Form.Item label="启用限流" name="enabled" valuePropName="checked">
          <Switch />
        </Form.Item>
        <Form.Item label="限流键类型" name="keyType" tooltip="key-rate-limit 支持按请求头（header）或 URL 参数（param）取键值">
          <Select
            style={{ width: 240 }}
            options={[
              { value: 'header', label: '请求头（header）' },
              { value: 'param', label: 'URL 参数（param）' },
            ]}
          />
        </Form.Item>
        <Form.Item
          label="键来源名称（请求头/参数名）"
          name="keyName"
          rules={[{ required: true, message: '请输入请求头或参数名' }]}
          tooltip="如 x-ca-key（请求头）或 apikey（URL 参数）"
        >
          <Input placeholder="x-ca-key" style={{ width: 280 }} />
        </Form.Item>

        <Text strong>限流键值（limit_keys）</Text>
        <div style={{ margin: '8px 0 12px' }}>
          <Text type="secondary">每条为「键值 + QPS 阈值（每秒允许请求数）」，命中该键值时按对应 QPS 限流。</Text>
        </div>
        <Form.List name="limit_keys">
          {(fields, { add, remove }) => (
            <>
              {fields.map(({ key, name, ...restField }) => (
                <Space key={key} align="baseline" style={{ display: 'flex', marginBottom: 8 }} wrap>
                  <Form.Item
                    {...restField}
                    name={[name, 'key']}
                    rules={[{ required: true, message: '请输入键值' }]}
                    style={{ marginBottom: 0 }}
                  >
                    <Input placeholder="键值，如 102234" style={{ width: 240 }} />
                  </Form.Item>
                  <Form.Item
                    {...restField}
                    name={[name, 'qps']}
                    rules={[{ required: true, message: '请输入 QPS' }]}
                    style={{ marginBottom: 0 }}
                  >
                    <InputNumber min={1} precision={0} placeholder="QPS" style={{ width: 140 }} />
                  </Form.Item>
                  {/* 表单行删除统一图标化（§1.3.4） */}
                  <IconAction icon={<DeleteOutlined />} tip="删除键值" danger disabled={fields.length <= 1} onClick={() => remove(name)} />
                </Space>
              ))}
              <Form.Item>
                <Button onClick={() => add({ key: '', qps: 10 })}>添加键值</Button>
              </Form.Item>
            </>
          )}
        </Form.List>

      </Form>
      <Alert
        type="warning"
        showIcon
        message="schema 说明：key-rate-limit 仅支持 limit_by_header / limit_by_param 二选一，键值精确匹配；consumer、rule_items、规则名属于 cluster-key-rate-limit 插件（见「集群级限流」Tab），本页不下发这些字段。域名/路由作用域分别读写 /v1/domains/{域名}/plugin-instances 与 /v1/routes/{路由}/plugin-instances。"
      />
      {/* 保存栏统一 .hg-save-bar：底部右对齐 + 顶部虚线（§1.4 配置页豁免） */}
      <div className="hg-save-bar">
        <Button onClick={load}>重新加载</Button>
        <Button type="primary" loading={saving} disabled={needTarget} onClick={save}>
          保存
        </Button>
      </div>
    </SectionCard>
  );

  // ---- Tab 2：cluster-key-rate-limit（集群级限流，仅全局） ----
  const clusterTab = (
    <SectionCard title="集群级限流（cluster-key-rate-limit）" loading={clusterLoading}>
      <Alert
        type="info"
        showIcon
        style={{ marginBottom: 16 }}
        message="基于 cluster-key-rate-limit 插件，通过 Redis 实现跨网关实例一致的集群级限流，作用域仅为全局。rule_name 与 redis 必填；global_threshold 与 rule_items 至少配置一项，可混合配置，所有命中规则叠加生效（OR），任一触发即拒绝。与 key-rate-limit 独立配置，互不覆盖。"
      />
      <Form
        form={clusterForm}
        layout="vertical"
        initialValues={{
          enabled: false,
          rule_name: '',
          redis: { service_name: '', service_port: null, username: '', password: '', timeout: null, database: null },
          globalUnit: 'second',
          globalCount: null,
          rule_items: [],
          show_limit_quota_header: false,
          failure_mode: 'fail_open',
          rejected_code: 429,
          rejected_msg: 'Too many requests',
        }}
      >
        <Form.Item label="启用集群限流" name="enabled" valuePropName="checked">
          <Switch />
        </Form.Item>
        <Form.Item
          label="限流规则名称（rule_name）"
          name="rule_name"
          rules={[{ required: true, message: '请输入限流规则名称' }]}
          tooltip="用于拼装 Redis key：规则名称 + 限流类型 + 限流 key 名称 + key 实际值"
        >
          <Input placeholder="如 routeA-global-limit-rule" style={{ width: 320 }} />
        </Form.Item>

        {/* 卡内 Divider 一律 dashed（§1.3.5） */}
        <Divider dashed style={{ margin: '8px 0 12px' }} />
        <div style={{ marginBottom: 12 }}>
          <Text strong>Redis 连接（redis，必填）</Text>
        </div>
        <Form.Item
          label="Redis 服务名称（service_name）"
          name={['redis', 'service_name']}
          rules={[{ required: true, message: '请输入 Redis 服务名称' }]}
          tooltip="带服务类型的完整 FQDN，如 redis.static、my-redis.dns、redis.my-ns.svc.cluster.local"
        >
          <Input placeholder="redis.static" style={{ width: 320 }} />
        </Form.Item>
        <Space wrap>
          <Form.Item label="服务端口（service_port）" name={['redis', 'service_port']} tooltip="固定地址服务默认 80，其他默认 6379">
            <InputNumber min={1} max={65535} precision={0} placeholder="默认 6379" style={{ width: 160 }} />
          </Form.Item>
          <Form.Item label="用户名（username）" name={['redis', 'username']}>
            <Input placeholder="选填" style={{ width: 160 }} />
          </Form.Item>
          <Form.Item label="密码（password）" name={['redis', 'password']}>
            <Input.Password placeholder="选填" style={{ width: 180 }} />
          </Form.Item>
          <Form.Item label="超时毫秒（timeout）" name={['redis', 'timeout']}>
            <InputNumber min={1} precision={0} placeholder="默认 1000" style={{ width: 160 }} />
          </Form.Item>
          <Form.Item label="数据库 ID（database）" name={['redis', 'database']}>
            <InputNumber min={0} precision={0} placeholder="默认 0" style={{ width: 140 }} />
          </Form.Item>
        </Space>

        <Divider dashed style={{ margin: '8px 0 12px' }} />
        <div style={{ marginBottom: 12 }}>
          <Text strong>全局阈值（global_threshold，选填）</Text>
        </div>
        <Space wrap>
          <Form.Item label="时间单位" name="globalUnit">
            <Select style={{ width: 240 }} options={CLUSTER_UNIT_OPTIONS} />
          </Form.Item>
          <Form.Item label="阈值（留空或 0 表示不启用）" name="globalCount">
            <InputNumber min={0} precision={0} placeholder="如 1000" style={{ width: 160 }} />
          </Form.Item>
        </Space>

        <Divider dashed style={{ margin: '8px 0 12px' }} />
        <div style={{ marginBottom: 12 }}>
          <Text strong>规则项（rule_items，选填，最多 10 条）</Text>
        </div>
        <Form.List name="rule_items">
          {(fields, { add, remove }) => (
            <>
              {fields.map(({ key, name, ...restField }) => (
                // 内层规则卡改 SubSection 透明节区，禁止卡中卡（§1.3.5 / §3.18）
                <SubSection
                  key={key}
                  style={{ marginBottom: GAP }}
                  title={`规则 #${name + 1}`}
                  extra={
                    <IconAction icon={<DeleteOutlined />} tip="删除规则" danger onClick={() => remove(name)} />
                  }
                >
                  <Space wrap align="start">
                    <Form.Item
                      {...restField}
                      label="限流键类型（limit_by_*）"
                      name={[name, 'limitBy']}
                      rules={[{ required: true, message: '请选择限流键类型' }]}
                    >
                      <Select style={{ width: 320 }} options={LIMIT_BY_OPTIONS} />
                    </Form.Item>
                    <Form.Item
                      noStyle
                      shouldUpdate={(prev, cur) =>
                        prev.rule_items?.[name]?.limitBy !== cur.rule_items?.[name]?.limitBy
                      }
                    >
                      {({ getFieldValue }) => {
                        const t: ClusterLimitBy = getFieldValue(['rule_items', name, 'limitBy']) || 'header';
                        if (isConsumerType(t)) {
                          return (
                            <Form.Item label="来源名称" tooltip="consumer / per_consumer 按 consumer 名称限流，无需来源名称（配置为空字符串）">
                              <Input disabled placeholder="无需填写（空字符串）" style={{ width: 240 }} />
                            </Form.Item>
                          );
                        }
                        if (t === 'per_ip') {
                          return (
                            <Form.Item
                              {...restField}
                              label="IP 来源（limit_by_per_ip）"
                              name={[name, 'source']}
                              rules={[{ required: true, message: '请输入 IP 来源' }]}
                              tooltip="from-remote-addr 或 from-header-<header名>；IP/CIDR 写在下方键值中"
                            >
                              <Input placeholder="from-remote-addr 或 from-header-x-forwarded-for" style={{ width: 340 }} />
                            </Form.Item>
                          );
                        }
                        return (
                          <Form.Item
                            {...restField}
                            label="来源名称"
                            name={[name, 'source']}
                            rules={[{ required: true, message: '请输入来源名称' }]}
                            tooltip={
                              isPerWildcardType(t)
                                ? '键值仅接受 * 或 regexp:...；精确匹配请改用非 per_ 类型'
                                : '请求头 / URL 参数 / Cookie 的 key 名称，键值为精确匹配'
                            }
                          >
                            <Input
                              placeholder={t === 'cookie' || t === 'per_cookie' ? 'Cookie key 名，如 key1' : '如 x-ca-key 或 apikey'}
                              style={{ width: 240 }}
                            />
                          </Form.Item>
                        );
                      }}
                    </Form.Item>
                  </Space>
                  <Form.List name={[name, 'keys']}>
                    {(keyFields, keyOps) => (
                      <>
                        {keyFields.map(({ key: keyKey, name: keyName, ...keyRest }) => (
                          <Space key={keyKey} align="baseline" style={{ display: 'flex', marginBottom: 8 }} wrap>
                            <Form.Item
                              {...keyRest}
                              name={[keyName, 'key']}
                              rules={[{ required: true, message: '请输入键值' }]}
                              style={{ marginBottom: 0 }}
                            >
                              <Input placeholder="键值 / * / regexp:... / IP 或 CIDR" style={{ width: 260 }} />
                            </Form.Item>
                            <Form.Item {...keyRest} name={[keyName, 'unit']} style={{ marginBottom: 0 }}>
                              <Select style={{ width: 240 }} options={CLUSTER_UNIT_OPTIONS} />
                            </Form.Item>
                            <Form.Item
                              {...keyRest}
                              name={[keyName, 'count']}
                              rules={[{ required: true, message: '请输入阈值' }]}
                              style={{ marginBottom: 0 }}
                            >
                              <InputNumber min={1} precision={0} placeholder="阈值" style={{ width: 120 }} />
                            </Form.Item>
                            <IconAction icon={<DeleteOutlined />} tip="删除键值" danger disabled={keyFields.length <= 1} onClick={() => keyOps.remove(keyName)} />
                          </Space>
                        ))}
                        <Form.Item>
                          <Button onClick={() => keyOps.add({ key: '', unit: 'second', count: 10 })}>添加键值</Button>
                        </Form.Item>
                      </>
                    )}
                  </Form.List>
                </SubSection>
              ))}
              <Form.Item>
                <Button
                  onClick={() => add({ limitBy: 'header', source: '', keys: [{ key: '', unit: 'second', count: 10 }] })}
                  disabled={fields.length >= 10}
                >
                  添加规则（最多 10 条）
                </Button>
              </Form.Item>
            </>
          )}
        </Form.List>

        <Divider dashed style={{ margin: '8px 0 12px' }} />
        <div style={{ marginBottom: 12 }}>
          <Text strong>高级选项</Text>
        </div>
        <Space wrap>
          <Form.Item
            label="返回限流配额响应头（show_limit_quota_header）"
            name="show_limit_quota_header"
            valuePropName="checked"
            tooltip="响应头显示 X-RateLimit-Limit / X-RateLimit-Remaining"
          >
            <Switch />
          </Form.Item>
          <Form.Item label="失败策略（failure_mode）" name="failure_mode" tooltip="Redis 调用失败/超时时的策略：fail_open 放行，fail_closed 返回 503">
            <Select
              style={{ width: 220 }}
              options={[
                { value: 'fail_open', label: 'fail_open（放行）' },
                { value: 'fail_closed', label: 'fail_closed（拒绝 503）' },
              ]}
            />
          </Form.Item>
          <Form.Item label="拒绝状态码（rejected_code）" name="rejected_code">
            <InputNumber min={100} max={599} precision={0} style={{ width: 140 }} />
          </Form.Item>
          <Form.Item label="拒绝响应体（rejected_msg）" name="rejected_msg">
            <Input placeholder="Too many requests" style={{ width: 260 }} />
          </Form.Item>
        </Space>

      </Form>
      <Alert
        type="warning"
        showIcon
        message="schema 说明：rule_items 最多 10 条，所有命中规则叠加生效（OR），任一触发即拒绝；per_header/per_param/per_consumer/per_cookie 的键值仅接受 * 或 regexp:...；per_ip 来源为 from-header-<header名> 或 from-remote-addr，IP/CIDR 写在 limit_keys。本插件依赖 Redis，请确保 redis 服务可达。"
      />
      <div className="hg-save-bar">
        <Button onClick={loadCluster}>重新加载</Button>
        <Button type="primary" loading={clusterSaving} onClick={saveCluster}>
          保存
        </Button>
      </div>
    </SectionCard>
  );

  return (
    <PageContainer title={t('menu.rateLimit')}>
      <Tabs
        defaultActiveKey="key"
        items={[
          { key: 'key', label: 'Key 限流（本地）', children: keyTab },
          { key: 'cluster', label: '集群级限流（Redis）', children: clusterTab },
        ]}
      />
    </PageContainer>
  );
};

export default RateLimit;
