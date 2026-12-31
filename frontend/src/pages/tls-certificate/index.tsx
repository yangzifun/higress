/* eslint-disable */
// @ts-nocheck
import ChartCard from '@/components/ChartCard';
import { TlsCertificate, TlsCertificateResponse } from '@/interfaces/tls-certificate';
import { addTlsCertificate, deleteTlsCertificate, getTlsCertificates, updateTlsCertificate } from '@/services';
import { AcmeCa, AcmeState, getAcmeState, issueAcme, setAcmeAuto, setupAcme, verifyAcmeCname } from '@/services/acme';
import { ExclamationCircleOutlined, RedoOutlined } from '@ant-design/icons';
import { PageContainer } from '@ant-design/pro-components';
import { useRequest } from 'ahooks';
import { Alert, Button, Card, ConfigProvider, Drawer, Form, Input, Modal, Select, Space, Spin, Steps, Switch, Table, Tag, Tooltip, Typography, message } from 'antd';
import dayjs from 'dayjs';
import React, { useEffect, useRef, useState } from 'react';
import { useTranslation, Trans } from 'react-i18next';
import TlsCertificateForm from './components/TlsCertificateForm';

const CARD_SHADOW = '0 1px 2px rgba(0,0,0,.04), 0 4px 12px rgba(0,0,0,.06)';

const DATE_TIME_FORMAT = 'YYYY-MM-DD HH:mm';

const formatDateTime = (value?: string) => {
  if (!value) {
    return '-';
  }
  const time = dayjs(value);
  return time.isValid() ? time.format(DATE_TIME_FORMAT) : value;
};

const getValidityStatus = (value?: string) => {
  if (!value) {
    return null;
  }
  const end = dayjs(value);
  if (!end.isValid()) {
    return null;
  }
  const now = dayjs();
  if (end.isBefore(now)) {
    return { color: 'red', label: '已过期' };
  }
  if (end.diff(now, 'day') <= 30) {
    return { color: 'orange', label: '临期' };
  }
  return { color: 'green', label: '正常' };
};

// ---- ACME 自动签发（Let's Encrypt）三步向导：常量与工具 ----
const DEFAULT_ACME_DOMAIN = '*.sunglowsec.com';

const ACME_CA_OPTIONS = [
  { value: 'letsencrypt', label: "生产（Let's Encrypt）" },
  { value: 'letsencrypt_staging', label: '测试（Staging）' },
];

const ACME_STEPS = [
  { title: '填写域名' },
  { title: '解析 DNS' },
  { title: '签发' },
];

const ACME_LABEL_STYLE = { fontSize: 13, color: '#1f2733', marginBottom: 6 };
const ACME_SECTION_STYLE = { fontSize: 13, fontWeight: 600, color: '#1f2733', marginBottom: 8 };

// 解析域名输入（逗号/换行分隔），通配域名自动附带主域名：
// *.example.com -> [*.example.com, example.com]，一张证书同时覆盖泛域名与主域名。
const buildAcmeDomains = (text: string): string[] => {
  const parts = (text || '').split(/[\s,，;；]+/).map((s) => s.trim()).filter(Boolean);
  const result: string[] = [];
  parts.forEach((d) => {
    if (result.indexOf(d) === -1) {
      result.push(d);
    }
    if (d.startsWith('*.')) {
      const apex = d.slice(2);
      if (apex && result.indexOf(apex) === -1) {
        result.push(apex);
      }
    }
  });
  return result;
};

// 由后端状态推导当前步：未 setup→0；已 setup 未 verified→1；已 verified→2。
const acmeStepFromState = (res: AcmeState | null): number => {
  if (!res || !res.configured) {
    return 0;
  }
  if (!res.cname || !res.cname.verified) {
    return 1;
  }
  return 2;
};

