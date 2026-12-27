import ChartCard from '@/components/ChartCard';
import { EnableHttpsValue, Protocol } from '@/interfaces/domain';
import { Route, upstreamServiceToString } from '@/interfaces/route';
import { TlsCertificate } from '@/interfaces/tls-certificate';
import { getGatewayDomains, getGatewayRoutes, getTlsCertificates } from '@/services';
import { DeleteOutlined, PlusOutlined, RedoOutlined, SettingOutlined } from '@ant-design/icons';
import { PageContainer } from '@ant-design/pro-components';
import { useRequest } from 'ahooks';
import { Alert, Button, Form, InputNumber, Modal, Select, Space, Switch, Table, Tag, Typography, message } from 'antd';
import { history } from 'ice';
import React, { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';

// A listener = an enabled service endpoint (protocol + port). Traffic reaches backends via forwarding rules.
// Container port publishing is deployment-level and NOT configured here.
interface ListenerSvc {
  port: number;
  protocol: string;
  enabled: boolean;
}

const DEFAULT_LISTENERS: ListenerSvc[] = [
  { port: 80, protocol: Protocol.http, enabled: true },
  { port: 443, protocol: Protocol.https, enabled: true },
];

const LS_KEY = 'alb-listeners';

const loadListeners = (): ListenerSvc[] => {
  try {
    const raw = localStorage.getItem(LS_KEY);
    if (raw) {
      const arr = JSON.parse(raw);
      if (Array.isArray(arr) && arr.length) return arr;
    }
  } catch (e) { /* ignore */ }
  return DEFAULT_LISTENERS;
};

// TLS/协议设置：后端/网关当前没有监听级 TLS 可写配置 API（services/alb.ts 仅提供 Wasm 插件实例 API），
// 因此先以 localStorage 占位保存；网关级生效需部署配置（Gateway/EnvoyFilter 的 TLS 参数），不臆造后端 API。
const TLS_LS_KEY = 'alb-listener-tls';

interface ListenerTlsPolicy {
  tlsMinVersion: '1.2' | '1.3';
  hstsEnabled: boolean;
  http2Enabled: boolean;
  mtlsEnabled: boolean;
  caCertName?: string;
}

const DEFAULT_TLS_POLICY: ListenerTlsPolicy = {
  tlsMinVersion: '1.2',
  hstsEnabled: false,
  http2Enabled: false,
  mtlsEnabled: false,
};

const listenerKey = (l: ListenerSvc) => `${l.protocol}:${l.port}`;

const loadTlsPolicies = (): Record<string, ListenerTlsPolicy> => {
  try {
    const raw = localStorage.getItem(TLS_LS_KEY);
    if (raw) {
      const obj = JSON.parse(raw);
      if (obj && typeof obj === 'object' && !Array.isArray(obj)) return obj;
    }
  } catch (e) { /* ignore */ }
  return {};
};

const ListenerList: React.FC = () => {
  const { t } = useTranslation();
  const [listeners, setListeners] = useState<ListenerSvc[]>(loadListeners);
  const [form] = Form.useForm();
  const { loading, data: domains, run } = useRequest(getGatewayDomains, { manual: true });
  const { data: routesResp, run: runRoutes } = useRequest(getGatewayRoutes, { manual: true });
  const [tlsPolicies, setTlsPolicies] = useState<Record<string, ListenerTlsPolicy>>(loadTlsPolicies);
  const [tlsEditing, setTlsEditing] = useState<ListenerSvc | null>(null);
  const [tlsOpen, setTlsOpen] = useState(false);
  const [tlsForm] = Form.useForm();
  const { data: certsResp, run: runCerts } = useRequest(getTlsCertificates, { manual: true });
  const mtlsOn = Form.useWatch('mtlsEnabled', tlsForm);

  useEffect(() => { run(); runRoutes(); }, []);

  const persist = (next: ListenerSvc[]) => {
    setListeners(next);
    try { localStorage.setItem(LS_KEY, JSON.stringify(next)); } catch (e) { /* ignore */ }
  };

  const persistTlsPolicies = (next: Record<string, ListenerTlsPolicy>) => {
    setTlsPolicies(next);
    try { localStorage.setItem(TLS_LS_KEY, JSON.stringify(next)); } catch (e) { /* ignore */ }
  };

  // 请求拦截器会解包 data.data，运行时通常为数组；与页面其它数据同样做防御性处理。
  const certList: TlsCertificate[] = Array.isArray(certsResp) ? certsResp : ((certsResp as any)?.data || []);

  const openTlsModal = (l: ListenerSvc) => {
    setTlsEditing(l);
    tlsForm.resetFields();
    tlsForm.setFieldsValue({ ...DEFAULT_TLS_POLICY, ...(tlsPolicies[listenerKey(l)] || {}) });
    setTlsOpen(true);
    runCerts();
  };

  const saveTlsPolicy = async () => {
    const v = await tlsForm.validateFields();
    if (!tlsEditing) return;
    const policy: ListenerTlsPolicy = {
      tlsMinVersion: v.tlsMinVersion === '1.3' ? '1.3' : '1.2',
      hstsEnabled: !!v.hstsEnabled,
      http2Enabled: !!v.http2Enabled,
      mtlsEnabled: !!v.mtlsEnabled,
      caCertName: v.mtlsEnabled ? v.caCertName : undefined,
    };
    persistTlsPolicies({ ...tlsPolicies, [listenerKey(tlsEditing)]: policy });
    setTlsOpen(false);
    message.success('TLS/协议设置已保存到本地；网关级生效需部署配置');
  };

  const routes: Route[] = Array.isArray(routesResp) ? routesResp : ((routesResp as any)?.data || []);
  const domainsFor = (l: ListenerSvc) => {
    const all = domains || [];
    return l.protocol === Protocol.https ? all.filter((d) => d.enableHttps === EnableHttpsValue.on) : all;
  };
  const routesForDomain = (name: string) => routes.filter((r) => (r.domains || []).includes(name));

  const addListener = async () => {
    const v = await form.validateFields();
    if (listeners.some((l) => l.port === v.port && l.protocol === v.protocol)) {
      message.error(`${v.protocol}:${v.port} 已存在`);
      return;
    }
    persist([...listeners, { port: v.port, protocol: v.protocol, enabled: v.enabled !== false }]);
    form.resetFields();
  };

  const toggleListener = (port: number, protocol: string, enabled: boolean) =>
    persist(listeners.map((l) => (l.port === port && l.protocol === protocol ? { ...l, enabled } : l)));

  const removeListener = (port: number, protocol: string) => {
    persist(listeners.filter((l) => !(l.port === port && l.protocol === protocol)));
    const key = `${protocol}:${port}`;
    if (tlsPolicies[key]) {
      const next = { ...tlsPolicies };
      delete next[key];
      persistTlsPolicies(next);
    }
  };

  const backendColumns = [
    { title: t('listeners.backend.route'), dataIndex: 'name', key: 'name', width: 160 },
    { title: t('listeners.backend.match'), key: 'match', render: (_, r: Route) => (r.path ? `${r.path.matchType || ''} ${r.path.matchValue || ''}` : '-') },
    {
      title: t('listeners.backend.services'), key: 'services',
      render: (_, r: Route) => (
        <Space size={[4, 4]} wrap>
          {(r.services || []).map((s, i) => <Tag key={i} color="blue">{upstreamServiceToString(s)}{s.weight != null ? ` (${s.weight}%)` : ''}</Tag>)}
        </Space>
      ),
    },
    { title: t('listeners.backend.action'), key: 'action', width: 90, render: () => <a onClick={() => history?.push('/route')}>{t('listeners.backend.configure')}</a> },
  ];

  const domainColumns = (l: ListenerSvc) => [
    { title: t('listeners.domain.name'), dataIndex: 'name', key: 'name' },
    { title: t('listeners.domain.cert'), key: 'cert', render: (_, d) => (l.protocol === Protocol.https && d.certIdentifier ? <Tag>{d.certIdentifier}</Tag> : '-') },
    { title: t('listeners.domain.backendCount'), key: 'count', width: 110, render: (_, d) => routesForDomain(d.name).length },
    {
      title: t('listeners.domain.action'), key: 'action', width: 150,
      render: (_, d) => (
        <Space>
          <a onClick={() => history?.push('/domain')}>{t('listeners.domain.certCfg')}</a>
          <a onClick={() => history?.push('/route')}>{t('listeners.domain.routeCfg')}</a>
        </Space>
      ),
    },
  ];

  return (
    <PageContainer content={t('listeners.description')}>
      <Space direction="vertical" size={12} style={{ width: '100%' }}>
        <ChartCard title={t('listeners.addListener')} description={t('listeners.mappingDesc')}>
          <Form form={form} layout="inline">
            <Form.Item name="protocol" label={t('listeners.protocol')} initialValue={Protocol.http} rules={[{ required: true }]}>
              <Select style={{ width: 110 }} options={[{ value: Protocol.http, label: 'HTTP' }, { value: Protocol.https, label: 'HTTPS' }]} />
            </Form.Item>
            <Form.Item name="port" label={t('listeners.localPort')} initialValue={80} rules={[{ required: true }]}>
              <InputNumber min={1} max={65535} precision={0} />
            </Form.Item>
            <Form.Item name="enabled" label={t('listeners.enable')} valuePropName="checked" initialValue={true}>
              <Switch />
            </Form.Item>
            <Form.Item>
              <Button type="primary" icon={<PlusOutlined />} onClick={addListener}>{t('listeners.addListener')}</Button>
            </Form.Item>
          </Form>
        </ChartCard>

        {listeners.map((l) => {
          const policy = tlsPolicies[listenerKey(l)];
          return (
            <ChartCard
              key={`${l.protocol}-${l.port}`}
              title={`${l.protocol} :${l.port}`}
              description={t('listeners.mappingDesc')}
              extra={
                <Space>
                  <Button icon={<SettingOutlined />} onClick={() => openTlsModal(l)}>TLS/协议设置</Button>
                  <Switch checked={l.enabled} onChange={(v) => toggleListener(l.port, l.protocol, v)} />
                  <Button icon={<RedoOutlined />} onClick={() => { run(); runRoutes(); }} />
                  <Button danger icon={<DeleteOutlined />} onClick={() => removeListener(l.port, l.protocol)}>{t('listeners.remove')}</Button>
                </Space>
              }
            >
              {policy && (
                <Space size={[4, 4]} wrap style={{ marginBottom: 8 }}>
                  <Tag color="purple">TLS ≥ {policy.tlsMinVersion}</Tag>
                  {policy.hstsEnabled && <Tag color="green">HSTS</Tag>}
                  {policy.http2Enabled && <Tag color="blue">HTTP/2</Tag>}
                  {policy.mtlsEnabled && <Tag color="orange">mTLS{policy.caCertName ? `（CA: ${policy.caCertName}）` : ''}</Tag>}
                  <Tag>本地配置 · 网关级生效需部署配置</Tag>
                </Space>
              )}
              <Table
                loading={loading}
                dataSource={domainsFor(l)}
                rowKey="name"
                columns={domainColumns(l)}
                size="middle"
                pagination={false}
                expandable={{
                  expandedRowRender: (d) => (
                    <Table dataSource={routesForDomain(d.name)} rowKey="name" columns={backendColumns} size="small" pagination={false} locale={{ emptyText: t('listeners.noBackend') }} />
                  ),
                }}
              />
            </ChartCard>
          );
        })}

        <Typography.Text type="secondary">{t('listeners.selectHint')}</Typography.Text>
        <Typography.Text type="secondary">{t('listeners.note')}</Typography.Text>
      </Space>

      <Modal
        title={tlsEditing ? `TLS/协议设置 - ${tlsEditing.protocol}:${tlsEditing.port}` : 'TLS/协议设置'}
        open={tlsOpen}
        onOk={saveTlsPolicy}
        onCancel={() => setTlsOpen(false)}
        okText="保存"
        cancelText="取消"
        width={520}
        forceRender
      >
        <Alert
          type="warning"
          showIcon
          style={{ marginBottom: 16 }}
          message="后端/网关暂无监听级 TLS 可写 API"
          description="以下配置仅保存在浏览器 localStorage（alb-listener-tls），不会下发到网关；网关级生效需部署配置（Gateway/EnvoyFilter 的 TLS 参数）。"
        />
        {tlsEditing && tlsEditing.protocol !== Protocol.https && (
          <Alert type="info" showIcon style={{ marginBottom: 16 }} message="当前为 HTTP 监听，TLS/mTLS 相关项仅对 HTTPS 监听有意义。" />
        )}
        <Form form={tlsForm} layout="vertical">
          <Form.Item name="tlsMinVersion" label="TLS 最低版本" rules={[{ required: true }]}>
            <Select options={[{ value: '1.2', label: 'TLS 1.2' }, { value: '1.3', label: 'TLS 1.3' }]} />
          </Form.Item>
          <Form.Item name="hstsEnabled" label="HSTS（Strict-Transport-Security）" valuePropName="checked">
            <Switch />
          </Form.Item>
          <Form.Item name="http2Enabled" label="HTTP/2" valuePropName="checked">
            <Switch />
          </Form.Item>
          <Form.Item name="mtlsEnabled" label="mTLS（双向认证）" valuePropName="checked">
            <Switch />
          </Form.Item>
          <Form.Item
            name="caCertName"
            label="CA 证书（校验客户端证书）"
            tooltip="复用现有 TLS 证书列表；后端暂无独立 CA 证书库"
            dependencies={['mtlsEnabled']}
            rules={[({ getFieldValue }) => ({ required: !!getFieldValue('mtlsEnabled'), message: '开启 mTLS 时必须选择 CA 证书' })]}
          >
            <Select
              allowClear
              showSearch
              disabled={!mtlsOn}
              placeholder={mtlsOn ? '请选择 CA 证书' : '开启 mTLS 后可选'}
              options={certList.map((c) => ({ value: c.name, label: c.name }))}
              notFoundContent="暂无证书，请先在 TLS 证书页创建"
            />
          </Form.Item>
        </Form>
      </Modal>
    </PageContainer>
  );
};

export default ListenerList;
