/* eslint-disable */
// @ts-nocheck
import IconAction, { IconConfirmAction } from '@/components/IconAction';
import SectionCard from '@/components/SectionCard';
import { DRAWER_W, FILTER_PAD, MODAL_W } from '@/components/tokens';
import FilterTable from '@/components/FilterTable';
import { TlsCertificate, TlsCertificateResponse } from '@/interfaces/tls-certificate';
import { addTlsCertificate, deleteTlsCertificate, getCertContent, getGatewayDomains, getTlsCertificates, updateTlsCertificate } from '@/services';
import { AcmeCaOption, AcmeJob, AcmeState, deleteAcmeJob, getAcmeJobs, getAcmeState, issueAcme, refreshAcmeDns, setAcmeAuto, setAcmeAutoIssue, setupAcme, verifyAcmeDns } from '@/services/acme';
import { DeleteOutlined, DownOutlined, EditOutlined, ExclamationCircleOutlined, EyeOutlined, RedoOutlined, SearchOutlined } from '@ant-design/icons';
import { PageContainer } from '@ant-design/pro-components';
import { useRequest } from 'ahooks';
import { Alert, AutoComplete, Button, Collapse, Descriptions, Drawer, Dropdown, Empty, Input, Modal, Select, Space, Spin, Steps, Switch, Table, Tabs, Tag, Tooltip, Typography, message } from 'antd';
import dayjs from 'dayjs';
import React, { useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation, Trans } from 'react-i18next';
import TlsCertificateForm from './components/TlsCertificateForm';

const DATE_TIME_FORMAT = 'YYYY-MM-DD HH:mm';

