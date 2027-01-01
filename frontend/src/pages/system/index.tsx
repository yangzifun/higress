import CodeEditor, { CodeEditorRef } from '@/components/CodeEditor';
import SectionCard from '@/components/SectionCard';
import { DESC_COLOR, GAP } from '@/components/tokens';
import { Mode } from '@/interfaces/config';
import { AcmeCaOption, AcmeState, getAcmeState, setupAcme } from '@/services/acme';
import { MonitorOverview, MonitorSettings, MonitorSource, getMonitorOverview, getMonitorSettings, putMonitorSettings } from '@/services/monitor';
import { getHigressConfig, updateHigressConfig } from '@/services/system';
import store from '@/store';
import { stripTrailingSpaces } from '@/utils';
import { getConfigDraftStorageKey } from '@/utils/configDraft';
import { RedoOutlined } from '@ant-design/icons';
import { PageContainer } from '@ant-design/pro-components';
import { useRequest } from 'ahooks';
import { Alert, Button, Card, Col, Form, Input, InputNumber, message, Row, Segmented, Select, Space, Spin, Switch, Tabs, Tag } from 'antd';
import dayjs from 'dayjs';
import yaml from 'js-yaml';
import React, { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';

// ---- 证书签发（ACME）配置子页 ----
// DNS 验证固定 Worker 代签（DCV）；DCV Worker 配置 / EAB 在此维护；CA 机构由「证书管理 → 创建证书 → 签发」向导每次签发选定，
// 此处不再选择 CA（只读展示当前已保存 CA）；保存时仅提交配置字段（不传 domains/ca），后端保留已保存域名与 CA。

// CA 机构回落选项：后端 GET 未返回 caOptions 时使用（兼容旧后端）；有返回时以 state.caOptions 为准。
const ACME_CA_OPTIONS: AcmeCaOption[] = [
  { value: 'letsencrypt', label: "生产（Let's Encrypt）" },
  { value: 'letsencrypt_staging', label: '测试（Staging）' },
];

const ACME_LABEL_STYLE: React.CSSProperties = { fontSize: 13, color: '#1f2733', marginBottom: 6 };
const ACME_HINT_STYLE: React.CSSProperties = { fontSize: 12, color: '#8a94a6', marginTop: 6 };
const ACME_ROW_STYLE: React.CSSProperties = { marginTop: 12, display: 'flex', alignItems: 'center', gap: 8 };

const AcmeSettingsPanel: React.FC = () => {
  const [acmeState, setAcmeState] = useState<AcmeState | null>(null);
  const [acmeError, setAcmeError] = useState('');
  const [dcvWorkerUrl, setDcvWorkerUrl] = useState(''); // DCV Worker URL（回填 state.dcvWorkerUrl）
  const [dcvWorkerKey, setDcvWorkerKey] = useState(''); // DCV 共享密钥（后端不回显，保存成功后清空）
  const [eabKid, setEabKid] = useState(''); // EAB Key ID（requiresEab=true 的机构需要；后端不回显）
  const [eabHmac, setEabHmac] = useState(''); // EAB HMAC Key（同上）
  const [saving, setSaving] = useState(false);

  // 写操作返回与 GET 相同的结构，直接应用即为最新状态；表单回填已保存配置（密钥类字段不回显，保持留空）。
  const applyAcmeState = (res: AcmeState | null) => {
    setAcmeState(res || null);
    setAcmeError('');
    if (res) {
      setDcvWorkerUrl(res.dcvWorkerUrl || '');
    }
  };

  const { loading, refresh } = useRequest(getAcmeState, {
    onSuccess: (res: AcmeState) => applyAcmeState(res),
    onError: () => {
      // 错误已由 request 拦截器统一弹窗提示；这里禁用面板并以 Alert 展示原因
      setAcmeState(null);
      setAcmeError('ACME 状态接口请求失败（后端 ACME 服务不可达），配置操作已禁用。');
    },
  });

  // writable=false 或请求失败：Alert 展示原因并禁用面板操作。
  const alertMessage = acmeError
    || (acmeState && acmeState.writable === false
      ? (acmeState.message || 'ACME 服务未配置或不可达（writable=false）')
      : '');
  const disabled = loading || !!alertMessage || saving;
  // EAB 以已保存 CA 为准（CA 改由签发向导选定）：状态级 caRequiresEab 即对应已保存 CA。
  const requiresEab = !!acmeState?.caRequiresEab;
  // 已保存状态展示（Tag）：DNS 验证固定 Worker 代签（DCV）/ CA 机构 / 域名配置状态。
  const savedCaOption = (acmeState?.caOptions || []).find((opt) => opt.value === acmeState?.ca)
    || ACME_CA_OPTIONS.find((opt) => opt.value === acmeState?.ca);
  const savedCaLabel = acmeState?.ca ? (savedCaOption ? savedCaOption.label : acmeState.ca) : '-';

  const handleSave = async () => {
    const workerUrl = dcvWorkerUrl.trim();
    const workerKey = dcvWorkerKey.trim();
    const kid = eabKid.trim();
    const hmac = eabHmac.trim();
    if (!workerKey && acmeState?.dcvWorkerConfigured === false) {
      message.error('请输入 DCV 共享密钥（Worker 代签必填）');
      return;
    }
    if (requiresEab && !acmeState?.eabConfigured && (!kid || !hmac)) {
      message.error('该机构需 External Account Binding，请输入 EAB Key ID 与 EAB HMAC Key');
      return;
    }
    setSaving(true);
    try {
      // 仅提交签发配置字段，不传 domains：后端保留已保存域名；DNS 验证固定 worker（DCV）
      const res = await setupAcme({
        dnsProvider: 'worker',
        ...(workerUrl ? { dcvWorkerUrl: workerUrl } : {}), // 留空使用后端默认 https://dcv.yangzifun.org
        ...(workerKey ? { dcvWorkerKey: workerKey } : {}), // 已配置时留空保持不变（留空字段省略不提交）
        ...(requiresEab
          ? {
            ...(kid ? { eabKid: kid } : {}), // 已配置时留空保持不变（留空字段省略不提交）
            ...(hmac ? { eabHmac: hmac } : {}),
          }
          : {}),
      });
      applyAcmeState(res);
      setDcvWorkerKey(''); // DCV 共享密钥不回显：保存成功后清空输入
      setEabKid(''); // EAB 凭据不回显：保存成功后清空输入
      setEabHmac('');
      message.success('证书签发配置已保存');
    } catch (e) { /* 错误已由 request 拦截器统一弹窗提示 */ }
    setSaving(false);
  };

  return (
    <Spin spinning={loading}>
      <SectionCard
        title="证书签发配置（ACME）"
        extra={(
          <Button
            shape="circle"
            size="small"
            icon={<RedoOutlined />}
            onClick={refresh}
            disabled={loading}
            aria-label="刷新 ACME 状态"
            title="刷新 ACME 状态"
          />
        )}
      >
        {alertMessage && (
          <Alert
            type="warning"
            showIcon
            style={{ marginBottom: GAP }}
            message="ACME 服务不可用"
            description={alertMessage}
          />
        )}
        <Space wrap size={[8, 4]}>
          <Tag color="purple">DNS 验证：Worker 代签（DCV）</Tag>
          <Tag>CA 机构：{savedCaLabel}</Tag>
          {acmeState?.configured ? <Tag color="green">域名：已配置</Tag> : <Tag color="orange">域名：未配置</Tag>}
        </Space>
        <div style={ACME_HINT_STYLE}>
          此处配置 DCV Worker 与 EAB（DNS 验证固定 Worker 代签）；CA 机构与证书域名请在「证书管理 → 创建证书 → 签发」向导中选定。
        </div>

        <div style={ACME_ROW_STYLE}>
          <span style={{ fontSize: 13, color: '#1f2733' }}>DNS 验证方式</span>
          <Tag color="purple">Worker 代签（DCV）</Tag>
        </div>
        <div style={ACME_HINT_STYLE}>
          仅支持 Worker 代签（DCV）：只需一条 CNAME 记录（_acme-challenge 指向 Worker 托管子域），TXT 由 DCV Worker 自动应答
        </div>
        <div style={{ marginTop: 12 }}>
          <div style={ACME_LABEL_STYLE}>Worker URL</div>
          <Input
            value={dcvWorkerUrl}
            onChange={(e) => setDcvWorkerUrl(e.target.value)}
            disabled={disabled}
            placeholder="https://dcv.yangzifun.org"
            style={{ maxWidth: 420 }}
          />
          <div style={ACME_HINT_STYLE}>DCV Worker 服务地址；留空使用默认 https://dcv.yangzifun.org</div>
        </div>
        <div style={{ marginTop: 12 }}>
          <div style={ACME_LABEL_STYLE}>DCV 共享密钥</div>
          <Input.Password
            value={dcvWorkerKey}
            onChange={(e) => setDcvWorkerKey(e.target.value)}
            disabled={disabled}
            placeholder="与 DCV Worker 约定的共享密钥"
            autoComplete="new-password"
            style={{ maxWidth: 420 }}
          />
          {acmeState?.dcvWorkerConfigured && <div style={ACME_HINT_STYLE}>已配置，留空保持不变</div>}
        </div>

        {requiresEab && (
          <>
            <div style={{ marginTop: 12 }}>
              <div style={ACME_LABEL_STYLE}>EAB Key ID</div>
              <Input
                value={eabKid}
                onChange={(e) => setEabKid(e.target.value)}
                disabled={disabled}
                placeholder="在机构控制台获取的 Key ID"
                autoComplete="off"
                style={{ maxWidth: 420 }}
              />
            </div>
            <div style={{ marginTop: 12 }}>
              <div style={ACME_LABEL_STYLE}>EAB HMAC Key</div>
              <Input.Password
                value={eabHmac}
                onChange={(e) => setEabHmac(e.target.value)}
                disabled={disabled}
                placeholder="在机构控制台获取的 HMAC Key"
                autoComplete="new-password"
                style={{ maxWidth: 420 }}
              />
            </div>
            <div style={ACME_HINT_STYLE}>
              该机构需 External Account Binding，请在机构控制台获取
              {acmeState?.eabConfigured ? '；已配置，留空保持不变' : ''}
            </div>
          </>
        )}

        <div style={{ marginTop: GAP, paddingTop: GAP, borderTop: '1px solid #f0f0f0', display: 'flex', justifyContent: 'flex-end' }}>
          <Button type="primary" loading={saving} disabled={disabled} onClick={handleSave}>
            保存配置
          </Button>
        </div>
      </SectionCard>
    </Spin>
  );
};

// ---- 监控存储（原生监控 SQLite）配置子页 ----
// GET/PUT /v1/monitor/settings：source(native/prometheus) + 指标/日志保留天数；PUT 返回与 GET 相同结构。
// DB 状态（路径/大小/行数/最近采集）由 /v1/monitor/overview（或 settings 附加字段）只读展示。

const MONITOR_LABEL_STYLE: React.CSSProperties = { fontSize: 13, color: '#1f2733', marginBottom: 6 };
const MONITOR_HINT_STYLE: React.CSSProperties = { fontSize: 12, color: DESC_COLOR, marginTop: 6 };
const MONITOR_ROW_STYLE: React.CSSProperties = { marginTop: 12 };

// 字节数 → 可读单位（B/KB/MB/GB/TB）；非法值展示 '-'
const fmtBytes = (v: any): string => {
  const n = Number(v);
  if (!Number.isFinite(n) || n < 0) return '-';
  if (n < 1024) return `${n} B`;
  const units = ['KB', 'MB', 'GB', 'TB'];
  let val = n;
  let i = -1;
  do { val /= 1024; i += 1; } while (val >= 1024 && i < units.length - 1);
  return `${val >= 100 ? val.toFixed(0) : val.toFixed(1)} ${units[i]}`;
};

// epoch（>1e12 视为毫秒，否则秒）→ 本地时间；缺失展示 '-'
const fmtEpoch = (v: any): string => {
  const n = Number(v);
  if (!Number.isFinite(n) || n <= 0) return '-';
  const d = dayjs(n > 1e12 ? n : n * 1000);
  return d.isValid() ? d.format('YYYY-MM-DD HH:mm:ss') : '-';
};

const MonitorStoragePanel: React.FC = () => {
  const [settings, setSettings] = useState<MonitorSettings | null>(null);
  const [settingsError, setSettingsError] = useState('');
  const [overview, setOverview] = useState<MonitorOverview | null>(null);
  const [source, setSource] = useState<MonitorSource>('native');
  const [metricsRetentionDays, setMetricsRetentionDays] = useState<number | null>(30);
  const [logRetentionDays, setLogRetentionDays] = useState<number | null>(7);
  const [saving, setSaving] = useState(false);

  // 写操作返回与 GET 相同的结构，直接应用即为最新状态；表单回填已保存配置。
  const applySettings = (res: MonitorSettings | null) => {
    setSettings(res || null);
    setSettingsError('');
    if (res) {
      setSource(res.source === 'prometheus' ? 'prometheus' : 'native');
      setMetricsRetentionDays(res.metricsRetentionDays);
      setLogRetentionDays(res.logRetentionDays);
    }
  };

  // overview 仅作 DB 状态辅助展示：settings 成功后再请求，避免后端不可达时重复弹错误框。
  const { run: runOverview } = useRequest(getMonitorOverview, {
    manual: true,
    onSuccess: (res: MonitorOverview) => setOverview(res || null),
    onError: () => setOverview(null),
  });

  const { loading, refresh } = useRequest(getMonitorSettings, {
    onSuccess: (res: MonitorSettings) => {
      applySettings(res);
      runOverview();
    },
    onError: () => {
      // 错误已由 request 拦截器统一弹窗提示；这里禁用面板并以 Alert 展示原因
      setSettings(null);
      setOverview(null);
      setSettingsError('监控设置接口请求失败（后端监控服务不可达），配置操作已禁用。');
    },
  });

  const disabled = loading || !!settingsError || saving;

  // DB 状态字段：overview/settings 均可能携带（含嵌套 db 对象），按序取第一个非空值。
  const pickDbField = (keys: string[]): any => {
    for (const obj of [overview, settings] as any[]) {
      if (!obj || typeof obj !== 'object') continue;
      for (const k of keys) {
        if (obj[k] !== undefined && obj[k] !== null) return obj[k];
      }
      const db = obj.db || obj.database;
      if (db && typeof db === 'object') {
        for (const k of keys) {
          if (db[k] !== undefined && db[k] !== null) return db[k];
        }
      }
    }
    return undefined;
  };
  const dbAvailable = pickDbField(['dbAvailable', 'available']);
  const dbPath = pickDbField(['dbPath', 'path']);
  const dbSizeBytes = pickDbField(['dbSizeBytes', 'dbSize', 'sizeBytes']);
  const metricsRows = pickDbField(['metricsRows', 'metricRows']);
  const accessLogRows = pickDbField(['accessLogRows', 'logRows']);
  const connectionEventRows = pickDbField(['connectionEventRows', 'connectionRows']);
  const lastCollectTs = pickDbField(['lastCollectTs', 'lastScrapeTs']);
  const hasDbDetail = [dbPath, dbSizeBytes, metricsRows, accessLogRows, connectionEventRows, lastCollectTs].some((v) => v !== undefined);
  const dbOk = dbAvailable === true || dbAvailable === 1 || dbAvailable === 'true';
  const dbBad = dbAvailable === false || dbAvailable === 0 || dbAvailable === 'false';

  const handleSave = async () => {
    if (typeof metricsRetentionDays !== 'number' || !Number.isFinite(metricsRetentionDays) || metricsRetentionDays < 1) {
      message.error('请输入有效的指标保留天数（不小于 1 的整数）');
      return;
    }
    if (typeof logRetentionDays !== 'number' || !Number.isFinite(logRetentionDays) || logRetentionDays < 1) {
      message.error('请输入有效的日志保留天数（不小于 1 的整数）');
      return;
    }
    setSaving(true);
    try {
      const res = await putMonitorSettings({ source, metricsRetentionDays, logRetentionDays });
      applySettings(res);
      message.success('监控存储配置已保存');
      runOverview(); // 保存后刷新 DB 状态展示
    } catch (e) { /* 错误已由 request 拦截器统一弹窗提示 */ }
    setSaving(false);
  };

  return (
    <Spin spinning={loading}>
      <SectionCard
        title="监控存储"
        description="配置监控数据来源与保留策略：native 为控制台内置采集 + SQLite 存储（挂载卷持久化，零外部依赖）；prometheus 回退外部 TSDB。"
        extra={(
          <Button
            shape="circle"
            size="small"
            icon={<RedoOutlined />}
            onClick={refresh}
            disabled={loading}
            aria-label="刷新监控存储状态"
            title="刷新监控存储状态"
          />
        )}
      >
        {settingsError && (
          <Alert
            type="warning"
            showIcon
            style={{ marginBottom: GAP }}
            message="监控服务不可用"
            description={settingsError}
          />
        )}
        <Space wrap size={[8, 4]}>
          <Tag color={settings?.source === 'prometheus' ? 'blue' : 'green'}>
            数据来源：{settings?.source === 'prometheus' ? 'Prometheus（外部）' : 'native（SQLite）'}
          </Tag>
          {dbBad ? <Tag color="red">DB：异常</Tag> : dbOk ? <Tag color="green">DB：正常</Tag> : <Tag>DB：未知</Tag>}
          <Tag>指标保留：{settings ? `${settings.metricsRetentionDays} 天` : '-'}</Tag>
          <Tag>日志保留：{settings ? `${settings.logRetentionDays} 天` : '-'}</Tag>
        </Space>
        {hasDbDetail ? (
          <div style={MONITOR_HINT_STYLE}>
            DB 文件：{dbPath || '-'} ｜ 大小：{fmtBytes(dbSizeBytes)} ｜ 指标行数：{metricsRows ?? '-'} ｜ 访问日志行数：{accessLogRows ?? '-'} ｜ 连接事件行数：{connectionEventRows ?? '-'} ｜ 最近采集：{fmtEpoch(lastCollectTs)}
          </div>
        ) : (
          <div style={MONITOR_HINT_STYLE}>DB 状态明细：接口未返回（overview 未提供 DB 字段）</div>
        )}

        <div style={MONITOR_ROW_STYLE}>
          <div style={MONITOR_LABEL_STYLE}>数据来源（source）</div>
          <Select
            value={source}
            onChange={(v: MonitorSource) => setSource(v)}
            disabled={disabled}
            style={{ width: '100%', maxWidth: 420 }}
            options={[
              { value: 'native', label: 'native（控制台内置 SQLite）' },
              { value: 'prometheus', label: 'prometheus（外部 TSDB）' },
            ]}
          />
          <div style={MONITOR_HINT_STYLE}>native：内置采集 + SQLite，零外部依赖；prometheus：外置 TSDB 回退（多副本 HA 部署建议）</div>
        </div>
        <div style={MONITOR_ROW_STYLE}>
          <div style={MONITOR_LABEL_STYLE}>指标保留天数</div>
          <InputNumber
            value={metricsRetentionDays}
            onChange={(v) => setMetricsRetentionDays(typeof v === 'number' ? v : null)}
            disabled={disabled}
            min={1}
            max={3650}
            precision={0}
            addonAfter="天"
            style={{ width: '100%', maxWidth: 420 }}
          />
          <div style={MONITOR_HINT_STYLE}>分钟桶指标（metrics_minute）保留天数，过期数据定期清理；默认 30 天</div>
        </div>
        <div style={MONITOR_ROW_STYLE}>
          <div style={MONITOR_LABEL_STYLE}>日志保留天数</div>
          <InputNumber
            value={logRetentionDays}
            onChange={(v) => setLogRetentionDays(typeof v === 'number' ? v : null)}
            disabled={disabled}
            min={1}
            max={3650}
            precision={0}
            addonAfter="天"
            style={{ width: '100%', maxWidth: 420 }}
          />
          <div style={MONITOR_HINT_STYLE}>访问日志（access_log）与连接事件（connection_event）保留天数；默认 7 天</div>
        </div>

        <div style={{ marginTop: GAP, paddingTop: GAP, borderTop: '1px solid #f0f0f0', display: 'flex', justifyContent: 'flex-end' }}>
          <Button type="primary" loading={saving} disabled={disabled} onClick={handleSave}>
            保存配置
          </Button>
        </div>
      </SectionCard>
    </Spin>
  );
};

// ---- 网关配置（higress-config）结构化表单 ----
// GET/PUT /system/higress-config 均为完整 ConfigMap YAML（apiVersion/kind/metadata/data），其中 data.higress 是嵌套 YAML 字符串。
// 表单仅修改 higress 项中的常用字段；对象中其它未知键与 data 其它键（mesh/meshNetworks 等）原样保留。

// 文档默认值（https://higress.cn/docs/latest/user/configmap/），用于缺省字段回填。
const HIGRESS_FORM_DEFAULTS = {
  downstream: {
    connectionBufferLimits: 32768,
    idleTimeout: 180,
    maxRequestHeadersKb: 60,
    http2: {
      initialConnectionWindowSize: 1048576,
      initialStreamWindowSize: 65535,
      maxConcurrentStreams: 100,
    },
  },
  upstream: {
    connectionBufferLimits: 1048576,
    idleTimeout: 10,
  },
  addXRealIpHeader: false,
  disableXEnvoyHeaders: false,
  gzip: { enable: false },
  tracing: { enable: false, sampling: 100 },
};

// dump 时不折叠长行、不生成锚点/别名，保证嵌套 YAML 字符串可读且后端解析稳定。
const YAML_DUMP_OPTIONS = { lineWidth: -1, noRefs: true };

const isPlainObject = (v: any): v is Record<string, any> => !!v && typeof v === 'object' && !Array.isArray(v);

// 读取数值；缺失/非法时回落文档默认值（兼容数字字符串）。
const pickNumber = (v: any, fallback: number): number => {
  if (typeof v === 'number' && Number.isFinite(v)) {
    return v;
  }
  if (typeof v === 'string' && v.trim() !== '' && Number.isFinite(Number(v))) {
    return Number(v);
  }
  return fallback;
};

const pickBoolean = (v: any, fallback: boolean): boolean => (typeof v === 'boolean' ? v : fallback);

// 解析完整 ConfigMap YAML，再把 data.higress 嵌套 YAML 字符串解析为对象；失败时抛错由调用方统一处理。
const parseHigressConfigMap = (configYaml: string): { configMap: Record<string, any>; higress: Record<string, any> } => {
  const configMap = yaml.load(configYaml);
  if (!isPlainObject(configMap)) {
    throw new Error('配置内容不是有效的 ConfigMap YAML 对象');
  }
  const higressRaw = configMap.data?.higress;
  let higress: Record<string, any> = {};
  if (typeof higressRaw === 'string' && higressRaw.trim() !== '') {
    const parsed = yaml.load(higressRaw);
    if (!isPlainObject(parsed)) {
      throw new Error('data.higress 内容不是有效的 YAML 对象');
    }
    higress = parsed;
  } else if (higressRaw != null && typeof higressRaw !== 'string') {
    throw new Error('data.higress 应为嵌套 YAML 字符串');
  }
  return { configMap, higress };
};

// 由 higress 对象回填表单值：缺省字段用文档默认值补齐。
const buildHigressFormValues = (higress: Record<string, any>) => {
  const def = HIGRESS_FORM_DEFAULTS;
  const downstream: Record<string, any> = isPlainObject(higress.downstream) ? higress.downstream : {};
  const http2: Record<string, any> = isPlainObject(downstream.http2) ? downstream.http2 : {};
  const upstream: Record<string, any> = isPlainObject(higress.upstream) ? higress.upstream : {};
  const gzip: Record<string, any> = isPlainObject(higress.gzip) ? higress.gzip : {};
  const tracing: Record<string, any> = isPlainObject(higress.tracing) ? higress.tracing : {};
  return {
    downstream: {
      connectionBufferLimits: pickNumber(downstream.connectionBufferLimits, def.downstream.connectionBufferLimits),
      idleTimeout: pickNumber(downstream.idleTimeout, def.downstream.idleTimeout),
      maxRequestHeadersKb: pickNumber(downstream.maxRequestHeadersKb, def.downstream.maxRequestHeadersKb),
      http2: {
        initialConnectionWindowSize: pickNumber(http2.initialConnectionWindowSize, def.downstream.http2.initialConnectionWindowSize),
        initialStreamWindowSize: pickNumber(http2.initialStreamWindowSize, def.downstream.http2.initialStreamWindowSize),
        maxConcurrentStreams: pickNumber(http2.maxConcurrentStreams, def.downstream.http2.maxConcurrentStreams),
      },
    },
    upstream: {
      connectionBufferLimits: pickNumber(upstream.connectionBufferLimits, def.upstream.connectionBufferLimits),
      idleTimeout: pickNumber(upstream.idleTimeout, def.upstream.idleTimeout),
    },
    addXRealIpHeader: pickBoolean(higress.addXRealIpHeader, def.addXRealIpHeader),
    disableXEnvoyHeaders: pickBoolean(higress.disableXEnvoyHeaders, def.disableXEnvoyHeaders),
    gzip: { enable: pickBoolean(gzip.enable, def.gzip.enable) },
    tracing: {
      enable: pickBoolean(tracing.enable, def.tracing.enable),
      sampling: pickNumber(tracing.sampling, def.tracing.sampling),
    },
  };
};

// 表单值 merge 回 higress 对象：仅覆盖表单字段，保留其它未知键。
const mergeHigressFormValues = (higress: Record<string, any>, values: any): Record<string, any> => {
  const downstream: Record<string, any> = isPlainObject(higress.downstream) ? higress.downstream : {};
  const http2: Record<string, any> = isPlainObject(downstream.http2) ? downstream.http2 : {};
  const upstream: Record<string, any> = isPlainObject(higress.upstream) ? higress.upstream : {};
  const gzip: Record<string, any> = isPlainObject(higress.gzip) ? higress.gzip : {};
  const tracing: Record<string, any> = isPlainObject(higress.tracing) ? higress.tracing : {};
  return {
    ...higress,
    downstream: {
      ...downstream,
      connectionBufferLimits: values.downstream.connectionBufferLimits,
      idleTimeout: values.downstream.idleTimeout,
      maxRequestHeadersKb: values.downstream.maxRequestHeadersKb,
      http2: {
        ...http2,
        initialConnectionWindowSize: values.downstream.http2.initialConnectionWindowSize,
        initialStreamWindowSize: values.downstream.http2.initialStreamWindowSize,
        maxConcurrentStreams: values.downstream.http2.maxConcurrentStreams,
      },
    },
    upstream: {
      ...upstream,
      connectionBufferLimits: values.upstream.connectionBufferLimits,
      idleTimeout: values.upstream.idleTimeout,
    },
    addXRealIpHeader: values.addXRealIpHeader,
    disableXEnvoyHeaders: values.disableXEnvoyHeaders,
    gzip: { ...gzip, enable: values.gzip.enable },
    tracing: { ...tracing, enable: values.tracing.enable, sampling: values.tracing.sampling },
  };
};

// 表单值 → 完整 ConfigMap YAML：merge 回 higress 对象 → dump 为字符串写回 data.higress → dump 整个 ConfigMap。
const buildConfigYamlFromForm = (configYaml: string, values: any): string => {
  const { configMap, higress } = parseHigressConfigMap(configYaml);
  if (!isPlainObject(configMap.data)) {
    configMap.data = {};
  }
  configMap.data.higress = yaml.dump(mergeHigressFormValues(higress, values), YAML_DUMP_OPTIONS);
  return yaml.dump(configMap, YAML_DUMP_OPTIONS);
};

const SystemSettings: React.FC = () => {
  const { t } = useTranslation();

  const [userState] = store.useModel('user');
  const configDraftStorageKey = userState.currentUser.name
    ? getConfigDraftStorageKey(userState.currentUser.name)
    : null;
  const [loaded, setLoaded] = useState<boolean>(false);
  const [configYaml, setConfigYaml] = useState<string>(() => {
    if (configDraftStorageKey) {
      return sessionStorage.getItem(configDraftStorageKey) || '';
    }
    return '';
  });
  const [mode, setMode] = useState<string>(Mode.K8S);
  const [form] = Form.useForm();
  const codeEditorRef = useRef<CodeEditorRef>();

  // 编辑模式：form=结构化表单（默认），yaml=YAML 高级（原始编辑器）；两模式共享同一 configYaml 加载/保存通道。
  const [editMode, setEditMode] = useState<'form' | 'yaml'>('form');
  const [formParseError, setFormParseError] = useState('');
  const [submitting, setSubmitting] = useState(false);

  const [configModel] = store.useModel('config');
  useEffect(() => {
    const properties = configModel ? configModel.properties : {};
    setMode(properties.mode || Mode.K8S);
  }, [configModel]);

  useRequest(getHigressConfig, {
    onSuccess: (result, params) => {
      setLoaded(true);
      const draft = configDraftStorageKey ? sessionStorage.getItem(configDraftStorageKey) : null;
      if (draft !== null) {
        message.info(t('system.higress-config.draftRestored'));
      } else {
        setConfigYaml(result);
      }
    },
  });

  // 表单模式下由 configYaml 回填表单（缺省字段用文档默认值补齐）；加载/保存/从 YAML 切回后重新解析回填。
  useEffect(() => {
    if (editMode !== 'form') {
      return;
    }
    if (!configYaml) {
      form.resetFields();
      setFormParseError('');
      return;
    }
    try {
      const { higress } = parseHigressConfigMap(configYaml);
      form.setFieldsValue(buildHigressFormValues(higress));
      setFormParseError('');
    } catch (e: any) {
      setFormParseError(e?.message || '配置 YAML 解析失败');
    }
  }, [configYaml, editMode]);

  // 切到 YAML 高级前把表单值写回 configYaml，保证编辑器看到同一份内容；校验失败则停留在表单模式。
  const handleEditModeChange = async (next: string | number) => {
    const nextMode = next === 'yaml' ? 'yaml' : 'form';
    if (nextMode === editMode) {
      return;
    }
    if (nextMode === 'yaml' && configYaml && !formParseError) {
      let values: any;
      try {
        values = await form.validateFields();
      } catch (e) {
        return; // 校验失败：antd 已标注错误字段
      }
      try {
        setConfigYaml(buildConfigYamlFromForm(configYaml, values));
      } catch (e: any) {
        message.error(e?.message || '表单序列化失败，请检查配置内容');
        return;
      }
    }
    setEditMode(nextMode);
  };

  // YAML 高级模式提交：保留原有原始 YAML 提交逻辑。
  const handleSubmit = async () => {
    if (submitting) {
      return;
    }
    setSubmitting(true);
    try {
      const cleanedConfigYaml = stripTrailingSpaces(configYaml);
      if (configDraftStorageKey) {
        sessionStorage.setItem(configDraftStorageKey, configYaml);
      }
      const updatedConfigYaml = await updateHigressConfig(cleanedConfigYaml);
      if (configDraftStorageKey) {
        sessionStorage.removeItem(configDraftStorageKey);
      }
      setConfigYaml(updatedConfigYaml);
      codeEditorRef.current?.pushContent(updatedConfigYaml);
      message.success(t('plugins.saveSuccess'));
    } catch (errInfo) {
      console.log('Update higress-config failed.', errInfo);
    }
    setSubmitting(false);
  };

  // 表单模式提交：merge 表单值到 higress 对象（保留未知键）→ dump 写回 data.higress → 提交完整 ConfigMap YAML。
  const handleFormSubmit = async () => {
    if (submitting || formParseError) {
      return;
    }
    let values: any;
    try {
      values = await form.validateFields();
    } catch (e) {
      return; // 校验失败：antd 已标注错误字段
    }
    let mergedYaml: string;
    try {
      mergedYaml = buildConfigYamlFromForm(configYaml, values);
    } catch (e: any) {
      message.error(e?.message || '表单序列化失败，请切换到 YAML 高级检查配置内容');
      return;
    }
    setSubmitting(true);
    try {
      if (configDraftStorageKey) {
        sessionStorage.setItem(configDraftStorageKey, mergedYaml);
      }
      const updatedConfigYaml = await updateHigressConfig(stripTrailingSpaces(mergedYaml));
      if (configDraftStorageKey) {
        sessionStorage.removeItem(configDraftStorageKey);
      }
      // 服务端返回最新完整 ConfigMap YAML：更新共享通道，表单经 effect 自动回填（即刷新）。
      setConfigYaml(updatedConfigYaml);
      codeEditorRef.current?.pushContent(updatedConfigYaml);
      message.success(t('plugins.saveSuccess'));
    } catch (errInfo) {
      console.log('Update higress-config failed.', errInfo);
    }
    setSubmitting(false);
  };

  return (
    <PageContainer>
      <Tabs
        defaultActiveKey="config"
        items={[
          {
            key: 'config',
            label: '网关配置',
            children: (
              <Form form={form} layout="vertical">
                <SectionCard
                  title={t('system.higress-config.title')}
                  extra={(
                    <Segmented
                      value={editMode}
                      onChange={handleEditModeChange}
                      options={[
                        { label: '表单配置', value: 'form' },
                        { label: 'YAML 高级', value: 'yaml' },
                      ]}
                    />
                  )}
                >
                  {editMode === 'form' ? (
                    <>
                      <Alert
                        type="info"
                        showIcon
                        style={{ marginBottom: GAP }}
                        message="表单仅修改常用网关配置；higress-config 中的其它内容（mesh、meshNetworks 及未知字段）将原样保留，完整配置请切换「YAML 高级」。"
                      />
                      {formParseError ? (
                        <Alert
                          type="warning"
                          showIcon
                          message="当前配置无法解析为结构化表单"
                          description={(
                            <>
                              <div>{formParseError}</div>
                              <Button size="small" style={{ marginTop: 8 }} onClick={() => setEditMode('yaml')}>
                                前往 YAML 高级修正
                              </Button>
                            </>
                          )}
                        />
                      ) : (
                        <>
                          <Card
                            title="下游（客户端 → 网关）"
                            size="small"
                            style={{ marginBottom: GAP }}
                            styles={{ body: { padding: 16 } }}
                          >
                            <Row gutter={GAP}>
                              <Col xs={24} md={8}>
                                <Form.Item
                                  name={['downstream', 'connectionBufferLimits']}
                                  label="连接缓冲区大小"
                                  tooltip="下游连接缓冲区大小，单位字节；默认 32768"
                                  rules={[{ required: true, type: 'number', min: 1, message: '请输入正整数（字节）' }]}
                                >
                                  <InputNumber min={1} precision={0} style={{ width: '100%' }} addonAfter="字节" />
                                </Form.Item>
                              </Col>
                              <Col xs={24} md={8}>
                                <Form.Item
                                  name={['downstream', 'idleTimeout']}
                                  label="连接空闲超时"
                                  tooltip="连接空闲多久后断开，单位秒；0 表示关闭该配置；默认 180"
                                  rules={[{ required: true, type: 'number', min: 0, message: '请输入不小于 0 的数值（秒）' }]}
                                >
                                  <InputNumber min={0} precision={0} style={{ width: '100%' }} addonAfter="秒" />
                                </Form.Item>
                              </Col>
                              <Col xs={24} md={8}>
                                <Form.Item
                                  name={['downstream', 'maxRequestHeadersKb']}
                                  label="最大请求头大小"
                                  tooltip="最大请求头大小，单位 KB，最大 8192KB；默认 60"
                                  rules={[{ required: true, type: 'number', min: 1, max: 8192, message: '请输入 1-8192（KB）' }]}
                                >
                                  <InputNumber min={1} max={8192} precision={0} style={{ width: '100%' }} addonAfter="KB" />
                                </Form.Item>
                              </Col>
                            </Row>
                            <Row gutter={GAP}>
                              <Col xs={24} md={8}>
                                <Form.Item
                                  name={['downstream', 'http2', 'initialConnectionWindowSize']}
                                  label="HTTP/2 连接窗口大小"
                                  tooltip="HTTP/2 连接窗口大小，单位字节，范围 65535～2147483647；默认 1048576"
                                  rules={[{ required: true, type: 'number', min: 65535, max: 2147483647, message: '请输入 65535-2147483647（字节）' }]}
                                >
                                  <InputNumber min={65535} max={2147483647} precision={0} style={{ width: '100%' }} addonAfter="字节" />
                                </Form.Item>
                              </Col>
                              <Col xs={24} md={8}>
                                <Form.Item
                                  name={['downstream', 'http2', 'initialStreamWindowSize']}
                                  label="HTTP/2 流窗口大小"
                                  tooltip="HTTP/2 流窗口大小，单位字节，范围 65535～2147483647；默认 65535"
                                  rules={[{ required: true, type: 'number', min: 65535, max: 2147483647, message: '请输入 65535-2147483647（字节）' }]}
                                >
                                  <InputNumber min={65535} max={2147483647} precision={0} style={{ width: '100%' }} addonAfter="字节" />
                                </Form.Item>
                              </Col>
                              <Col xs={24} md={8}>
                                <Form.Item
                                  name={['downstream', 'http2', 'maxConcurrentStreams']}
                                  label="HTTP/2 最大并发流数"
                                  tooltip="HTTP/2 最大并发流数量，范围 1～2147483647；默认 100"
                                  rules={[{ required: true, type: 'number', min: 1, max: 2147483647, message: '请输入 1-2147483647' }]}
                                >
                                  <InputNumber min={1} max={2147483647} precision={0} style={{ width: '100%' }} />
                                </Form.Item>
                              </Col>
                            </Row>
                          </Card>
                          <Card
                            title="上游（网关 → 后端服务）"
                            size="small"
                            style={{ marginBottom: GAP }}
                            styles={{ body: { padding: 16 } }}
                          >
                            <Row gutter={GAP}>
                              <Col xs={24} md={8}>
                                <Form.Item
                                  name={['upstream', 'connectionBufferLimits']}
                                  label="连接缓冲区大小"
                                  tooltip="上游连接缓冲区大小，单位字节；默认 1048576"
                                  rules={[{ required: true, type: 'number', min: 1, message: '请输入正整数（字节）' }]}
                                >
                                  <InputNumber min={1} precision={0} style={{ width: '100%' }} addonAfter="字节" />
                                </Form.Item>
                              </Col>
                              <Col xs={24} md={8}>
                                <Form.Item
                                  name={['upstream', 'idleTimeout']}
                                  label="连接空闲超时"
                                  tooltip="单位秒；无未处理完的请求才判定空闲；0 表示使用 Envoy 默认值（1 小时）；默认 10"
                                  rules={[{ required: true, type: 'number', min: 0, message: '请输入不小于 0 的数值（秒）' }]}
                                >
                                  <InputNumber min={0} precision={0} style={{ width: '100%' }} addonAfter="秒" />
                                </Form.Item>
                              </Col>
                            </Row>
                          </Card>
                          <Card
                            title="请求头"
                            size="small"
                            style={{ marginBottom: GAP }}
                            styles={{ body: { padding: 16 } }}
                          >
                            <Row gutter={GAP}>
                              <Col xs={24} md={12}>
                                <Form.Item
                                  name="addXRealIpHeader"
                                  label="添加 x-real-ip 请求头"
                                  tooltip="开启后为请求头添加 x-real-ip 参数；默认关闭"
                                  valuePropName="checked"
                                >
                                  <Switch />
                                </Form.Item>
                              </Col>
                              <Col xs={24} md={12}>
                                <Form.Item
                                  name="disableXEnvoyHeaders"
                                  label="关闭 x-envoy 前缀请求头"
                                  tooltip="开启后关闭附加在转发请求中的 x-envoy 前缀请求头（如 x-envoy-original-path）；默认关闭"
                                  valuePropName="checked"
                                >
                                  <Switch />
                                </Form.Item>
                              </Col>
                            </Row>
                          </Card>
                          <Card
                            title="Gzip 压缩"
                            size="small"
                            style={{ marginBottom: GAP }}
                            styles={{ body: { padding: 16 } }}
                          >
                            <Form.Item
                              name={['gzip', 'enable']}
                              label="开启 Gzip 压缩"
                              tooltip="是否开启 gzip 功能；其它压缩参数保留已有配置；默认关闭"
                              valuePropName="checked"
                              style={{ marginBottom: 0 }}
                            >
                              <Switch />
                            </Form.Item>
                          </Card>
                          <Card
                            title="链路追踪（Tracing）"
                            size="small"
                            styles={{ body: { padding: 16 } }}
                          >
                            <Row gutter={GAP}>
                              <Col xs={24} md={12}>
                                <Form.Item
                                  name={['tracing', 'enable']}
                                  label="开启链路追踪"
                                  tooltip="是否开启 tracing 功能；skywalking/zipkin/opentelemetry 等后端配置保留已有内容；默认关闭"
                                  valuePropName="checked"
                                >
                                  <Switch />
                                </Form.Item>
                              </Col>
                              <Col xs={24} md={12}>
                                <Form.Item
                                  name={['tracing', 'sampling']}
                                  label="采样率"
                                  tooltip="采样率，0.0～100.0 之间；默认 100"
                                  rules={[{ required: true, type: 'number', min: 0, max: 100, message: '请输入 0-100 的数值' }]}
                                >
                                  <InputNumber min={0} max={100} style={{ width: '100%' }} addonAfter="%" />
                                </Form.Item>
                              </Col>
                            </Row>
                          </Card>
                        </>
                      )}
                    </>
                  ) : (
                    <>
                      <Form.Item style={{ marginBottom: GAP }}>
                        <CodeEditor
                          defaultValue={configYaml}
                          ref={codeEditorRef}
                          editorHeight="480px"
                          onChange={(val) => {
                            setConfigYaml(val);
                          }}
                        />
                      </Form.Item>
                      <Alert
                        type="warning"
                        showIcon
                        message={t(mode === Mode.K8S ? 'system.higress-config.note_k8s' : 'system.higress-config.note_standalone')}
                      />
                    </>
                  )}
                  <div
                    style={{
                      marginTop: GAP,
                      paddingTop: GAP,
                      borderTop: '1px solid #f0f0f0',
                      display: 'flex',
                      justifyContent: 'flex-end',
                    }}
                  >
                    <Button
                      type="primary"
                      loading={submitting}
                      disabled={!configYaml || (editMode === 'form' && !!formParseError)}
                      onClick={editMode === 'form' ? handleFormSubmit : handleSubmit}
                    >
                      {t('misc.submit')}
                    </Button>
                  </div>
                </SectionCard>
              </Form>
            ),
          },
          {
            key: 'acme',
            label: '证书签发',
            children: <AcmeSettingsPanel />,
          },
          {
            key: 'monitor',
            label: '监控存储',
            children: <MonitorStoragePanel />,
          },
        ]}
      />
    </PageContainer>
  );
};

export default SystemSettings;
