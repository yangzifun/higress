/* eslint-disable */
// @ts-nocheck
import { TlsCertificate, TlsCertificateResponse } from '@/interfaces/tls-certificate';
import { addTlsCertificate, deleteTlsCertificate, getTlsCertificates, updateTlsCertificate } from '@/services';
import { AcmeCa, AcmeDnsProvider, AcmeState, getAcmeState, issueAcme, setAcmeAuto, setupAcme, verifyAcmeDns } from '@/services/acme';
import { DownOutlined, ExclamationCircleOutlined, RedoOutlined } from '@ant-design/icons';
import { PageContainer } from '@ant-design/pro-components';
import { useRequest } from 'ahooks';
import { Alert, Button, Card, ConfigProvider, Drawer, Dropdown, Form, Input, Modal, Select, Space, Spin, Steps, Switch, Table, Tabs, Tag, Tooltip, Typography, message } from 'antd';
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
const DEFAULT_ACME_DELEGATION_ZONE = 'acme.sunglowsec.com';

// 异步签发轮询：每 3s 查询一次 GET，至 status=ok/error，超时 180s。
const ACME_POLL_INTERVAL_MS = 3000;
const ACME_POLL_TIMEOUT_MS = 180000;

// DNS 记录类型 Tag 颜色：NS 委托 / glue A / CNAME。
const ACME_DNS_TYPE_COLORS: Record<string, string> = { NS: 'purple', A: 'geekblue', CNAME: 'cyan' };

const ACME_CA_OPTIONS = [
  { value: 'letsencrypt', label: "生产（Let's Encrypt）" },
  { value: 'letsencrypt_staging', label: '测试（Staging）' },
];