const formatDateTime = (value?: string | number) => {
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

// ---- ACME 自动签发（Let's Encrypt）四步向导：常量与工具 ----
const DEFAULT_ACME_DOMAIN = '*.sunglowsec.com';

// 异步签发轮询：每 3s 查询一次 GET，至 status=ok/error，超时 180s。
const ACME_POLL_INTERVAL_MS = 3000;
const ACME_POLL_TIMEOUT_MS = 180000;

// 签发任务轮询：每 60s 查询一次 GET /jobs；签发后 / 手动刷新时立即刷新；任务合并进统一证书列表展示（无独立任务表）。
const ACME_JOBS_POLL_INTERVAL_MS = 60000;

// 签发任务状态 Tag：pending/issuing 蓝（签发中）/ ok 绿 / error 红。
const ACME_JOB_STATUS_TAGS: Record<string, { color: string; label: string }> = {
  idle: { color: 'default', label: '未签发' },
  pending: { color: 'blue', label: '签发中' },
  issuing: { color: 'blue', label: '签发中' },
  ok: { color: 'green', label: '成功' },
  error: { color: 'red', label: '失败' },
};

// DNS 验证固定 Worker 代签（DCV），只读展示（self / cloudflare 已移除）。
const ACME_DNS_TAG_LABEL = 'DNS 验证：Worker 代签（DCV）';

// DNS 记录类型 Tag 颜色：NS 委托 / glue A / CNAME。
const ACME_DNS_TYPE_COLORS: Record<string, string> = { NS: 'purple', A: 'geekblue', CNAME: 'cyan' };

// CA 机构回落选项：后端 GET 未返回 caOptions 时使用（兼容旧后端）；有返回时以 state.caOptions 为准。
const ACME_CA_OPTIONS: AcmeCaOption[] = [
  { value: 'letsencrypt', label: "生产（Let's Encrypt）" },
  { value: 'letsencrypt_staging', label: '测试（Staging）' },
];

const ACME_STEPS = [
  { title: 'CA 与类型' },
  { title: '域名' },
  { title: '解析 DNS' },
  { title: '签发' },
];

// 证书密钥类型选项：随 setup 提交 keyType；当前后端固定 RSA-2048 签发（AcmeClientService.KEY_SIZE=2048），其它类型待后端支持。
const ACME_KEY_TYPE_OPTIONS = [
  { value: 'RSA-2048', label: 'RSA-2048' },
  { value: 'RSA-4096', label: 'RSA-4096' },
  { value: 'ECC-P256', label: 'ECC-P256' },
  { value: 'ECC-P384', label: 'ECC-P384' },
];
const DEFAULT_ACME_KEY_TYPE = 'RSA-2048';
const ACME_BACKEND_KEY_TYPE = 'RSA-2048';

// 标题/辅助文字色走主题变量（峰巢对齐 §3.9：弃硬编码 #1f2733/#8a94a6）
const ACME_LABEL_STYLE = { fontSize: 13, color: 'var(--hg-text)', marginBottom: 6 };
const ACME_SECTION_STYLE = { fontSize: 13, fontWeight: 600, color: 'var(--hg-text)', marginBottom: 8 };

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

// 由后端状态推导当前步：未 setup→0；已 setup 但 CNAME 未验证→2（解析 DNS）；验证完成→3（签发）。
// 仅支持 Worker 代签（DCV）：只需 CNAME 验证（NS 委托不再需要）。
const acmeStepFromState = (res: AcmeState | null): number => {
  if (!res || !res.configured) {
    return 0;
  }
  if (!res.cnameVerified) {
    return 2;
  }
  return 3;
};

// ACME 任务补行名称：优先签发成功生成的证书名；否则 acme-<主域名>（泛域名取主域名），无域名时回落任务 ID。
const getAcmeJobRowName = (job: AcmeJob): string => {
  if (job.certName) {
    return job.certName;
  }
  const domains = Array.isArray(job.domains) ? job.domains : [];
  const apex = domains.find((d) => !d.startsWith('*.')) || (domains[0] || '').replace(/^\*\./, '');
  return apex ? `acme-${apex}` : `acme-${job.id}`;
};

// 两个域名列表是否一致（忽略顺序）：用于把签发中任务关联到已有证书行（续期场景）。
const isSameDomainSet = (a: string[], b: string[]): boolean => {
  if (!Array.isArray(a) || !Array.isArray(b) || a.length === 0 || a.length !== b.length) {
    return false;
  }
  return [...a].sort().join('|') === [...b].sort().join('|');
};

// 证书域名：列表请求成功后 domains 已被 join 为 ', ' 分隔字符串，这里还原为数组供任务匹配。
const getCertDomainList = (cert: TlsCertificate): string[] => (
  Array.isArray(cert.domains)
    ? cert.domains
    : String(cert.domains || '').split(',').map((s) => s.trim()).filter(Boolean)
);

// 统一证书列表筛选选项：状态按行状态标签归类（签发中优先，含续期中的证书行）；来源按 kind 区分上传/自动签发。
const CERT_STATUS_FILTER_OPTIONS = [
  { value: '', label: '全部' },
  { value: '有效', label: '有效' },
  { value: '即将过期', label: '即将过期' },
  { value: '已过期', label: '已过期' },
  { value: '签发中', label: '签发中' },
  { value: '失败', label: '失败' },
  { value: '已签发', label: '已签发' },
];
const CERT_SOURCE_FILTER_OPTIONS = [
  { value: '', label: '全部' },
  { value: '上传', label: '上传' },
  { value: '自动签发', label: '自动签发' },
];

const TlsCertificateList: React.FC = () => {
  const { t } = useTranslation();

  const formRef = useRef(null);
  const [dataSource, setDataSource] = useState<TlsCertificate[]>([]);
  const [currentTlsCertificate, setCurrentTlsCertificate] = useState<TlsCertificate | null>();
  const [openDrawer, setOpenDrawer] = useState(false);
  // 创建 Drawer 的当前 tab：upload 上传证书 / issue 签发证书（ACME 向导），由「创建证书」下拉菜单决定。
  const [drawerTab, setDrawerTab] = useState<'upload' | 'issue'>('upload');
  const [openModal, setOpenModal] = useState(false);
  const [confirmLoading, setConfirmLoading] = useState(false);
  // 上传证书 Drawer 保存 loading（峰巢对齐 §3.9：OK 补 loading）
  const [drawerSubmitting, setDrawerSubmitting] = useState(false);
  // 统一证书列表展开行：签发中行自动展开显示代签解析引导；手动展开/收起由用户控制。
  const [expandedRowKeys, setExpandedRowKeys] = useState<React.Key[]>([]);
  const knownIssuingKeys = useRef<string[]>([]); // 已自动展开过的签发中行 key，避免轮询刷新时重复强制展开
  // 「查看」详情弹窗当前行（证书行或任务行）：展示元信息 + 代签解析记录（可复制）。
  const [detailRecord, setDetailRecord] = useState<any>(null);
  // 详情弹窗「证书文件」：仅有效/已签发证书懒加载 GET content；cert PEM 可折叠复制，key 默认折叠（敏感）。
  const [certContent, setCertContent] = useState<{ cert: string; key: string } | null>(null);
  const [certContentLoading, setCertContentLoading] = useState(false);
  const [certContentError, setCertContentError] = useState('');
  // 统一证书列表筛选：仅影响表格展示行；详情/编辑/删除/展开/签发向导仍基于原始 mergedCertRows 与 record 数据。
  const [keyword, setKeyword] = useState('');
  const [statusFilter, setStatusFilter] = useState('');
  const [sourceFilter, setSourceFilter] = useState('');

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

  // ---- 签发任务：GET /jobs 每 60s 轮询，合并进统一证书列表；出错即停（pollingErrorRetryCount=0），避免拦截器每 60s 重复弹窗，手动刷新可恢复 ----
  const [acmeJobs, setAcmeJobs] = useState<AcmeJob[]>([]);
  const {
    run: runAcmeJobs,
    refresh: refreshAcmeJobs,
  } = useRequest(getAcmeJobs, {
    manual: true,
    pollingInterval: ACME_JOBS_POLL_INTERVAL_MS,
    pollingWhenHidden: false,
    pollingErrorRetryCount: 0,
    onSuccess: (res: AcmeJob[]) => setAcmeJobs(Array.isArray(res) ? res : []),
    onError: () => { /* 错误已由 request 拦截器统一弹窗提示；出错停止轮询，点击刷新可重试 */ },
  });

  // ---- ACME 自动签发（Let's Encrypt）四步向导：后端契约见 services/acme.ts（原生 ACME，零第三方） ----
  const [acmeStep, setAcmeStep] = useState(0);
  const [acmeDomainInput, setAcmeDomainInput] = useState(DEFAULT_ACME_DOMAIN);
  // 域名候选：来自域名管理（/v1/domains），供第二步 AutoComplete 选择；亦可自由填写。
  const [acmeDomainOptions, setAcmeDomainOptions] = useState<string[]>([]);
  const [acmeCa, setAcmeCa] = useState('letsencrypt'); // 本次签发所选 CA 机构：回填已保存 CA，缺省 letsencrypt（每次签发仅单个机构）
  const [acmeKeyType, setAcmeKeyType] = useState(DEFAULT_ACME_KEY_TYPE); // 证书密钥类型：随 setup 提交 keyType（后端当前固定 RSA-2048）
  const [acmeEabKid, setAcmeEabKid] = useState(''); // EAB Key ID（requiresEab=true 的机构；留空省略，后端保留已配置值）
  const [acmeEabHmac, setAcmeEabHmac] = useState(''); // EAB HMAC Key（同上；后端不回显）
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
        refreshAcmeJobs(); // 同步刷新签发任务（合并进证书列表）
        return;
      }
      if (res?.status === 'error') {
        stopAcmePolling();
        setAcmeAction('');
        message.error(res?.lastError || '证书签发失败');
        refreshAcmeJobs(); // 同步刷新签发任务（任务置为失败，合并进证书列表）
        return;
      }
      if (Date.now() >= deadline) {
        stopAcmePolling();
        setAcmeAction('');
        setAcmeIssueTimeout(true);
        refreshAcmeJobs(); // 超时也刷新签发任务，展示后端最新进度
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
      // 仅首次加载回填域名输入与 CA 选择，避免后续刷新覆盖用户正在编辑的内容（DCV Worker 配置仍在系统设置）
      if (!acmeFormSynced.current) {
        acmeFormSynced.current = true;
        if (res?.domains && res.domains.length > 0) {
          setAcmeDomainInput(res.domains.find((d) => d.startsWith('*.')) || res.domains[0]);
        }
        setAcmeCa(res?.ca || 'letsencrypt');
        if (res?.keyType) {
          setAcmeKeyType(res.keyType); // 后端返回 keyType 时回填（当前后端未实现，预留）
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

  // CA 机构选项：优先后端 caOptions（label 用后端展示名）；未返回时回落内置生产/测试两项（兼容旧后端）。
  const acmeCaOptions = (acmeState?.caOptions && acmeState.caOptions.length > 0) ? acmeState.caOptions : ACME_CA_OPTIONS;
  // 所选 CA 是否需 EAB：优先 caOptions 中所选项的 requiresEab；选项缺失时回落状态级 caRequiresEab（仅与已保存 CA 一致时）。
  const acmeSelectedCaOption = acmeCaOptions.find((opt) => opt.value === acmeCa);
  const acmeSelectedRequiresEab = acmeSelectedCaOption
    ? !!acmeSelectedCaOption.requiresEab
    : !!(acmeState?.caRequiresEab && acmeState?.ca === acmeCa);

  // 第三步解析值始终由 DCV 生成：进入该步时从 Worker /v1/lookup 回读委托子域刷新 dnsRecords。
  const handleAcmeRefreshDns = async (silent?: boolean) => {
    setAcmeAction('refresh');
    try {
      const res = await refreshAcmeDns();
      applyAcmeState(res);
      if (!silent) {
        message.success('已从 DCV 刷新代签解析记录');
      }
    } catch (e) { /* 错误已由 request 拦截器统一弹窗提示 */ }
    setAcmeAction('');
  };

  const handleAcmeSetup = async () => {
    const domains = buildAcmeDomains(acmeDomainInput);
    if (domains.length === 0) {
      message.error('请输入域名（如 *.sunglowsec.com）');
      return;
    }
    if (acmeState?.dcvWorkerConfigured === false) {
      message.error('请先在「系统设置 → 证书签发」配置 DCV 共享密钥');
      return;
    }
    // CA 签发时选定（必填单值，缺省 letsencrypt）；EAB 机构按需提交凭据，留空省略（后端保留已配置值）
    const ca = acmeCa || 'letsencrypt';
    const eabKid = acmeEabKid.trim();
    const eabHmac = acmeEabHmac.trim();
    if (acmeSelectedRequiresEab && !acmeState?.eabConfigured && (!eabKid || !eabHmac)) {
      message.error('该机构需 External Account Binding，请输入 EAB Key ID 与 EAB HMAC Key');
      return;
    }
    setAcmeAction('setup');
    try {
      // 提交 domains + ca（每次签发选定一个 CA）+ dnsProvider:'worker'（仅支持 DCV）；Worker URL / 共享密钥仍在「系统设置 → 证书签发」维护
      const res = await setupAcme({
        domains,
        ca,
        keyType: acmeKeyType || DEFAULT_ACME_KEY_TYPE, // 密钥类型随 setup 提交；后端当前忽略（固定 RSA-2048），支持后自动生效
        dnsProvider: 'worker',
        ...(acmeSelectedRequiresEab
          ? {
            ...(eabKid ? { eabKid } : {}), // 已配置时留空保持不变（留空字段省略不提交）
            ...(eabHmac ? { eabHmac } : {}),
          }
          : {}),
      });
      applyAcmeState(res);
      setAcmeEabKid(''); // EAB 凭据不回显：保存成功后清空输入
      setAcmeEabHmac('');
      setAcmeStep(2); // 保存成功进入第三步：解析 DNS（展示后端自动生成的代签记录）
      await handleAcmeRefreshDns(true); // 第三步解析值从 DCV 回读（服务端生成的随机子域）
      message.success('域名已保存，请按 CNAME 记录完成 DNS 解析');
    } catch (e) { /* 错误已由 request 拦截器统一弹窗提示 */ }
    setAcmeAction('');
  };

  const handleAcmeVerify = async () => {
    setAcmeAction('verify');
    try {
      const res = await verifyAcmeDns();
      applyAcmeState(res);
      // 仅 Worker 代签（DCV）：只校验 CNAME（TXT 由 DCV Worker 自动应答），nsVerified 忽略
      if (res?.cnameVerified) {
        message.success('CNAME 验证已通过');
      } else {
        message.error('CNAME 验证未通过，请确认 DNS 记录已添加并生效');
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
      refreshAcmeJobs(); // 签发已提交：立即刷新签发任务（合并进证书列表）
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
  // DNS 验证固定 Worker 代签（DCV），只读 Tag 展示（Worker URL / 共享密钥在「系统设置 → 证书签发」维护；CA 由向导每次签发选定）。
  const acmeCnameVerified = !!acmeState?.cnameVerified;
  // 仅 Worker 代签（DCV）：CNAME 验证通过即放行下一步。
  const acmeVerified = acmeCnameVerified;
  // DNS 验证通过后自动签发：后端缺省 true（未返回视为开）。
  const acmeAutoIssue = acmeState?.autoIssue !== false;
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
  ];

  // 代签解析记录表：第一步「代签解析记录」面板与第二步共用；主机记录/记录值均为 Typography.Text copyable，可随时复制到 DNS 服务商。
  const acmeDnsRecordsTable = (
    <Table
      size="middle"
      pagination={false}
      columns={acmeDnsColumns}
      dataSource={acmeDnsRecords}
      rowKey={(record, index) => `${record.host}|${record.type}|${index}`}
      locale={{ emptyText: <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="暂无代签解析记录" className="hg-empty-list" /> }}
    />
  );

  // 第三步 / 第四步状态区共用的 DNS 验证（固定 Worker 代签）/ auto / autoListen 状态 Tag。
  const acmeAutoStatusTags = (
    <>
      <Tag color="purple">{ACME_DNS_TAG_LABEL}</Tag>
      {acmeState?.enabled ? <Tag color="green">自动续期：开</Tag> : <Tag>自动续期：关</Tag>}
      {acmeAutoListen ? <Tag color="green">自动监听域名：开</Tag> : <Tag>自动监听域名：关</Tag>}
    </>
  );

  useEffect(() => {
    run();
    runAcmeState();
    runAcmeJobs(); // 签发任务：首次加载 + 每 60s 轮询，合并进证书列表（useRequest 卸载时自动停止）
    // 加载域名管理列表供签发向导第二步选择（失败静默，仍可自由填写）。
    getGatewayDomains()
      .then((list) => setAcmeDomainOptions((list || []).map((d) => d.name).filter(Boolean)))
      .catch(() => setAcmeDomainOptions([]));
    return () => stopAcmePolling(); // 卸载时停止签发轮询
  }, []);

  const onEditDrawer = (tlsCertificate: TlsCertificate) => {
    setCurrentTlsCertificate(tlsCertificate);
    setDrawerTab('upload'); // 编辑仅针对手工上传的证书内容
    setOpenDrawer(true);
  };

  // 「创建证书」下拉菜单入口：upload 上传证书 / issue 签发证书；签发入口重置向导到第一步（域名与 CA）。
  const onShowDrawer = (mode: 'upload' | 'issue') => {
    setCurrentTlsCertificate(null);
    setDrawerTab(mode);
    if (mode === 'issue') {
      setAcmeStep(0);
      // 每次签发重置：回填已保存 CA（缺省 letsencrypt）与密钥类型，清空 EAB 输入
      setAcmeCa(acmeState?.ca || 'letsencrypt');
      setAcmeKeyType(acmeState?.keyType || DEFAULT_ACME_KEY_TYPE);
      setAcmeEabKid('');
      setAcmeEabHmac('');
    }
    setOpenDrawer(true);
  };

  // ACME 行「编辑」：打开创建证书抽屉的签发 tab 并续走向导（不重置到第 0 步）：
  // 域名（优先泛域名，含 *. 则保留）/CA/密钥类型按任务回填；步骤按当前 ACME 状态推导：
  // CNAME 已验证→3（签发）；已生成代签记录→2（解析 DNS）；否则→1（域名）。
  const openIssueResume = (job: AcmeJob) => {
    setCurrentTlsCertificate(null);
    setDrawerTab('issue');
    const domains = Array.isArray(job.domains) ? job.domains : [];
    setAcmeDomainInput(domains.find((d) => d.startsWith('*.')) || domains[0] || DEFAULT_ACME_DOMAIN);
    setAcmeCa(job.ca || acmeState?.ca || 'letsencrypt');
    setAcmeKeyType(job.keyType || acmeState?.keyType || DEFAULT_ACME_KEY_TYPE);
    setAcmeEabKid('');
    setAcmeEabHmac('');
    setAcmeIssueTimeout(false);
    const resumeStep = acmeState?.cnameVerified ? 3 : ((acmeState?.dnsRecords || []).length > 0 ? 2 : 1);
    setAcmeStep(resumeStep);
    if (resumeStep === 2) {
      handleAcmeRefreshDns(true); // 续走进入第三步时同样从 DCV 回读解析值
    }
    setOpenDrawer(true);
  };

  const handleDrawerOK = async () => {
    setDrawerSubmitting(true);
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
    } finally {
      setDrawerSubmitting(false);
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

  // ACME 行删除确认文案：证书行提示删除证书文件；纯任务行按状态提示（签发中/失败/已签发记录）。
  const getAcmeRowDeleteConfirm = (record: any): { title: string; description: string } => {
    if (record.cert) {
      return {
        title: `确定删除证书 ${record.name} 吗？`,
        description: '将删除该已签发证书及其签发记录，删除后不可恢复。',
      };
    }
    if (record.kind === 'issuing' || record.kind === 'pending') {
      return { title: '确定删除该签发任务吗？', description: '任务正在签发中，删除后不可恢复。' };
    }
    if (record.kind === 'error') {
      return { title: '确定删除该失败任务吗？', description: '删除后不可恢复。' };
    }
    return { title: '确定删除该签发记录吗？', description: '删除后不可恢复。' };
  };

  // ACME 行删除：对应真实证书（certName 在证书列表）→ deleteTlsCertificate(certName)，并尽力清理关联 ok 任务，
  // 避免刷新后出现无证书的「已签发」补行；仅任务行 → deleteAcmeJob(id)。成功后刷新证书 + 任务。
  // 上传证书仍走原确认弹窗（handleModalOk），编辑入口不变。
  const handleDeleteAcmeRow = async (record: any) => {
    const job = record.job || record.issuingJob || record.okJob;
    const certName = (record.cert && record.cert.name) || (job && job.certName);
    const hasCert = !!certName && dataSource.some((c) => c.name === certName);
    try {
      if (hasCert) {
        await deleteTlsCertificate(certName);
        const relatedJob = record.okJob || record.job;
        if (relatedJob) {
          try {
            await deleteAcmeJob(relatedJob.id);
          } catch (e) { /* 任务清理失败不阻断证书删除；错误已由 request 拦截器统一弹窗提示 */ }
        }
      } else if (job) {
        await deleteAcmeJob(job.id);
      } else {
        return;
      }
    } catch (e) {
      return; // 错误已由 request 拦截器统一弹窗提示
    }
    message.success('删除成功');
    refresh();
    refreshAcmeJobs();
  };

  // 「查看」：打开证书/任务详情弹窗（元信息 + 代签解析记录，可复制）。
  const onShowDetail = (record: any) => setDetailRecord(record);

  // ---- 统一证书列表：上传证书 + ACME 签发任务合并为一张表（不再单独展示「签发任务」表） ----
  // pending/issuing/error 任务补行（名称 acme-<主域名>，状态 签发中/失败；CA/类型/创建时间来自任务，更新时间见「查看」详情）；
  // ok 任务按 certName 与证书列表去重（证书行标「已签发」），证书不在列表时才补行；同名任务仅保留最新一条。
  const mergedCertRows = (() => {
    const certNames = dataSource.map((c) => c.name);
    const jobTime = (j: AcmeJob) => {
      const v = j.updatedAt || j.createdAt;
      return v ? (dayjs(v).valueOf() || 0) : 0;
    };
    const sortedJobs = [...acmeJobs].sort((a, b) => jobTime(b) - jobTime(a));
    const rows: any[] = [];
    dataSource.forEach((cert) => {
      const okJob = acmeJobs.find((j) => j.status === 'ok' && j.certName === cert.name);
      // 仅「续期」任务（certName 指向该证书）挂到证书行；pending/新签发（certName 为空）始终独立「签发中」行，
      // 即使已有同域名上传证书，也保证关闭向导后列表能看到本次签发请求。
      const issuingJob = acmeJobs.find((j) => (j.status === 'issuing' || j.status === 'pending')
        && j.certName && j.certName === cert.name);
      rows.push({
        key: `cert:${cert.name}`,
        kind: okJob ? 'acme-ok' : 'upload',
        name: cert.name,
        domains: getCertDomainList(cert).join(', '),
        validityStart: cert.validityStart,
        validityEnd: cert.validityEnd,
        cert,
        issuingJob,
        okJob,
      });
    });
    // 已关联到证书行的签发中（pending/issuing）任务（续期）不再补行，避免同一任务出现两行
    const attachedIssuingIds = rows.filter((r) => r.issuingJob).map((r) => r.issuingJob.id);
    const usedJobNames: Record<string, boolean> = {};
    sortedJobs.forEach((job) => {
      if (job.status !== 'pending' && job.status !== 'issuing' && job.status !== 'error' && job.status !== 'ok') {
        return;
      }
      if ((job.status === 'issuing' || job.status === 'pending') && attachedIssuingIds.indexOf(job.id) !== -1) {
        return;
      }
      const rowName = getAcmeJobRowName(job);
      if (job.status === 'ok' && job.certName && certNames.indexOf(job.certName) !== -1) {
        return; // 证书行已存在，不重复添加
      }
      if (certNames.indexOf(rowName) !== -1) {
        return; // 与证书行同名不重复（签发中任务已关联到证书行）
      }
      if (usedJobNames[rowName]) {
        return; // 同名任务仅保留最新一条，避免历史任务刷屏
      }
      usedJobNames[rowName] = true;
      rows.push({
        key: `job:${job.id}`,
        kind: job.status === 'ok' ? 'acme-ok' : job.status,
        name: rowName,
        domains: Array.isArray(job.domains) ? job.domains.join(', ') : '',
        job,
      });
    });
    return rows;
  })();

  // 取签发中任务对应的代签解析记录：按任务域名匹配 state.dnsRecords（主机记录归属任务域名之一）。
  const getJobDnsRecords = (job?: AcmeJob) => {
    // 已签发任务优先使用签发时固化的代签值快照（每个签发证书的代签 DNS 值固定）。
    const snap = (job as any)?.dcvSubdomains;
    if (snap && typeof snap === 'object') {
      const ds = (job?.domains || []).map((d) => (d.startsWith('*.') ? d.slice(2) : d));
      const keys = Object.keys(snap).filter((p) => ds.some((d) => p === d));
      if (keys.length > 0) {
        return keys.map((p) => ({ host: `_acme-challenge.${p}`, type: 'CNAME', value: snap[p] }));
      }
    }
    const records = acmeState?.dnsRecords || [];
    const domains = (job?.domains || []).map((d) => (d.startsWith('*.') ? d.slice(2) : d));
    if (records.length === 0 || domains.length === 0) {
      return [];
    }
    return records.filter((r) => domains.some((d) => r.host === d || r.host.endsWith(`.${d}`)));
  };

  // 行对应的代签解析记录：任务行用自身 job；证书行用关联的 ok/issuing 任务；上传证书无 DNS 记录。
  const getRowDnsRecords = (record: any) => {
    const job = record.job || record.issuingJob || record.okJob;
    return job ? getJobDnsRecords(job) : [];
  };

  // 行状态：任务行 签发中（pending/issuing）/失败；证书行按有效期 有效/即将过期/已过期；ok 补行 已签发。状态列与详情弹窗共用。
  const getRowStatus = (record: any): { color: string; label: string } => {
    if (record.kind === 'pending' || record.kind === 'issuing' || record.kind === 'error') {
      const tag = ACME_JOB_STATUS_TAGS[record.kind] || { color: 'default', label: record.kind };
      return { color: tag.color, label: tag.label };
    }
    if (record.kind === 'acme-ok' && !record.cert) {
      return { color: 'green', label: '已签发' };
    }
    const v = getValidityStatus(record.validityEnd);
    if (!v || v.label === '正常') {
      return { color: 'green', label: '有效' };
    }
    if (v.label === '临期') {
      return { color: 'orange', label: '即将过期' };
    }
    return { color: 'red', label: '已过期' };
  };

  const renderRowStatusTags = (record: any) => {
    const status = getRowStatus(record);
    const node = <Tag color={status.color}>{status.label}</Tag>;
    return (
      <Space size={4} wrap>
        {record.kind === 'error' ? (
          <Tooltip title={(record.job && record.job.error) || '签发失败，可打开签发向导查看详情'}>{node}</Tooltip>
        ) : node}
        {record.issuingJob && <Tag color="blue">签发中</Tag>}
      </Space>
    );
  };

  // 行证书类型：上传证书优先后端自动识别的 cert.keyType；ACME 行优先 job.keyType / state.keyType，
  // 有证书时回落证书识别值，纯任务行回落后端当前固定 RSA-2048。
  const getRowKeyType = (record: any): string => {
    const certKeyType = record.cert && record.cert.keyType;
    if (record.kind === 'upload') {
      return certKeyType || '';
    }
    const job = record.job || record.issuingJob || record.okJob;
    return (job && job.keyType) || acmeState?.keyType || certKeyType || ACME_BACKEND_KEY_TYPE;
  };

  // 行 CA 展示：上传证书用后端返回的颁发者 cert.ca；ACME 行优先 job.ca 映射 caOptions 展示名，回落证书颁发者。
  const getRowCa = (record: any): string => {
    const certCa = record.cert && record.cert.ca;
    if (record.kind === 'upload') {
      return certCa || '-';
    }
    const job = record.job || record.issuingJob || record.okJob;
    if (job) {
      const opt = acmeCaOptions.find((o) => o.value === job.ca);
      if (opt) {
        return opt.label;
      }
      if (job.ca) {
        return job.ca;
      }
    }
    return certCa || '-';
  };

  // 列表筛选用状态归类：kind pending/issuing 或关联续期任务 issuingJob → 签发中；kind error → 失败；
  // kind acme-ok 且无证书 → 已签发；其余沿用列表状态标签（有效 / 即将过期 / 已过期）。
  const getRowFilterStatus = (record: any): string => {
    if (record.kind === 'pending' || record.kind === 'issuing' || record.issuingJob) {
      return '签发中';
    }
    if (record.kind === 'error') {
      return '失败';
    }
    if (record.kind === 'acme-ok' && !record.cert) {
      return '已签发';
    }
    return getRowStatus(record).label;
  };

  // 列表筛选用关键字文本：名称 / 域名 / CA（展示值与原始值）/ 密钥类型，统一小写做包含匹配。
  const getRowSearchText = (record: any): string => {
    const job = record.job || record.issuingJob || record.okJob;
    const cert = record.cert;
    const ca = getRowCa(record);
    return [
      record.name,
      record.domains,
      ca === '-' ? '' : ca,
      getRowKeyType(record),
      cert && cert.ca,
      cert && cert.keyType,
      job && job.ca,
      job && job.keyType,
    ]
      .filter(Boolean)
      .join(' ')
      .toLowerCase();
  };

  // 过滤后的展示行：仅传给列表 Table；mergedCertRows 仍用于展开状态、详情与操作逻辑，互不影响。
  const filteredCertRows = useMemo(() => {
    const kw = keyword.trim().toLowerCase();
    return mergedCertRows.filter((record) => {
      if (statusFilter && getRowFilterStatus(record) !== statusFilter) {
        return false;
      }
      if (sourceFilter) {
        const sourceLabel = record.kind === 'upload' ? '上传' : '自动签发';
        if (sourceLabel !== sourceFilter) {
          return false;
        }
      }
      if (!kw) {
        return true;
      }
      return getRowSearchText(record).includes(kw);
    });
  }, [mergedCertRows, keyword, statusFilter, sourceFilter]);

  // 签发中（pending/issuing）行展开内容：代签 CNAME 解析引导（主机记录/记录值可复制），引导用户去 DNS 服务商添加。
  const renderIssuingDnsGuide = (job?: AcmeJob) => {
    const records = getJobDnsRecords(job);
    const isPending = job?.status === 'pending';
    const isOk = job?.status === 'ok';
    return (
      <div style={{ padding: '4px 0' }}>
        <Alert
          type="info"
          showIcon
          style={{ marginBottom: 8 }}
          message={isOk
            ? '该证书已签发：下列 CNAME 代签记录为固定值（续期复用），TXT 由 Worker 自动应答；可在 DNS 服务商核对。'
            : isPending
            ? '该证书签发中（待签发）：请在 DNS 服务商添加下列 CNAME 代签记录（_acme-challenge.<域名> → DCV Worker 托管子域），TXT 由 Worker 自动应答；添加后点击「编辑」续走签发向导，完成验证与签发。系统每 60 秒自动验证 DNS 解析，验证通过后自动签发，无需手动点击验证/签发。'
            : '该证书正在签发：请在 DNS 服务商添加下列 CNAME 代签记录（_acme-challenge.<域名> → DCV Worker 托管子域），TXT 由 Worker 自动应答，添加后签发自动继续'}
        />
        {records.length > 0 ? (
          <Table
            size="middle"
            pagination={false}
            columns={acmeDnsColumns}
            dataSource={records}
            rowKey={(record, index) => `${record.host}|${record.type}|${index}`}
            locale={{ emptyText: <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="暂无代签解析记录" className="hg-empty-list" /> }}
          />
        ) : (
          <Space size={8}>
            <span style={{ fontSize: 12, color: 'var(--hg-text-muted)' }}>当前 ACME 状态未包含该任务的代签解析记录</span>
            <a onClick={() => (job ? openIssueResume(job) : onShowDrawer('issue'))}>打开签发向导查看/生成</a>
          </Space>
        )}
      </div>
    );
  };

  // 统一证书列表列：证书名称 / 关联域名 / 类型 / CA / 创建时间 / 有效期（开始上/截止下两行）/ 状态 / 操作（查看/编辑/删除；上传行编辑走证书表单，ACME 行编辑续走签发向导；上传删除走确认弹窗，ACME 行删除走 Popconfirm）。
  const certColumns = [
    {
      title: t('tlsCertificate.columns.name'),
      dataIndex: 'name',
      key: 'name',
      ellipsis: { showTitle: false },
      render: (value: string, record: any) => (
        <div>
          {value ? (
            <Tooltip placement="topLeft" title={value}>
              {value}
            </Tooltip>
          ) : '-'}
          <div>
            <Tag color={record.kind === 'upload' ? 'blue' : 'purple'} style={{ marginTop: 2 }}>
              {record.kind === 'upload' ? '上传' : '自动签发'}
            </Tag>
          </div>
        </div>
      ),
    },
    {
      title: t('tlsCertificate.columns.domains'),
      dataIndex: 'domains',
      key: 'domains',
      ellipsis: { showTitle: false },
      render: (value: string) => (value ? (
        <Tooltip placement="topLeft" title={value}>
          {value}
        </Tooltip>
      ) : '-'),
    },
    {
      title: '类型',
      key: 'keyType',
      width: 70,
      render: (_: any, record: any) => {
        const kt = getRowKeyType(record);
        if (!kt) {
          return <Tooltip title="后端未返回该证书的密钥类型">-</Tooltip>;
        }
        const tip = record.kind === 'upload'
          ? '后端上传时自动识别的密钥类型'
          : '优先展示后端返回的 keyType；未返回时回落 RSA-2048';
        return <Tooltip title={tip}>{kt}</Tooltip>;
      },
    },
    {
      title: 'CA',
      key: 'ca',
      width: 90,
      ellipsis: { showTitle: false },
      render: (_: any, record: any) => {
        const ca = getRowCa(record);
        if (ca === '-') {
          return '-';
        }
        return <Tooltip placement="topLeft" title={ca}>{ca}</Tooltip>;
      },
    },
    {
      title: '创建时间',
      key: 'createdAt',
      width: 120,
      render: (_: any, record: any) => {
        if (record.job) {
          return formatDateTime(record.job.createdAt);
        }
        return (
          <Tooltip title="接口未提供创建时间，以有效期开始时间近似">
            <span>{formatDateTime(record.validityStart)}</span>
          </Tooltip>
        );
      },
    },
    {
      title: '有效期',
      key: 'validity',
      width: 130,
      render: (_: any, record: any) => {
        if (!record.validityStart && !record.validityEnd) {
          return '-';
        }
        return (
          <div style={{ lineHeight: '20px' }}>
            <div>{formatDateTime(record.validityStart)}</div>
            <div style={{ color: 'var(--hg-text-muted)' }}>{formatDateTime(record.validityEnd)}</div>
          </div>
        );
      },
    },
    {
      title: '状态',
      key: 'status',
      width: 70,
      render: (_: any, record: any) => renderRowStatusTags(record),
    },
    {
      title: t('tlsCertificate.columns.action'),
      key: 'action',
      width: 80,
      align: 'center',
      render: (_: any, record: any) => {
        const deleteConfirm = getAcmeRowDeleteConfirm(record);
        return (
          <Space size={4}>
            <IconAction icon={<EyeOutlined />} tip="查看" onClick={() => onShowDetail(record)} />
            {record.cert && record.kind === 'upload' && (
              <IconAction icon={<EditOutlined />} tip={t('misc.edit')} onClick={() => onEditDrawer(record.cert)} />
            )}
            {record.kind !== 'upload' && (record.job || record.issuingJob || record.okJob) && (
              <IconAction icon={<EditOutlined />} tip="编辑" onClick={() => openIssueResume(record.job || record.issuingJob || record.okJob)} />
            )}
            {record.kind === 'upload' ? (
              <IconAction icon={<DeleteOutlined />} tip={t('misc.delete')} danger onClick={() => onShowModal(record.cert)} />
            ) : (
              <IconConfirmAction
                icon={<DeleteOutlined />}
                tip={t('misc.delete')}
                confirmTitle={deleteConfirm.title}
                confirmDescription={deleteConfirm.description}
                onConfirm={() => handleDeleteAcmeRow(record)}
              />
            )}
          </Space>
        );
      },
    },
  ];

  // 签发中（pending/issuing）行（含关联签发中任务的证书行）自动展开解析引导：新出现的签发中行自动展开；用户手动收起后不强制重开。
  const issuingRowKeys = mergedCertRows.filter((r) => r.kind === 'pending' || r.kind === 'issuing' || r.issuingJob).map((r) => r.key);
  const issuingKeysSignature = issuingRowKeys.join('|');
  useEffect(() => {
    const added = issuingRowKeys.filter((k) => knownIssuingKeys.current.indexOf(k) === -1);
    knownIssuingKeys.current = issuingRowKeys;
    const allKeys = mergedCertRows.map((r) => r.key);
    setExpandedRowKeys((prevKeys) => {
      const next = prevKeys.filter((k) => allKeys.indexOf(k) !== -1);
      added.forEach((k) => {
        if (next.indexOf(k) === -1) {
          next.push(k);
        }
      });
      return next;
    });
  }, [issuingKeysSignature]);

  // 「查看」详情弹窗派生数据：关联任务（job/续期 issuingJob/okJob）、代签解析记录。
  const detailJob = detailRecord ? (detailRecord.job || detailRecord.issuingJob || detailRecord.okJob) : null;
  const detailDnsRecords = detailRecord ? getRowDnsRecords(detailRecord) : [];

  // 证书文件可查看：仅有效/已签发证书（存在真实证书且未过期）；签发中/失败/已过期不展示。
  const canViewCertFiles = (record: any): boolean => {
    if (!record || !record.cert) {
      return false;
    }
    const label = getRowStatus(record).label;
    return label === '有效' || label === '即将过期' || label === '已签发';
  };

  // 加载证书文件（失败重试入口）：错误已由 request 拦截器统一弹窗，这里同时在区块内展示失败提示。
  const loadCertContent = (name: string) => {
    setCertContentLoading(true);
    setCertContentError('');
    getCertContent(name)
      .then((res) => setCertContent(res && res.cert ? res : null))
      .catch(() => setCertContentError('证书文件加载失败，请稍后重试'))
      .finally(() => setCertContentLoading(false));
  };

  // 打开/切换详情行：重置证书文件并按需懒加载；关闭时取消旧请求结果，避免回填到其它行。
  useEffect(() => {
    setCertContent(null);
    setCertContentError('');
    setCertContentLoading(false);
    if (!canViewCertFiles(detailRecord)) {
      return undefined;
    }
    let cancelled = false;
    setCertContentLoading(true);
    getCertContent(detailRecord.cert.name)
      .then((res) => { if (!cancelled) setCertContent(res && res.cert ? res : null); })
      .catch(() => { if (!cancelled) setCertContentError('证书文件加载失败，请稍后重试'); })
      .finally(() => { if (!cancelled) setCertContentLoading(false); });
    return () => { cancelled = true; };
  }, [detailRecord]);

  // 「签发」tab 内容：ACME 四步向导（CA 与类型 → 域名 → 解析 DNS → 签发），复用页面级 ACME state/handlers。
  // 第二步点击「生成代签记录」（footer）调 handleAcmeSetup，成功后自动进入第三步立即展示代签记录；
  // 第二步同时提供「代签解析记录」面板（有记录即显示，默认展开可折叠），记录随时可见可复制。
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
          <div style={ACME_LABEL_STYLE}>CA 机构</div>
          <Select
            value={acmeCa}
            onChange={(value) => {
              setAcmeCa(value);
              // 切换机构时清空 EAB 输入，避免把上一机构的凭据提交给新机构
              setAcmeEabKid('');
              setAcmeEabHmac('');
            }}
            options={acmeCaOptions.map((opt) => ({ value: opt.value, label: opt.label }))}
            disabled={acmeDisabled}
            style={{ width: '100%', maxWidth: 420 }}
          />
          {acmeSelectedRequiresEab && (
            <div style={{ marginTop: 12 }}>
              <div style={ACME_LABEL_STYLE}>EAB Key ID</div>
              <Input
                value={acmeEabKid}
                onChange={(e) => setAcmeEabKid(e.target.value)}
                disabled={acmeDisabled}
                placeholder="CA 机构提供的 EAB Key ID"
                style={{ maxWidth: 420 }}
              />
              <div style={{ ...ACME_LABEL_STYLE, marginTop: 12 }}>EAB HMAC Key</div>
              <Input.Password
                value={acmeEabHmac}
                onChange={(e) => setAcmeEabHmac(e.target.value)}
                disabled={acmeDisabled}
                placeholder="CA 机构提供的 EAB HMAC Key"
                style={{ maxWidth: 420 }}
                autoComplete="new-password"
              />
              {acmeState?.eabConfigured && (
                <div style={{ fontSize: 12, color: 'var(--hg-text-muted)', marginTop: 6 }}>
                  EAB 凭据已配置，留空保持现有配置
                </div>
              )}
            </div>
          )}
          <div style={{ marginTop: 12 }}>
            <div style={ACME_LABEL_STYLE}>证书类型</div>
            <Select
              value={acmeKeyType}
              onChange={(value) => setAcmeKeyType(value)}
              options={ACME_KEY_TYPE_OPTIONS}
              disabled={acmeDisabled}
              style={{ width: '100%', maxWidth: 420 }}
            />
            <div style={{ fontSize: 12, color: 'var(--hg-text-muted)', marginTop: 6 }}>
              密钥类型随「生成代签记录」提交；当前后端固定 RSA-2048 签发，RSA-4096 / ECC 待后端支持
            </div>
          </div>
        </div>
      )}
      {acmeStep === 1 && (
        <div>
          <div style={ACME_LABEL_STYLE}>通配域名</div>
          <AutoComplete
            value={acmeDomainInput}
            onChange={(value) => setAcmeDomainInput(value)}
            options={acmeDomainOptions.map((d) => ({ value: d }))}
            filterOption={(input, option) => {
              const q = (input || '').toLowerCase();
              // 空值或通配符（*.xxx）时显示全部域名候选；输入具体串时按子串过滤。
              if (!q || q.startsWith('*')) return true;
              return (option?.value || '').toLowerCase().includes(q);
            }}
            disabled={acmeDisabled}
            placeholder="填写 *.example.com，或从域名管理中选择"
            style={{ maxWidth: 420 }}
          />
          <div style={{ fontSize: 12, color: 'var(--hg-text-muted)', marginTop: 6 }}>
            自动附带主域名，一张证书包含：{acmePreviewDomains.join('、') || '-'}
          </div>
          <div style={{ marginTop: 12 }}>
            <Space wrap size={[8, 4]}>
              <Tag color="purple">{ACME_DNS_TAG_LABEL}</Tag>
            </Space>
            <div style={{ fontSize: 12, color: 'var(--hg-text-muted)', marginTop: 6 }}>
              DNS 验证固定 Worker 代签（DCV），Worker URL 与共享密钥请在「系统设置 → 证书签发」中维护
            </div>
            <div style={{ fontSize: 12, color: 'var(--hg-text-muted)', marginTop: 6 }}>
              点击「下一步」后才生成代签解析记录，并在第三步展示供复制添加
            </div>
          </div>
        </div>
      )}
      {acmeStep === 2 && (
        <div>
          <Alert
            type="info"
            showIcon
            style={{ marginBottom: 12 }}
            message="只需在域名 DNS 服务商添加下列 CNAME，将 DNS-01 挑战委托到 DCV Worker 托管子域；TXT 由 Worker 自动应答，一次配置续期复用；完成后点击验证"
          />
          <div style={{ marginBottom: 12 }}>{acmeDnsRecordsTable}</div>
          <Space wrap size={[8, 4]}>
            <span style={{ fontSize: 13, color: 'var(--hg-text)' }}>验证状态：</span>
            {acmeCnameVerified ? <Tag color="green">CNAME：已验证</Tag> : <Tag color="orange">CNAME：待验证</Tag>}
            {acmeAutoStatusTags}
          </Space>
          <div style={{ marginTop: 12 }}>
            <Space>
              <span style={{ fontSize: 13, color: 'var(--hg-text)' }}>DNS 验证通过后自动签发</span>
              <Switch
                checked={acmeAutoIssue}
                disabled={acmeDisabled}
                onChange={async (checked) => {
                  try {
                    const res = await setAcmeAutoIssue({ autoIssue: checked });
                    applyAcmeState(res);
                  } catch (e) { /* 错误已由 request 拦截器统一弹窗提示 */ }
                }}
              />
            </Space>
            <div style={{ fontSize: 12, color: 'var(--hg-text-muted)', marginTop: 4 }}>
              系统每 60 秒自动验证 DNS 解析，验证通过后自动签发，无需手动点击验证/签发
            </div>
          </div>
        </div>
      )}
      {acmeStep === 3 && (
        <div>
          <Space direction="vertical" size={12} style={{ width: '100%' }}>
            <div>
              <Space>
                <span style={{ fontSize: 13, color: 'var(--hg-text)' }}>自动续期</span>
                <Switch
                  checked={!!acmeState?.enabled}
                  loading={acmeAction === 'auto'}
                  disabled={acmeDisabled}
                  onChange={handleAcmeAuto}
                />
              </Space>
              <div style={{ fontSize: 12, color: 'var(--hg-text-muted)', marginTop: 4 }}>开启后到期前自动续期并自动部署到网关</div>
            </div>
            <div>
              <Space>
                <span style={{ fontSize: 13, color: 'var(--hg-text)' }}>签发后自动监听域名</span>
                <Switch
                  checked={acmeAutoListen}
                  loading={acmeAction === 'auto'}
                  disabled={acmeDisabled}
                  onChange={handleAcmeAutoListen}
                />
              </Space>
              <div style={{ fontSize: 12, color: 'var(--hg-text-muted)', marginTop: 4 }}>
                签发后自动为域名启用 HTTPS 并绑定证书；快到期自动续期；仅删除已到期证书，临期证书保留
              </div>
            </div>
          </Space>
          <div style={{ marginTop: 12 }}>
            <Space wrap size={[8, 4]} style={{ marginBottom: 8 }}>
              {acmeAutoStatusTags}
              <Tag color={acmeAutoIssue ? 'green' : 'default'}>自动签发：{acmeAutoIssue ? '开' : '关'}</Tag>
            </Space>
            {acmeIssuing && (
              <Space style={{ marginBottom: 8 }}>
                <Spin size="small" />
                <span style={{ fontSize: 13, color: 'var(--hg-text-muted)' }}>签发中…（每 3 秒自动查询，最长等待 180 秒）</span>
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
              <span style={{ color: 'var(--hg-text-muted)' }}>{acmeIssuing ? '正在签发，请稍候…' : '尚未签发证书，点击「立即签发」开始'}</span>
            )}
          </div>
        </div>
      )}
    </Spin>
  );

  // Drawer footer：上传（含编辑）= 取消/确定；签发 = 随向导步骤变化（上一步/下一步/生成代签记录/验证解析/立即签发）。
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
              <Button type="primary" disabled={acmeDisabled} onClick={() => setAcmeStep(1)}>
                下一步
              </Button>
            )}
            {acmeStep === 1 && (
              <Button type="primary" loading={acmeAction === 'setup'} disabled={acmeDisabled} onClick={handleAcmeSetup}>
                下一步
              </Button>
            )}
            {acmeStep === 2 && (
              <>
                <Button loading={acmeAction === 'refresh'} disabled={acmeDisabled} onClick={() => handleAcmeRefreshDns(false)}>
                  刷新解析
                </Button>
                <Button loading={acmeAction === 'verify'} disabled={acmeDisabled} onClick={handleAcmeVerify}>
                  验证解析
                </Button>
                <Button type="primary" disabled={acmeDisabled || !acmeVerified} onClick={() => setAcmeStep(3)}>
                  下一步
                </Button>
              </>
            )}
            {acmeStep === 3 && (
              <Button type="primary" loading={acmeAction === 'issue'} disabled={acmeDisabled} onClick={handleAcmeIssue}>
                立即签发
              </Button>
            )}
          </>
        ) : (
          <Button type="primary" loading={drawerSubmitting} onClick={handleDrawerOK}>
            {t('misc.confirm')}
          </Button>
        )}
      </Space>
    </div>
  );

  return (
    <PageContainer>
      {/* 删除局部实色表头覆盖：表头半透明/行 hover 由全局主题 token 统一（峰巢对齐 §3.9） */}
        <SectionCard
          title={t('menu.certManagement')}
          description="支持上传已有证书，或 ACME 自动签发（Worker 代签 DCV）；列表统一展示已上传、签发中与已签发的证书"
          extra={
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
              <span style={{ fontSize: 12, color: 'var(--hg-text-muted)' }}>每 60 秒自动刷新</span>
              <Button
                shape="circle"
                icon={<RedoOutlined />}
                onClick={() => { refresh(); refreshAcmeJobs(); }}
                aria-label={t('misc.refresh', '刷新')}
                title={t('misc.refresh', '刷新')}
              />
            </Space>
          }
        >
          <FilterTable
            loading={loading}
            dataSource={filteredCertRows}
            columns={certColumns}
            pagination={false}
            rowKey="key"
            size="middle"
            locale={{ emptyText: <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="暂无证书" className="hg-empty-list" /> }}
            filterBar={(
              <Space wrap size={8} style={{ padding: `${FILTER_PAD}px 0` }}>
                <Input
                  allowClear
                  prefix={<SearchOutlined />}
                  placeholder="搜索名称 / 域名 / CA / 类型"
                  aria-label="搜索名称 / 域名 / CA / 类型"
                  value={keyword}
                  onChange={(e) => setKeyword(e.target.value)}
                  style={{ width: 260 }}
                />
                <Space size={6}>
                  <Typography.Text type="secondary" style={{ fontSize: 13 }}>状态</Typography.Text>
                  <Select
                    aria-label="状态筛选"
                    value={statusFilter}
                    onChange={(value) => setStatusFilter(value || '')}
                    options={CERT_STATUS_FILTER_OPTIONS}
                    style={{ width: 110 }}
                  />
                </Space>
                <Space size={6}>
                  <Typography.Text type="secondary" style={{ fontSize: 13 }}>来源</Typography.Text>
                  <Select
                    aria-label="来源筛选"
                    value={sourceFilter}
                    onChange={(value) => setSourceFilter(value || '')}
                    options={CERT_SOURCE_FILTER_OPTIONS}
                    style={{ width: 120 }}
                  />
                </Space>
              </Space>
            )}
            expandable={{
              expandedRowKeys,
              onExpand: (expanded, record) => setExpandedRowKeys((prev) => (expanded ? [...prev, record.key] : prev.filter((k) => k !== record.key))),
              rowExpandable: (record) => record.kind === 'pending' || record.kind === 'issuing'
                || record.kind === 'acme-ok' || !!record.issuingJob || !!record.okJob,
              expandedRowRender: (record) => renderIssuingDnsGuide(record.job || record.issuingJob || record.okJob),
            }}
          />
        </SectionCard>
      <Modal
        title={<div><ExclamationCircleOutlined style={{ color: 'var(--hg-warning)', marginRight: 8 }} />{t('misc.delete')}</div>}
        open={openModal}
        onOk={handleModalOk}
        confirmLoading={confirmLoading}
        onCancel={handleModalCancel}
        width={MODAL_W.form}
        cancelText={t('misc.cancel')}
        okText={t('misc.confirm')}
      >
        <p>
          <Trans t={t} i18nKey="tlsCertificate.deleteConfirmation">
            确定删除 <span style={{ color: 'var(--hg-info)' }}>{{ currentTlsCertificateName: (currentTlsCertificate && currentTlsCertificate.name) || '' }}</span> 吗？
          </Trans>
        </p>
      </Modal>
      <Modal
        title={`证书详情：${(detailRecord && detailRecord.name) || ''}`}
        open={!!detailRecord}
        onCancel={() => setDetailRecord(null)}
        width={MODAL_W.detail}
        footer={<Button onClick={() => setDetailRecord(null)}>关闭</Button>}
      >
        {detailRecord && (
          <>
            <Descriptions
              size="small"
              column={1}
              bordered
              items={[
                { key: 'name', label: '证书名称', children: detailRecord.name || '-' },
                { key: 'domains', label: '域名', children: detailRecord.domains || '-' },
                {
                  key: 'validity',
                  label: '有效期（开始/截止）',
                  children: (detailRecord.validityStart || detailRecord.validityEnd)
                    ? (
                      <div style={{ lineHeight: '20px' }}>
                        <div>{formatDateTime(detailRecord.validityStart)}</div>
                        <div>{formatDateTime(detailRecord.validityEnd)}</div>
                      </div>
                    )
                    : '-',
                },
                { key: 'ca', label: 'CA 机构', children: getRowCa(detailRecord) },
                { key: 'keyType', label: '类型', children: getRowKeyType(detailRecord) || '-' },
                { key: 'status', label: '状态', children: renderRowStatusTags(detailRecord) },
                { key: 'createdAt', label: '创建时间', children: detailJob ? formatDateTime(detailJob.createdAt) : formatDateTime(detailRecord.validityStart) },
                ...(detailJob && detailJob.updatedAt ? [{ key: 'updatedAt', label: '更新时间', children: formatDateTime(detailJob.updatedAt) }] : []),
              ]}
            />
            {canViewCertFiles(detailRecord) && (
              <div style={{ marginTop: 12 }}>
                <div style={ACME_SECTION_STYLE}>证书文件</div>
                {certContentLoading ? (
                  <Space size={8}>
                    <Spin size="small" />
                    <span style={{ fontSize: 12, color: 'var(--hg-text-muted)' }}>正在加载证书文件…</span>
                  </Space>
                ) : certContentError ? (
                  <Alert
                    type="error"
                    showIcon
                    message={certContentError}
                    action={<a onClick={() => loadCertContent(detailRecord.cert.name)}>重试</a>}
                  />
                ) : certContent ? (
                  <Collapse
                    key={detailRecord.key}
                    defaultActiveKey={['cert']}
                    items={[
                      {
                        key: 'cert',
                        label: '证书文件（cert.pem）',
                        children: (
                          <Typography.Paragraph
                            code
                            copyable={{ text: certContent.cert }}
                            style={{ whiteSpace: 'pre-wrap', wordBreak: 'break-all', fontSize: 12, maxHeight: 260, overflow: 'auto', marginBottom: 0 }}
                          >
                            {certContent.cert}
                          </Typography.Paragraph>
                        ),
                      },
                      {
                        key: 'key',
                        label: (
                          <Space size={8}>
                            <span>私钥文件（key.pem）</span>
                            <Tag color="red">敏感</Tag>
                          </Space>
                        ),
                        children: (
                          <>
                            <div style={{ fontSize: 12, color: 'var(--hg-text-muted)', marginBottom: 8 }}>私钥为敏感信息，请妥善保管，避免泄露</div>
                            <Typography.Paragraph
                              code
                              copyable={certContent.key ? { text: certContent.key } : false}
                              style={{ whiteSpace: 'pre-wrap', wordBreak: 'break-all', fontSize: 12, maxHeight: 260, overflow: 'auto', marginBottom: 0 }}
                            >
                              {certContent.key || '-'}
                            </Typography.Paragraph>
                          </>
                        ),
                      },
                    ]}
                  />
                ) : (
                  // 详情空态统一 Empty simple + 节区固定高（契约 §1.3.6）
                  <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="未获取到证书文件内容" className="hg-empty-section" />
                )}
              </div>
            )}
            {detailRecord.kind === 'error' && detailJob && detailJob.error && (
              <Alert type="error" showIcon style={{ marginTop: 12 }} message="签发失败" description={detailJob.error} />
            )}
            {(detailRecord.kind === 'issuing' || detailRecord.kind === 'pending') && (
              <>
                <Steps current={acmeStepFromState(acmeState)} size="small" items={ACME_STEPS} style={{ marginTop: 12, marginBottom: 12 }} />
                <Alert
                  type="info"
                  showIcon
                  style={{ marginBottom: 12 }}
                  message={detailRecord.kind === 'pending'
                    ? '该证书签发中（待签发）：请在 DNS 服务商添加下列 CNAME 代签记录（_acme-challenge.<域名> → DCV Worker 托管子域），TXT 由 Worker 自动应答；添加后点击「编辑」续走签发向导，完成验证与签发。系统每 60 秒自动验证 DNS 解析，验证通过后自动签发，无需手动点击验证/签发。'
                    : '该证书正在签发：请在 DNS 服务商添加下列 CNAME 代签记录（_acme-challenge.<域名> → DCV Worker 托管子域），TXT 由 Worker 自动应答，添加后签发自动继续'}
                />
              </>
            )}
            {detailDnsRecords.length > 0 && (
              <div style={{ marginTop: 12 }}>
                <div style={ACME_SECTION_STYLE}>代签解析记录（可复制）</div>
                <Table
                  size="middle"
                  pagination={false}
                  columns={acmeDnsColumns}
                  dataSource={detailDnsRecords}
                  rowKey={(record, index) => `${record.host}|${record.type}|${index}`}
                  locale={{ emptyText: <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="暂无代签解析记录" className="hg-empty-list" /> }}
                />
              </div>
            )}
          </>
        )}
      </Modal>
      <Drawer
        title={currentTlsCertificate
          ? t('tlsCertificate.editTlsCertificate')
          : (drawerTab === 'issue' ? '签发证书（ACME 自动签发）' : t('tlsCertificate.createTlsCertificate'))}
        placement="right"
        width={DRAWER_W.complex}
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
                      <span style={{ fontSize: 12, color: 'var(--hg-text-muted)' }}>
                        四步完成自动签发：选择 CA 与类型 → 填写域名 → 解析 DNS（自动生成代签记录）→ 签发并开启自动续期
                      </span>
                      <Button
                        shape="circle"
                        icon={<RedoOutlined />}
                        onClick={() => { refreshAcmeState(); refreshAcmeJobs(); }}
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
