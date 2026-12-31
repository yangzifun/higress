import CodeEditor, { CodeEditorRef } from '@/components/CodeEditor';
import { Mode } from '@/interfaces/config';
import { AcmeCa, AcmeCaOption, AcmeState, getAcmeState, setupAcme } from '@/services/acme';
import { getHigressConfig, updateHigressConfig } from '@/services/system';
import store from '@/store';
import { stripTrailingSpaces } from '@/utils';
import { getConfigDraftStorageKey } from '@/utils/configDraft';
import { RedoOutlined } from '@ant-design/icons';
import { PageContainer } from '@ant-design/pro-components';
import { useRequest } from 'ahooks';
import { Alert, Button, Card, Col, Form, Input, InputNumber, message, Row, Segmented, Select, Space, Spin, Switch, Tabs, Tag } from 'antd';
import yaml from 'js-yaml';
import React, { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';

// ---- 证书签发（ACME）配置子页 ----
// DNS 验证固定 Worker 代签（DCV）；CA 机构 / DCV Worker 配置 / EAB 统一在此维护；保存时仅提交配置字段（不传 domains），
// 证书域名在「证书管理 → 创建证书 → 签发」向导中填写，后端保留已保存域名。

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
  const [ca, setCa] = useState<AcmeCa>('letsencrypt'); // CA 机构（默认值，也可在签发向导中选定）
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
      setCa(res.ca || 'letsencrypt');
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
  // CA 机构选项：优先后端 caOptions（label 用后端返回值）；未返回时回落内置生产/测试两项。
  const caOptions = (acmeState?.caOptions && acmeState.caOptions.length > 0)
    ? acmeState.caOptions.map((opt) => ({ value: opt.value, label: opt.label }))
    : ACME_CA_OPTIONS;
  // 所选 CA 是否需 EAB：优先 caOptions 中所选项的 requiresEab；选项缺失时回落状态级 caRequiresEab（仅与已保存 CA 一致时）。
  const selectedCaOption = (acmeState?.caOptions || []).find((opt) => opt.value === ca);
  const requiresEab = selectedCaOption
    ? !!selectedCaOption.requiresEab
    : !!(acmeState?.caRequiresEab && acmeState?.ca === ca);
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
        ca,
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
      <Card
        title="证书签发配置（ACME）"
        style={{ borderRadius: 8 }}
        styles={{ body: { padding: 16 } }}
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
            style={{ marginBottom: 12 }}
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
          此处配置 CA 机构与 DCV Worker（DNS 验证固定 Worker 代签）；证书域名请在「证书管理 → 创建证书 → 签发」向导中填写。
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

        <div style={ACME_ROW_STYLE}>
          <span style={{ fontSize: 13, color: '#1f2733' }}>CA 机构</span>
          <Select
            size="small"
            style={{ width: 240 }}
            value={ca}
            onChange={(value) => setCa(value)}
            disabled={disabled}
            options={caOptions}
          />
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

        <div style={{ marginTop: 16 }}>
          <Button type="primary" loading={saving} disabled={disabled} onClick={handleSave}>
            保存配置
          </Button>
        </div>
      </Card>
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
                <Card
                  title={t('system.higress-config.title')}
                  style={{ borderRadius: 8 }}
                  styles={{ body: { padding: 16 } }}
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
                        style={{ marginBottom: 16 }}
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
                            style={{ marginBottom: 12 }}
                            styles={{ body: { padding: 16 } }}
                          >
                            <Row gutter={16}>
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
                            <Row gutter={16}>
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
                            style={{ marginBottom: 12 }}
                            styles={{ body: { padding: 16 } }}
                          >
                            <Row gutter={16}>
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
                            style={{ marginBottom: 12 }}
                            styles={{ body: { padding: 16 } }}
                          >
                            <Row gutter={16}>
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
                            style={{ marginBottom: 12 }}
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
                            <Row gutter={16}>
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
                      <Form.Item style={{ marginBottom: 16 }}>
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
                </Card>
                <div
                  style={{
                    position: 'sticky',
                    bottom: 0,
                    zIndex: 10,
                    display: 'flex',
                    justifyContent: 'flex-end',
                    background: '#fff',
                    borderTop: '1px solid #f0f0f0',
                    borderRadius: 8,
                    padding: '12px 16px',
                    marginTop: 16,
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
              </Form>
            ),
          },
          {
            key: 'acme',
            label: '证书签发',
            children: <AcmeSettingsPanel />,
          },
        ]}
      />
    </PageContainer>
  );
};

export default SystemSettings;
