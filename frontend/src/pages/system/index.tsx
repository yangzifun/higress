import CodeEditor, { CodeEditorRef } from '@/components/CodeEditor';
import { Mode } from '@/interfaces/config';
import { AcmeCa, AcmeCaOption, AcmeDnsProvider, AcmeState, getAcmeState, setupAcme } from '@/services/acme';
import { getHigressConfig, updateHigressConfig } from '@/services/system';
import store from '@/store';
import { stripTrailingSpaces } from '@/utils';
import { getConfigDraftStorageKey } from '@/utils/configDraft';
import { RedoOutlined } from '@ant-design/icons';
import { PageContainer } from '@ant-design/pro-components';
import { useRequest } from 'ahooks';
import { Alert, Button, Card, Form, Input, message, Select, Space, Spin, Tabs, Tag } from 'antd';
import React, { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';

// ---- 证书签发（ACME）配置子页 ----
// CA 机构 / DNS 验证方式 / Cloudflare 密钥 / EAB 统一在此维护；保存时仅提交配置字段（不传 domains），
// 证书域名在「证书管理 → 创建证书 → 签发」向导中填写，后端保留已保存域名。

// CA 机构回落选项：后端 GET 未返回 caOptions 时使用（兼容旧后端）；有返回时以 state.caOptions 为准。
const ACME_CA_OPTIONS: AcmeCaOption[] = [
  { value: 'letsencrypt', label: "生产（Let's Encrypt）" },
  { value: 'letsencrypt_staging', label: '测试（Staging）' },
];

// DNS 验证方式选项：self 自建 DNS 服务 / cloudflare Cloudflare 代签发 / worker Worker 代签（DCV）。
const ACME_DNS_PROVIDER_OPTIONS = [
  { value: 'self', label: '自建 DNS 服务' },
  { value: 'cloudflare', label: 'Cloudflare 代签发' },
  { value: 'worker', label: 'Worker 代签（DCV）' },
];

const ACME_LABEL_STYLE: React.CSSProperties = { fontSize: 13, color: '#1f2733', marginBottom: 6 };
const ACME_HINT_STYLE: React.CSSProperties = { fontSize: 12, color: '#8a94a6', marginTop: 6 };
const ACME_ROW_STYLE: React.CSSProperties = { marginTop: 12, display: 'flex', alignItems: 'center', gap: 8 };

const AcmeSettingsPanel: React.FC = () => {
  const [acmeState, setAcmeState] = useState<AcmeState | null>(null);
  const [acmeError, setAcmeError] = useState('');
  const [dnsProvider, setDnsProvider] = useState<AcmeDnsProvider>('self'); // DNS 验证方式，默认自建 DNS 服务
  const [ca, setCa] = useState<AcmeCa>('letsencrypt'); // CA 机构
  const [cfZone, setCfZone] = useState(''); // CF 托管域名 zone（cloudflare 模式）
  const [cfApiToken, setCfApiToken] = useState(''); // CF API Token（后端不回显，保存成功后清空）
  const [dcvWorkerUrl, setDcvWorkerUrl] = useState(''); // DCV Worker URL（worker 模式，回填 state.dcvWorkerUrl）
  const [dcvWorkerKey, setDcvWorkerKey] = useState(''); // DCV 共享密钥（后端不回显，保存成功后清空）
  const [eabKid, setEabKid] = useState(''); // EAB Key ID（requiresEab=true 的机构需要；后端不回显）
  const [eabHmac, setEabHmac] = useState(''); // EAB HMAC Key（同上）
  const [saving, setSaving] = useState(false);

  // 写操作返回与 GET 相同的结构，直接应用即为最新状态；表单回填已保存配置（密钥类字段不回显，保持留空）。
  const applyAcmeState = (res: AcmeState | null) => {
    setAcmeState(res || null);
    setAcmeError('');
    if (res) {
      setDnsProvider(res.dnsProvider || 'self');
      setCa(res.ca || 'letsencrypt');
      setCfZone(res.cfZone || res.cfProxyDomain || '');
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
  const cloudflare = dnsProvider === 'cloudflare';
  const worker = dnsProvider === 'worker';

  // 已保存状态展示（Tag）：DNS 验证方式 / CA 机构 / 域名配置状态 / 当前挑战子域。
  const savedCloudflare = acmeState?.dnsProvider === 'cloudflare';
  const savedWorker = acmeState?.dnsProvider === 'worker';
  const savedCaOption = (acmeState?.caOptions || []).find((opt) => opt.value === acmeState?.ca)
    || ACME_CA_OPTIONS.find((opt) => opt.value === acmeState?.ca);
  const savedCaLabel = acmeState?.ca ? (savedCaOption ? savedCaOption.label : acmeState.ca) : '-';

  const handleSave = async () => {
    const zone = cfZone.trim();
    const token = cfApiToken.trim();
    const workerUrl = dcvWorkerUrl.trim();
    const workerKey = dcvWorkerKey.trim();
    const kid = eabKid.trim();
    const hmac = eabHmac.trim();
    if (cloudflare && !zone) {
      message.error('请输入 CF 托管域名 zone（如 sunglowsec.cn）');
      return;
    }
    if (cloudflare && !token && !acmeState?.cfTokenConfigured) {
      message.error('请输入 CF API Token（需 Zone.DNS 编辑权限）');
      return;
    }
    if (requiresEab && !acmeState?.eabConfigured && (!kid || !hmac)) {
      message.error('该机构需 External Account Binding，请输入 EAB Key ID 与 EAB HMAC Key');
      return;
    }
    setSaving(true);
    try {
      // 仅提交签发配置字段，不传 domains：后端保留已保存域名
      const res = await setupAcme({
        ca,
        dnsProvider,
        ...(cloudflare
          ? {
            cfZone: zone,
            ...(token ? { cfApiToken: token } : {}), // 已配置 Token 时留空保持不变
          }
          : {}),
        ...(worker
          ? {
            ...(workerUrl ? { dcvWorkerUrl: workerUrl } : {}), // 留空使用后端默认 https://dcv.yangzifun.org
            ...(workerKey ? { dcvWorkerKey: workerKey } : {}), // 已配置时留空保持不变（留空字段省略不提交）
          }
          : {}),
        ...(requiresEab
          ? {
            ...(kid ? { eabKid: kid } : {}), // 已配置时留空保持不变（留空字段省略不提交）
            ...(hmac ? { eabHmac: hmac } : {}),
          }
          : {}),
      });
      applyAcmeState(res);
      setCfApiToken(''); // Token 不回显：保存成功后清空输入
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
          <Tag color={savedWorker ? 'purple' : savedCloudflare ? 'blue' : undefined}>
            {savedWorker
              ? 'DNS 验证：Worker 代签（DCV）'
              : savedCloudflare ? 'DNS 验证：Cloudflare 代签发' : 'DNS 验证：自建 DNS 服务'}
          </Tag>
          <Tag>CA 机构：{savedCaLabel}</Tag>
          {acmeState?.configured ? <Tag color="green">域名：已配置</Tag> : <Tag color="orange">域名：未配置</Tag>}
          {acmeState?.cfProxyDomain && <Tag color="cyan">当前挑战子域：{acmeState.cfProxyDomain}</Tag>}
        </Space>
        <div style={ACME_HINT_STYLE}>
          此处配置 CA 机构与 DNS 验证方式（含 Cloudflare / DCV 密钥）；证书域名请在「证书管理 → 创建证书 → 签发」向导中填写。
        </div>

        <div style={ACME_ROW_STYLE}>
          <span style={{ fontSize: 13, color: '#1f2733' }}>DNS 验证方式</span>
          <Select
            size="small"
            style={{ width: 220 }}
            value={dnsProvider}
            onChange={(value) => setDnsProvider(value as AcmeDnsProvider)}
            disabled={disabled}
            options={ACME_DNS_PROVIDER_OPTIONS}
          />
        </div>
        <div style={ACME_HINT_STYLE}>
          {worker
            ? 'Worker 代签（DCV）：仅需一条 CNAME 记录（_acme-challenge 指向随机子域），TXT 由 DCV Worker 自动应答'
            : cloudflare
              ? 'Cloudflare 代签发：仅需一条 CNAME 记录，TXT 由系统自动写入 CF'
              : '自建 DNS 服务：需 NS 委托 + glue A + CNAME 三条记录，由网关自动应答 DNS-01 校验'}
        </div>
        {cloudflare && (
          <>
            <div style={{ marginTop: 12 }}>
              <div style={ACME_LABEL_STYLE}>CF 托管域名（zone）</div>
              <Input
                value={cfZone}
                onChange={(e) => setCfZone(e.target.value)}
                disabled={disabled}
                placeholder="sunglowsec.cn"
                style={{ maxWidth: 420 }}
              />
              <div style={ACME_HINT_STYLE}>
                托管在 Cloudflare 的 zone；系统自动生成随机挑战子域名，隔离共用该 zone 的多系统，TXT 自动写入 CF
                {acmeState?.cfProxyDomain ? `；当前挑战子域：${acmeState.cfProxyDomain}` : ''}
              </div>
            </div>
            <div style={{ marginTop: 12 }}>
              <div style={ACME_LABEL_STYLE}>CF API Token</div>
              <Input.Password
                value={cfApiToken}
                onChange={(e) => setCfApiToken(e.target.value)}
                disabled={disabled}
                placeholder="需具备 Zone.DNS 编辑权限的 API Token"
                autoComplete="new-password"
                style={{ maxWidth: 420 }}
              />
              {acmeState?.cfTokenConfigured && <div style={ACME_HINT_STYLE}>已配置，留空保持不变</div>}
            </div>
          </>
        )}
        {worker && (
          <>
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
          </>
        )}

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

  const handleSubmit = async () => {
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
              <Form form={form}>
                <Card
                  title={t('system.higress-config.title')}
                  style={{ borderRadius: 8 }}
                  styles={{ body: { padding: 16 } }}
                >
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
                  <Button type="primary" disabled={!configYaml} onClick={handleSubmit}>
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