const TlsCertificateList: React.FC = () => {
  const { t } = useTranslation();

  const columns = [
    {
      title: t('tlsCertificate.columns.name'),
      dataIndex: 'name',
      key: 'name',
      ellipsis: true,
    },
    {
      title: t('tlsCertificate.columns.domains'),
      dataIndex: 'domains',
      key: 'domains',
      ellipsis: { showTitle: false },
      render: (value) => (value ? (
        <Tooltip placement="topLeft" title={value}>
          {value}
        </Tooltip>
      ) : '-'),
    },
    {
      title: t('tlsCertificate.columns.validityStart'),
      dataIndex: 'validityStart',
      key: 'validityStart',
      render: (value) => formatDateTime(value),
    },
    {
      title: t('tlsCertificate.columns.validityEnd'),
      dataIndex: 'validityEnd',
      key: 'validityEnd',
      render: (value) => {
        const status = getValidityStatus(value);
        return (
          <Space size={4}>
            <span>{formatDateTime(value)}</span>
            {status && <Tag color={status.color}>{status.label}</Tag>}
          </Space>
        );
      },
    },
    {
      title: t('tlsCertificate.columns.action'),
      dataIndex: 'action',
      key: 'action',
      width: 140,
      align: 'center',
      render: (_, record) => (
        <Space size="small">
          <a onClick={() => onEditDrawer(record)}>{t('misc.edit')}</a>
          <a onClick={() => onShowModal(record)}>{t('misc.delete')}</a>
        </Space>
      ),
    },
  ];

  const [form] = Form.useForm();
  const formRef = useRef(null);
  const [dataSource, setDataSource] = useState<TlsCertificate[]>([]);
  const [currentTlsCertificate, setCurrentTlsCertificate] = useState<TlsCertificate | null>();
  const [openDrawer, setOpenDrawer] = useState(false);
  const [openModal, setOpenModal] = useState(false);
  const [confirmLoading, setConfirmLoading] = useState(false);

  const getTlsCertificateList = async (): Promise<TlsCertificateResponse> => (getTlsCertificates());
  const { loading, run, refresh } = useRequest(getTlsCertificateList, {
    manual: true,
    onSuccess: (result: TlsCertificate[], params) => {
      const _dataSource = result || [];
      _dataSource.forEach(i => {
        i.domains && Array.isArray(i.domains) && i.domains.length > 0 && (i.domains = i.domains.join(', '))
      });
      setDataSource(_dataSource);
    },
  });

  // ---- ACME 自动签发（Let's Encrypt）三步向导：后端契约见 services/acme.ts ----
  const [acmeStep, setAcmeStep] = useState(0);
  const [acmeDomainInput, setAcmeDomainInput] = useState(DEFAULT_ACME_DOMAIN);
  const [acmeCa, setAcmeCa] = useState<AcmeCa>('letsencrypt');
  const [acmeAutoListen, setAcmeAutoListen] = useState(true); // 签发后自动监听域名，默认开
  const [acmeState, setAcmeState] = useState<AcmeState | null>(null);
  const [acmeError, setAcmeError] = useState('');
  const [acmeAction, setAcmeAction] = useState<'' | 'setup' | 'verify' | 'issue' | 'auto'>('');
  const acmeFormSynced = useRef(false);

  const { loading: acmeLoading, run: runAcmeState, refresh: refreshAcmeState } = useRequest(getAcmeState, {
    manual: true,
    onSuccess: (res: AcmeState) => {
      setAcmeError('');
      setAcmeState(res || null);
      setAcmeStep(acmeStepFromState(res || null));
      if (res?.autoListen !== undefined) {
        setAcmeAutoListen(!!res.autoListen);
      }
      // 仅首次加载回填表单，避免后续刷新覆盖用户正在编辑的域名 / CA
      if (!acmeFormSynced.current) {
        acmeFormSynced.current = true;
        if (res?.domains && res.domains.length > 0) {
          setAcmeDomainInput(res.domains.find((d) => d.startsWith('*.')) || res.domains[0]);
        }
        if (res?.ca) {
          setAcmeCa(res.ca);
        }
      }
    },
    onError: () => {
      // 错误已由 request 拦截器统一弹窗提示；这里禁用面板并以 Alert 展示原因
      setAcmeState(null);
      setAcmeError('ACME 状态接口请求失败（certd 未配置或不可达），面板操作已禁用。');
    },
  });

  // 写操作（setup/verify/issue/auto）返回与 GET 相同的结构，直接应用即为最新状态。
  const applyAcmeState = (res: AcmeState | null) => {
    setAcmeState(res || null);
    setAcmeError('');
    if (res && res.autoListen !== undefined) {
      setAcmeAutoListen(!!res.autoListen);
    }
  };

  const handleAcmeSetup = async () => {
    const domains = buildAcmeDomains(acmeDomainInput);
    if (domains.length === 0) {
      message.error('请输入域名（如 *.sunglowsec.com）');
      return;
    }
    setAcmeAction('setup');
    try {
      const res = await setupAcme({ domains, ca: acmeCa });
      applyAcmeState(res);
      setAcmeStep(1); // 保存成功进入第二步：解析 DNS
      message.success('ACME 配置已保存，请按 CNAME 记录完成 DNS 解析');
    } catch (e) { /* 错误已由 request 拦截器统一弹窗提示 */ }
    setAcmeAction('');
  };

  const handleAcmeVerify = async () => {
    setAcmeAction('verify');
    try {
      const res = await verifyAcmeCname();
      applyAcmeState(res);
      if (res?.cname?.verified) {
        message.success('CNAME 验证通过');
      } else {
        message.error('CNAME 验证未通过，请确认 DNS 记录已添加并生效');
      }
    } catch (e) { /* 错误已由 request 拦截器统一弹窗提示 */ }
    setAcmeAction('');
  };

  const handleAcmeIssue = async () => {
    setAcmeAction('issue');
    try {
      const res = await issueAcme();
      applyAcmeState(res);
      message.success('证书签发成功');
      refresh(); // 同步刷新下方证书列表
    } catch (e) { /* 错误已由 request 拦截器统一弹窗提示 */ }
    setAcmeAction('');
  };

  const handleAcmeAuto = async (enabled: boolean) => {
    setAcmeAction('auto');
    try {
      const res = await setAcmeAuto({ enabled, autoListen: acmeAutoListen });
      applyAcmeState(res);
      message.success(enabled ? '自动续期已开启' : '自动续期已关闭');
    } catch (e) { /* 错误已由 request 拦截器统一弹窗提示 */ }
    setAcmeAction('');
  };

  const handleAcmeAutoListen = async (autoListen: boolean) => {
    setAcmeAction('auto');
    try {
      const res = await setAcmeAuto({ enabled: !!acmeState?.enabled, autoListen });
      applyAcmeState(res);
      setAcmeAutoListen(res?.autoListen !== undefined ? !!res.autoListen : autoListen);
      message.success(autoListen ? '签发后自动监听域名已开启' : '签发后自动监听域名已关闭');
    } catch (e) { /* 错误已由 request 拦截器统一弹窗提示 */ }
    setAcmeAction('');
  };

  // writable=false 或请求失败：Alert 展示原因并禁用面板操作。
  const acmeAlertMessage = acmeError
    || (acmeState && acmeState.writable === false
      ? (acmeState.message || 'certd 未配置或不可达（writable=false）')
      : '');
  const acmeDisabled = acmeLoading || !!acmeAlertMessage || acmeAction !== '';
  const acmePreviewDomains = buildAcmeDomains(acmeDomainInput);
  const acmeDomainList = acmeState?.domains && acmeState.domains.length > 0
    ? acmeState.domains
    : acmePreviewDomains;
  const acmePrimaryDomain = (acmeDomainList.find((d) => !d.startsWith('*.')) || acmeDomainList[0] || '').replace(/^\*\./, '');
  const acmeCnameHost = acmeState?.cname?.hostRecord || (acmePrimaryDomain ? `_acme-challenge.${acmePrimaryDomain}` : '');
  const acmeCnameValue = acmeState?.cname?.recordValue || '';
  const acmeVerified = !!acmeState?.cname?.verified;
  const acmeCertStatus = getValidityStatus(acmeState?.lastCert?.notAfter);
  const acmeCnameColumns = [
    {
      title: '主机记录',
      dataIndex: 'host',
      key: 'host',
      render: (value: string) => (
        <Typography.Text code copyable={value ? { text: value } : false}>{value || '-'}</Typography.Text>
      ),
    },
    { title: '记录类型', dataIndex: 'type', key: 'type', width: 100, render: () => <Tag>CNAME</Tag> },
    {
      title: '记录值',
      dataIndex: 'value',
      key: 'value',
      render: (value: string) => (
        <Typography.Text code copyable={value ? { text: value } : false}>{value || '-'}</Typography.Text>
      ),
    },
  ];

  // 第二步 / 第三步状态区共用的 auto / autoListen 状态 Tag。
  const acmeAutoStatusTags = (
    <>
      {acmeState?.enabled ? <Tag color="green">自动续期：开</Tag> : <Tag>自动续期：关</Tag>}
      {acmeAutoListen ? <Tag color="green">自动监听域名：开</Tag> : <Tag>自动监听域名：关</Tag>}
    </>
  );

  useEffect(() => {
    run();
    runAcmeState();
  }, []);

  const onEditDrawer = (tlsCertificate: TlsCertificate) => {
    setCurrentTlsCertificate(tlsCertificate);
    setOpenDrawer(true);
  };

  const onShowDrawer = () => {
    setOpenDrawer(true);
    setCurrentTlsCertificate(null);
  };

  const handleDrawerOK = async () => {
    try {
      const values: TlsCertificate = formRef.current && await formRef.current.handleSubmit();
      const { name, cert, key } = values;
      const data = { name, cert, key };
      if (currentTlsCertificate) {
        await updateTlsCertificate({ version: currentTlsCertificate.version, ...data } as TlsCertificate);
      } else {
        await addTlsCertificate(data as TlsCertificate);
      }
      setOpenDrawer(false);
      refresh();
    } catch (errInfo) {
      console.log('Save failed:', errInfo);
    }
  };

  const handleDrawerCancel = () => {
    setOpenDrawer(false);
    setCurrentTlsCertificate(null);
  };

  const onShowModal = (tlsCertificate: TlsCertificate) => {
    setCurrentTlsCertificate(tlsCertificate);
    setOpenModal(true);
  };

  const handleModalOk = async () => {
    if (!currentTlsCertificate) {
      return;
    }
    setConfirmLoading(true);
    await deleteTlsCertificate(currentTlsCertificate.name);
    setConfirmLoading(false);
    setOpenModal(false);
    refresh();
  };

  const handleModalCancel = () => {
    setOpenModal(false);
    setCurrentTlsCertificate(null);
  };

  return (
    <PageContainer>
      <Form
        form={form}
        style={{
          background: '#fff',
          borderRadius: 12,
          boxShadow: CARD_SHADOW,
          padding: 16,
          marginBottom: 16,
        }}
      >
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'flex-end', gap: 8, flexWrap: 'wrap' }}>
          <Button
            type="primary"
            onClick={onShowDrawer}
          >
            {t('tlsCertificate.createTlsCertificate')}
          </Button>
          <Button
            shape="circle"
            icon={<RedoOutlined />}
            onClick={refresh}
            aria-label={t('misc.refresh', '刷新')}
            title={t('misc.refresh', '刷新')}
          />
        </div>
      </Form>
      <ChartCard
        title="ACME 自动签发（Let's Encrypt）"
        description="三步完成证书自动签发：填写域名 → 解析 DNS（CNAME 一次配置，续期复用）→ 签发并开启自动续期。"
        style={{ marginBottom: 16 }}
        extra={
          <Button
            shape="circle"
            icon={<RedoOutlined />}
            onClick={refreshAcmeState}
            disabled={acmeLoading}
            aria-label="刷新 ACME 状态"
            title="刷新 ACME 状态"
          />
        }
      >
        <Spin spinning={acmeLoading}>
          {acmeAlertMessage && (
            <Alert
              type="warning"
              showIcon
              style={{ marginBottom: 12 }}
              message="ACME 服务不可用"
              description={acmeAlertMessage}
            />
          )}
          <Steps current={acmeStep} size="small" items={ACME_STEPS} style={{ marginBottom: 16 }} />
          {acmeStep === 0 && (
            <div>
              <div style={ACME_LABEL_STYLE}>通配域名</div>
              <Input
                value={acmeDomainInput}
                onChange={(e) => setAcmeDomainInput(e.target.value)}
                disabled={acmeDisabled}
                placeholder="*.sunglowsec.com"
                style={{ maxWidth: 420 }}
              />
              <div style={{ fontSize: 12, color: '#8a94a6', marginTop: 6 }}>
                自动附带主域名，一张证书包含：{acmePreviewDomains.join('、') || '-'}
              </div>
              <div style={{ marginTop: 12, display: 'flex', alignItems: 'center', gap: 8 }}>
                <span style={{ fontSize: 13, color: '#1f2733' }}>CA 机构</span>
                <Select
                  size="small"
                  style={{ width: 200 }}
                  value={acmeCa}
                  onChange={(value: AcmeCa) => setAcmeCa(value)}
                  disabled={acmeDisabled}
                  options={ACME_CA_OPTIONS}
                />
              </div>
            </div>
          )}
          {acmeStep === 1 && (
            <div>
              <Table
                size="small"
                pagination={false}
                columns={acmeCnameColumns}
                dataSource={[{ key: 'cname', host: acmeCnameHost, type: 'CNAME', value: acmeCnameValue }]}
                style={{ marginBottom: 12 }}
              />
              <Alert
                type="info"
                showIcon
                style={{ marginBottom: 12 }}
                message="请到域名 DNS 服务商添加该条 CNAME（一次配置，续期复用），完成后点击验证"
              />
              <Space wrap size={[8, 4]}>
                <span style={{ fontSize: 13, color: '#1f2733' }}>验证状态：</span>
                {acmeVerified ? <Tag color="green">已验证</Tag> : <Tag color="orange">待验证</Tag>}
                {acmeAutoStatusTags}
              </Space>
            </div>
          )}
          {acmeStep === 2 && (
            <div>
              <Space direction="vertical" size={12} style={{ width: '100%' }}>
                <div>
                  <Space>
                    <span style={{ fontSize: 13, color: '#1f2733' }}>自动续期</span>
                    <Switch
                      checked={!!acmeState?.enabled}
                      loading={acmeAction === 'auto'}
                      disabled={acmeDisabled}
                      onChange={handleAcmeAuto}
                    />
                  </Space>
                  <div style={{ fontSize: 12, color: '#8a94a6', marginTop: 4 }}>开启后到期前自动续期并自动部署到网关</div>
                </div>
                <div>
                  <Space>
                    <span style={{ fontSize: 13, color: '#1f2733' }}>签发后自动监听域名</span>
                    <Switch
                      checked={acmeAutoListen}
                      loading={acmeAction === 'auto'}
                      disabled={acmeDisabled}
                      onChange={handleAcmeAutoListen}
                    />
                  </Space>
                  <div style={{ fontSize: 12, color: '#8a94a6', marginTop: 4 }}>
                    签发后自动为域名启用 HTTPS 并绑定证书；快到期自动续期；仅删除已到期证书，临期证书保留
                  </div>
                </div>
              </Space>
              <div style={{ marginTop: 12 }}>
                <Space wrap size={[8, 4]} style={{ marginBottom: 8 }}>
                  {acmeAutoStatusTags}
                </Space>
                <div style={ACME_SECTION_STYLE}>最近证书</div>
                {acmeState?.lastCert ? (
                  <Space wrap size={[8, 4]}>
                    <span>到期时间：{formatDateTime(acmeState.lastCert.notAfter)}</span>
                    {acmeCertStatus && <Tag color={acmeCertStatus.color}>{acmeCertStatus.label}</Tag>}
                    <Tag>颁发者：{acmeState.lastCert.issuer || '-'}</Tag>
                    {(acmeState.lastCert.domains || []).map((d) => <Tag key={d} color="blue">{d}</Tag>)}
                  </Space>
                ) : (
                  <span style={{ color: '#8a94a6' }}>尚未签发证书，点击「立即签发」开始</span>
                )}
              </div>
            </div>
          )}
          <div style={{ marginTop: 16, display: 'flex', gap: 8, flexWrap: 'wrap' }}>
            {acmeStep > 0 && (
              <Button disabled={acmeDisabled} onClick={() => setAcmeStep(acmeStep - 1)}>上一步</Button>
            )}
            {acmeStep === 0 && (
              <Button type="primary" loading={acmeAction === 'setup'} disabled={acmeDisabled} onClick={handleAcmeSetup}>
                下一步
              </Button>
            )}
            {acmeStep === 1 && (
              <>
                <Button loading={acmeAction === 'verify'} disabled={acmeDisabled} onClick={handleAcmeVerify}>
                  验证解析
                </Button>
                <Button type="primary" disabled={acmeDisabled || !acmeVerified} onClick={() => setAcmeStep(2)}>
                  下一步
                </Button>
              </>
            )}
            {acmeStep === 2 && (
              <Button type="primary" loading={acmeAction === 'issue'} disabled={acmeDisabled} onClick={handleAcmeIssue}>
                立即签发
              </Button>
            )}
          </div>
        </Spin>
      </ChartCard>
      <ConfigProvider theme={{ components: { Table: { headerBg: '#f5f7fa', rowHoverBg: '#e6f4ff' } } }}>
        <Card variant="borderless" style={{ borderRadius: 12, boxShadow: CARD_SHADOW }} styles={{ body: { padding: 16 } }}>
          <Table
            loading={loading}
            dataSource={dataSource}
            columns={columns}
            pagination={false}
            rowKey="name"
            size="middle"
          />
        </Card>
      </ConfigProvider>
      <Modal
        title={<div><ExclamationCircleOutlined style={{ color: '#ffde5c', marginRight: 8 }} />{t('misc.delete')}</div>}
        open={openModal}
        onOk={handleModalOk}
        confirmLoading={confirmLoading}
        onCancel={handleModalCancel}
        cancelText={t('misc.cancel')}
        okText={t('misc.confirm')}
      >
        <p>
          <Trans t={t} i18nKey="tlsCertificate.deleteConfirmation">
            确定删除 <span style={{ color: '#0070cc' }}>{{ currentTlsCertificateName: (currentTlsCertificate && currentTlsCertificate.name) || '' }}</span> 吗？
          </Trans>
        </p>
      </Modal>
      <Drawer
        title={t(currentTlsCertificate ? 'tlsCertificate.editTlsCertificate' : 'tlsCertificate.createTlsCertificate')}
        placement="right"
        width={660}
        onClose={handleDrawerCancel}
        open={openDrawer}
        extra={
          <Space>
            <Button onClick={handleDrawerCancel}>{t('misc.cancel')}</Button>
            <Button type="primary" onClick={handleDrawerOK}>
              {t('misc.confirm')}
            </Button>
          </Space>
        }
      >
        <TlsCertificateForm ref={formRef} value={currentTlsCertificate} />
      </Drawer>
    </PageContainer>
  );
};

export default TlsCertificateList;