// DNS 验证方式选项：self 自建 DNS 服务 / cloudflare Cloudflare 代签发。
const ACME_DNS_PROVIDER_OPTIONS = [
  { value: 'self', label: '自建 DNS 服务' },
  { value: 'cloudflare', label: 'Cloudflare 代签发' },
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

// 由后端状态推导当前步：未 setup→0；已 setup 但验证未完成→1；验证完成→2。
// self 需 CNAME + NS 双验证；cloudflare 仅 CNAME（nsVerified 忽略）。
const acmeStepFromState = (res: AcmeState | null): number => {
  if (!res || !res.configured) {
    return 0;
  }
  const cloudflare = res.dnsProvider === 'cloudflare';
  if (!res.cnameVerified || (!cloudflare && !res.nsVerified)) {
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
  // 创建 Drawer 的当前 tab：upload 上传证书 / issue 签发证书（ACME 向导），由「创建证书」下拉菜单决定。
  const [drawerTab, setDrawerTab] = useState<'upload' | 'issue'>('upload');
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

  // ---- ACME 自动签发（Let's Encrypt）三步向导：后端契约见 services/acme.ts（原生 ACME，零第三方） ----
  const [acmeStep, setAcmeStep] = useState(0);
  const [acmeDomainInput, setAcmeDomainInput] = useState(DEFAULT_ACME_DOMAIN);
  const [acmeDelegationZone, setAcmeDelegationZone] = useState(DEFAULT_ACME_DELEGATION_ZONE); // 委托子域，可选
  const [acmePublicIp, setAcmePublicIp] = useState(''); // 网关公网 IP，可选（用于 glue A 记录）
  const [acmeCa, setAcmeCa] = useState<AcmeCa>('letsencrypt');
  const [acmeDnsProvider, setAcmeDnsProvider] = useState<AcmeDnsProvider>('self'); // DNS 验证方式，默认自建 DNS 服务
  const [acmeCfProxyDomain, setAcmeCfProxyDomain] = useState(''); // CF 托管域名（cloudflare 模式）
  const [acmeCfApiToken, setAcmeCfApiToken] = useState(''); // CF API Token（后端不回显，提交成功后清空）
  const [acmeAutoListen, setAcmeAutoListen] = useState(true); // 签发后自动监听域名，默认开
  const [acmeState, setAcmeState] = useState<AcmeState | null>(null);
  const [acmeError, setAcmeError] = useState('');
  const [acmeIssueTimeout, setAcmeIssueTimeout] = useState(false); // 签发轮询超时（180s）
  const [acmeAction, setAcmeAction] = useState<'' | 'setup' | 'verify' | 'issue' | 'auto'>('');
  const acmeFormSynced = useRef(false);

  // 写操作（setup/verify/issue/auto）返回与 GET 相同的结构，直接应用即为最新状态。
  const applyAcmeState = (res: AcmeState | null) => {
    setAcmeState(res || null);
    setAcmeError('');
    if (res && res.autoListen !== undefined) {
      setAcmeAutoListen(!!res.autoListen);
    }
  };

  // ---- 异步签发轮询：POST issue 返回 status='issuing' 后，每 3s GET 直至 ok/error，超时 180s ----
  const acmePolling = useRef(false); // 是否正在轮询（防止重复启动）
  const acmePollSeq = useRef(0); // 轮询会话号：停止后让旧的异步回调失效
  const acmePollTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  const stopAcmePolling = () => {
    acmePolling.current = false;
    acmePollSeq.current += 1;
    if (acmePollTimer.current) {
      clearTimeout(acmePollTimer.current);
      acmePollTimer.current = null;
    }
  };

  const startAcmePolling = () => {
    stopAcmePolling();
    acmePolling.current = true;
    const seq = acmePollSeq.current;
    const deadline = Date.now() + ACME_POLL_TIMEOUT_MS;
    setAcmeAction('issue');
    setAcmeIssueTimeout(false);
    const poll = async () => {
      if (seq !== acmePollSeq.current) return;
      let res: AcmeState;
      try {
        res = await getAcmeState();
      } catch (e) {
        // 错误已由 request 拦截器统一弹窗提示；停止轮询避免每 3s 重复弹窗
        if (seq === acmePollSeq.current) {
          stopAcmePolling();
          setAcmeAction('');
        }
        return;
      }
      if (seq !== acmePollSeq.current) return;
      applyAcmeState(res);
      if (res?.status === 'ok') {
        stopAcmePolling();
        setAcmeAction('');
        message.success('证书签发成功');
        refresh(); // 同步刷新下方证书列表
        return;
      }
      if (res?.status === 'error') {
        stopAcmePolling();
        setAcmeAction('');
        message.error(res?.lastError || '证书签发失败');
        return;
      }
      if (Date.now() >= deadline) {
        stopAcmePolling();
        setAcmeAction('');
        setAcmeIssueTimeout(true);
        return;
      }
      acmePollTimer.current = setTimeout(poll, ACME_POLL_INTERVAL_MS);
    };
    acmePollTimer.current = setTimeout(poll, ACME_POLL_INTERVAL_MS);
  };

  const { loading: acmeLoading, run: runAcmeState, refresh: refreshAcmeState } = useRequest(getAcmeState, {
    manual: true,
    onSuccess: (res: AcmeState) => {
      setAcmeError('');
      setAcmeState(res || null);
      setAcmeStep(acmeStepFromState(res || null));
      if (res?.autoListen !== undefined) {
        setAcmeAutoListen(!!res.autoListen);
      }
      // 仅首次加载回填表单，避免后续刷新覆盖用户正在编辑的域名 / CA / DNS 验证方式 / CF 配置 / 委托子域 / 公网 IP
      if (!acmeFormSynced.current) {
        acmeFormSynced.current = true;
        if (res?.domains && res.domains.length > 0) {
          setAcmeDomainInput(res.domains.find((d) => d.startsWith('*.')) || res.domains[0]);
        }
        if (res?.ca) {
          setAcmeCa(res.ca);
        }
        if (res?.dnsProvider) {
          setAcmeDnsProvider(res.dnsProvider);
        }
        if (res?.cfProxyDomain) {
          setAcmeCfProxyDomain(res.cfProxyDomain);
        }
        if (res?.cfZone) {
          setAcmeCfProxyDomain(res.cfZone);
        }
        if (res?.delegationZone) {
          setAcmeDelegationZone(res.delegationZone);
        }
        if (res?.publicIp) {
          setAcmePublicIp(res.publicIp);
        }
      }
      // 签发进行中（如签发途中刷新页面）：恢复轮询；否则清除超时提示
      if (res?.status === 'issuing') {
        if (!acmePolling.current) {
          startAcmePolling();
        }
      } else {
        setAcmeIssueTimeout(false);
      }
    },
    onError: () => {
      // 错误已由 request 拦截器统一弹窗提示；这里禁用面板并以 Alert 展示原因
      setAcmeState(null);
      setAcmeError('ACME 状态接口请求失败（后端 ACME 服务不可达），面板操作已禁用。');
    },
  });

  const handleAcmeSetup = async () => {
    const domains = buildAcmeDomains(acmeDomainInput);
    if (domains.length === 0) {
      message.error('请输入域名（如 *.sunglowsec.com）');
      return;
    }
    const cloudflare = acmeDnsProvider === 'cloudflare';
    const cfZone = acmeCfProxyDomain.trim();
    const cfApiToken = acmeCfApiToken.trim();
    if (cloudflare && !cfZone) {
      message.error('请输入 CF 托管域名 zone（如 sunglowsec.cn）');
      return;
    }
    if (cloudflare && !cfApiToken && !acmeState?.cfTokenConfigured) {
      message.error('请输入 CF API Token（需 Zone.DNS 编辑权限）');
      return;
    }
    setAcmeAction('setup');
    try {
      const delegationZone = acmeDelegationZone.trim();
      const publicIp = acmePublicIp.trim();
      const res = await setupAcme({
        domains,
        ca: acmeCa,
        dnsProvider: acmeDnsProvider,
        ...(cloudflare
          ? {
            cfZone,
            ...(cfApiToken ? { cfApiToken } : {}), // 已配置 Token 时留空保持不变
          }
          : {
            ...(delegationZone ? { delegationZone } : {}), // 可选：缺省由后端取默认值
            ...(publicIp ? { publicIp } : {}), // 可选：用于 glue A 记录
          }),
      });
      applyAcmeState(res);
      setAcmeCfApiToken(''); // Token 不回显：提交成功后清空输入
      setAcmeStep(1); // 保存成功进入第二步：解析 DNS（展示后端自动生成的代签记录）
      message.success(cloudflare ? 'ACME 配置已保存，请按 CNAME 记录完成 DNS 解析' : 'ACME 配置已保存，请按三条记录完成 DNS 解析');
    } catch (e) { /* 错误已由 request 拦截器统一弹窗提示 */ }
    setAcmeAction('');
  };

  const handleAcmeVerify = async () => {
    setAcmeAction('verify');
    try {
      const res = await verifyAcmeDns();
      applyAcmeState(res);
      const cnameOk = !!res?.cnameVerified;
      const nsOk = !!res?.nsVerified;
      const cloudflare = res?.dnsProvider === 'cloudflare';
      if (cloudflare) {
        // cloudflare 模式仅校验 CNAME（TXT 由系统自动写入 CF），nsVerified 忽略
        if (cnameOk) {
          message.success('CNAME 验证已通过');
        } else {
          message.error('CNAME 验证未通过，请确认 DNS 记录已添加并生效');
        }
      } else if (cnameOk && nsOk) {
        message.success('CNAME 与 NS 委托验证均已通过');
      } else {
        const pending = [!cnameOk && 'CNAME', !nsOk && 'NS 委托'].filter(Boolean).join('、');
        message.error(`${pending} 验证未通过，请确认 DNS 记录已添加并生效`);
      }
    } catch (e) { /* 错误已由 request 拦截器统一弹窗提示 */ }
    setAcmeAction('');
  };

  const handleAcmeIssue = async () => {
    setAcmeAction('issue');
    setAcmeIssueTimeout(false);
    try {
      const res = await issueAcme();
      applyAcmeState(res);
      if (res?.status === 'issuing') {
        startAcmePolling(); // 异步签发：轮询 GET 直至 ok/error
        return; // 保持 issue loading 态直至轮询结束
      }
      if (res?.status === 'error') {
        message.error(res?.lastError || '证书签发失败');
      } else {
        message.success('证书签发成功');
        refresh(); // 同步刷新下方证书列表
      }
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
      ? (acmeState.message || 'ACME 服务未配置或不可达（writable=false）')
      : '');
  const acmeDisabled = acmeLoading || !!acmeAlertMessage || acmeAction !== '';
  const acmePreviewDomains = buildAcmeDomains(acmeDomainInput);
  // 第二步 / 第三步以已保存状态的 dnsProvider 为准（后端未返回时回退表单选择）。
  const acmeIsCloudflare = (acmeState?.dnsProvider || acmeDnsProvider) === 'cloudflare';
  const acmeCnameVerified = !!acmeState?.cnameVerified;
  const acmeNsVerified = !!acmeState?.nsVerified;
  // cloudflare 仅 CNAME 验证通过即放行下一步；self 需 CNAME + NS 双验证。
  const acmeVerified = acmeIsCloudflare ? acmeCnameVerified : (acmeCnameVerified && acmeNsVerified);
  const acmeIssuing = acmeAction === 'issue'; // POST 进行中或轮询活跃；停止/超时/出错即清除，避免 Spin 空转
  const acmeDnsRecords = acmeState?.dnsRecords || [];
  const acmeCertStatus = getValidityStatus(acmeState?.lastCert?.notAfter);
  const acmeDnsColumns = [
    {
      title: '主机记录',
      dataIndex: 'host',
      key: 'host',
      render: (value: string) => (
        <Typography.Text code copyable={value ? { text: value } : false}>{value || '-'}</Typography.Text>
      ),
    },
    {
      title: '类型',
      dataIndex: 'type',
      key: 'type',
      width: 90,
      render: (value: string) => <Tag color={ACME_DNS_TYPE_COLORS[value] || undefined}>{value || '-'}</Tag>,
    },
    {
      title: '记录值',
      dataIndex: 'value',
      key: 'value',
      render: (value: string) => (
        <Typography.Text code copyable={value ? { text: value } : false}>{value || '-'}</Typography.Text>
      ),
    },
    {
      title: '用途',
      dataIndex: 'purpose',
      key: 'purpose',
      render: (value: string) => value || '-',
    },
  ];

  // 第二步 / 第三步状态区共用的 dnsProvider / auto / autoListen 状态 Tag。
  const acmeAutoStatusTags = (
    <>
      <Tag color={acmeIsCloudflare ? 'blue' : undefined}>
        {acmeIsCloudflare ? 'DNS 验证：Cloudflare 代签发' : 'DNS 验证：自建 DNS 服务'}
      </Tag>
      {acmeState?.enabled ? <Tag color="green">自动续期：开</Tag> : <Tag>自动续期：关</Tag>}
      {acmeAutoListen ? <Tag color="green">自动监听域名：开</Tag> : <Tag>自动监听域名：关</Tag>}
    </>
  );

  useEffect(() => {
    run();
    runAcmeState();
    return () => stopAcmePolling(); // 卸载时停止签发轮询
  }, []);

  const onEditDrawer = (tlsCertificate: TlsCertificate) => {
    setCurrentTlsCertificate(tlsCertificate);
    setDrawerTab('upload'); // 编辑仅针对手工上传的证书内容
    setOpenDrawer(true);
  };

  // 「创建证书」下拉菜单入口：upload 上传证书 / issue 签发证书；签发入口重置向导到第一步（填写域名）。
  const onShowDrawer = (mode: 'upload' | 'issue') => {
    setCurrentTlsCertificate(null);
    setDrawerTab(mode);
    if (mode === 'issue') {
      setAcmeStep(0);
    }
    setOpenDrawer(true);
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

  // 「签发」tab 内容：ACME 三步向导（填写域名 → 解析 DNS → 签发），复用页面级 ACME state/handlers。
  // 第一步点击「生成代签记录」（footer）调 handleAcmeSetup，第二步表格展示后端自动生成的代签记录。
  const acmeWizard = (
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
          <div style={{ marginTop: 12, display: 'flex', alignItems: 'center', gap: 8 }}>
            <span style={{ fontSize: 13, color: '#1f2733' }}>DNS 验证方式</span>
            <Select
              size="small"
              style={{ width: 220 }}
              value={acmeDnsProvider}
              onChange={(value: AcmeDnsProvider) => setAcmeDnsProvider(value)}
              disabled={acmeDisabled}
              options={ACME_DNS_PROVIDER_OPTIONS}
            />
          </div>
          {acmeDnsProvider === 'cloudflare' ? (
            <>
              <div style={{ marginTop: 12 }}>
                <div style={ACME_LABEL_STYLE}>CF 托管域名（zone）</div>
                <Input
                  value={acmeCfProxyDomain}
                  onChange={(e) => setAcmeCfProxyDomain(e.target.value)}
                  disabled={acmeDisabled}
                  placeholder="sunglowsec.cn"
                  style={{ maxWidth: 420 }}
                />
                <div style={{ fontSize: 12, color: '#8a94a6', marginTop: 6 }}>
                  托管在 Cloudflare 的 zone；系统自动生成随机挑战子域名，隔离共用该 zone 的多系统，TXT 自动写入 CF
                  {acmeState?.cfProxyDomain ? `；当前挑战子域：${acmeState.cfProxyDomain}` : ''}
                </div>
              </div>
              <div style={{ marginTop: 12 }}>
                <div style={ACME_LABEL_STYLE}>CF API Token</div>
                <Input.Password
                  value={acmeCfApiToken}
                  onChange={(e) => setAcmeCfApiToken(e.target.value)}
                  disabled={acmeDisabled}
                  placeholder="需具备 Zone.DNS 编辑权限的 API Token"
                  autoComplete="new-password"
                  style={{ maxWidth: 420 }}
                />
                {acmeState?.cfTokenConfigured && (
                  <div style={{ fontSize: 12, color: '#8a94a6', marginTop: 6 }}>已配置，留空保持不变</div>
                )}
              </div>
            </>
          ) : (
            <>
              <div style={{ marginTop: 12 }}>
                <div style={ACME_LABEL_STYLE}>委托子域（可选）</div>
                <Input
                  value={acmeDelegationZone}
                  onChange={(e) => setAcmeDelegationZone(e.target.value)}
                  disabled={acmeDisabled}
                  placeholder="acme.sunglowsec.com"
                  style={{ maxWidth: 420 }}
                />
                <div style={{ fontSize: 12, color: '#8a94a6', marginTop: 6 }}>
                  ACME 校验专用子域：将 NS 委托到该子域，由网关自动应答 DNS-01 校验
                </div>
              </div>
              <div style={{ marginTop: 12 }}>
                <div style={ACME_LABEL_STYLE}>网关公网 IP（可选）</div>
                <Input
                  value={acmePublicIp}
                  onChange={(e) => setAcmePublicIp(e.target.value)}
                  disabled={acmeDisabled}
                  placeholder="用于 glue A 记录，如 47.100.1.1"
                  style={{ maxWidth: 420 }}
                />
              </div>
            </>
          )}
        </div>
      )}
      {acmeStep === 1 && (
        <div>
          <Alert
            type="info"
            showIcon
            style={{ marginBottom: 12 }}
            message={acmeIsCloudflare
              ? '只需在域名 DNS 服务商添加下列 CNAME，将 DNS-01 挑战委托到 Cloudflare 托管域名；TXT 由系统自动写入 CF，一次配置续期复用'
              : '到域名 DNS 服务商（新网）添加以下三条记录：NS 委托+glue A+ CNAME；一次配置续期复用；完成后点击验证'}
          />
          <Table
            size="small"
            pagination={false}
            columns={acmeDnsColumns}
            dataSource={acmeDnsRecords}
            rowKey={(record, index) => `${record.host}|${record.type}|${index}`}
            style={{ marginBottom: 12 }}
          />
          <Space wrap size={[8, 4]}>
            <span style={{ fontSize: 13, color: '#1f2733' }}>验证状态：</span>
            {acmeCnameVerified ? <Tag color="green">CNAME：已验证</Tag> : <Tag color="orange">CNAME：待验证</Tag>}
            {!acmeIsCloudflare && (acmeNsVerified ? <Tag color="green">NS 委托：已验证</Tag> : <Tag color="orange">NS 委托：待验证</Tag>)}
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
            {acmeIssuing && (
              <Space style={{ marginBottom: 8 }}>
                <Spin size="small" />
                <span style={{ fontSize: 13, color: '#8a94a6' }}>签发中…（每 3 秒自动查询，最长等待 180 秒）</span>
              </Space>
            )}
            {acmeState?.status === 'error' && (
              <Alert
                type="error"
                showIcon
                style={{ marginBottom: 8 }}
                message="证书签发失败"
                description={acmeState.lastError || '未知错误，请重试'}
              />
            )}
            {acmeIssueTimeout && (
              <Alert
                type="warning"
                showIcon
                style={{ marginBottom: 8 }}
                message="签发超时"
                description="180 秒内未返回结果，后端可能仍在处理；可点击右上角刷新按钮查看最新状态，或稍后重试。"
              />
            )}
            <div style={ACME_SECTION_STYLE}>最近证书</div>
            {acmeState?.lastCert ? (
              <Space wrap size={[8, 4]}>
                <span>到期时间：{formatDateTime(acmeState.lastCert.notAfter)}</span>
                {acmeCertStatus && <Tag color={acmeCertStatus.color}>{acmeCertStatus.label}</Tag>}
                <Tag>颁发者：{acmeState.lastCert.issuer || '-'}</Tag>
                {(acmeState.lastCert.domains || []).map((d) => <Tag key={d} color="blue">{d}</Tag>)}
              </Space>
            ) : (
              <span style={{ color: '#8a94a6' }}>{acmeIssuing ? '正在签发，请稍候…' : '尚未签发证书，点击「立即签发」开始'}</span>
            )}
          </div>
        </div>
      )}
    </Spin>
  );

  // Drawer footer：上传（含编辑）= 取消/确定；签发 = 随向导步骤变化（上一步/生成代签记录/验证解析/下一步/立即签发）。
  const isIssueMode = !currentTlsCertificate && drawerTab === 'issue';
  const drawerFooter = (
    <div style={{ display: 'flex', justifyContent: 'flex-end' }}>
      <Space>
        <Button onClick={handleDrawerCancel}>{t('misc.cancel')}</Button>
        {isIssueMode ? (
          <>
            {acmeStep > 0 && (
              <Button disabled={acmeDisabled} onClick={() => setAcmeStep(acmeStep - 1)}>上一步</Button>
            )}
            {acmeStep === 0 && (
              <Button type="primary" loading={acmeAction === 'setup'} disabled={acmeDisabled} onClick={handleAcmeSetup}>
                生成代签记录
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
          </>
        ) : (
          <Button type="primary" onClick={handleDrawerOK}>
            {t('misc.confirm')}
          </Button>
        )}
      </Space>
    </div>
  );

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
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8, flexWrap: 'wrap' }}>
          <Typography.Text type="secondary" style={{ fontSize: 12 }}>
            支持上传已有证书，或 ACME 自动签发（Let's Encrypt）：填写域名后自动生成代签 DNS 记录
          </Typography.Text>
          <Space>
            <Dropdown
              menu={{
                items: [
                  { key: 'upload', label: '上传证书' },
                  { key: 'issue', label: '签发证书' },
                ],
                onClick: ({ key }) => onShowDrawer(key as 'upload' | 'issue'),
              }}
            >
              <Button type="primary">
                {t('tlsCertificate.createTlsCertificate')} <DownOutlined />
              </Button>
            </Dropdown>
            <Button
              shape="circle"
              icon={<RedoOutlined />}
              onClick={refresh}
              aria-label={t('misc.refresh', '刷新')}
              title={t('misc.refresh', '刷新')}
            />
          </Space>
        </div>
      </Form>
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
        title={currentTlsCertificate
          ? t('tlsCertificate.editTlsCertificate')
          : (drawerTab === 'issue' ? '签发证书（ACME 自动签发）' : t('tlsCertificate.createTlsCertificate'))}
        placement="right"
        width={720}
        onClose={handleDrawerCancel}
        open={openDrawer}
        footer={drawerFooter}
      >
        {currentTlsCertificate ? (
          <TlsCertificateForm ref={formRef} value={currentTlsCertificate} />
        ) : (
          <Tabs
            activeKey={drawerTab}
            onChange={(key) => setDrawerTab(key as 'upload' | 'issue')}
            items={[
              {
                key: 'upload',
                label: '上传',
                children: <TlsCertificateForm ref={formRef} value={currentTlsCertificate} />,
              },
              {
                key: 'issue',
                label: '签发',
                children: (
                  <div>
                    <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8, marginBottom: 12 }}>
                      <span style={{ fontSize: 12, color: '#8a94a6' }}>
                        三步完成自动签发：填写域名 → 解析 DNS（自动生成代签记录）→ 签发并开启自动续期
                      </span>
                      <Button
                        shape="circle"
                        size="small"
                        icon={<RedoOutlined />}
                        onClick={refreshAcmeState}
                        disabled={acmeLoading}
                        aria-label="刷新 ACME 状态"
                        title="刷新 ACME 状态"
                      />
                    </div>
                    {acmeWizard}
                  </div>
                ),
              },
            ]}
          />
        )}
      </Drawer>
    </PageContainer>
  );
};

export default TlsCertificateList;
