import IconAction from '@/components/IconAction';
import ListToolbar from '@/components/ListToolbar';
import SectionCard, { SubSection } from '@/components/SectionCard';
import { DESC_COLOR, GAP, GUTTER, MODAL_W } from '@/components/tokens';
import { EnableHttpsValue, Protocol } from '@/interfaces/domain';
import { Route, upstreamServiceToString } from '@/interfaces/route';
import { TlsCertificate } from '@/interfaces/tls-certificate';
import { getGatewayDomains, getGatewayRoutes, getTlsCertificates } from '@/services';
import { AlbConnectionSettings, AlbEsaRealIp, AlbListenerTls, AlbListenerTlsPayload, AlbListenerXff, AlbListenerXffPayload, getConnectionSettings, getEsaRealIp, getListenerTls, getListenerXff, putConnectionSettings, putEsaRealIp, putListenerTls, putListenerXff } from '@/services/alb';
import { ArrowRightOutlined, DeleteOutlined, FieldTimeOutlined, PlusOutlined, RedoOutlined, SettingOutlined } from '@ant-design/icons';
import { PageContainer } from '@ant-design/pro-components';
import { useRequest } from 'ahooks';
import { Alert, Button, Col, Empty, Form, Input, InputNumber, Modal, Row, Select, Space, Switch, Table, Tag, Tooltip, Typography, message } from 'antd';
import { history } from 'ice';
import React, { useEffect, useMemo, useRef, useState } from 'react';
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

// TLS/协议设置：通过后端 GET/PUT /v1/listeners/{key}/tls 读写（见 services/alb.ts），key 为 `protocol:port`。
// API 不可用（writable=false / 404 / 请求失败）时回退 localStorage('alb-listener-tls') 兜底，并以 Alert 提示。
const TLS_LS_KEY = 'alb-listener-tls';

// 前端表单/展示结构；与后端契约字段映射（tlsMinVersion 用 TLSv1_2/TLSv1_3，mtls.caSecret 复用证书名）。
interface ListenerTlsPolicy {
  tlsMinVersion: 'TLSv1_2' | 'TLSv1_3';
  hsts: boolean;
  http2: boolean;
  http3: boolean;
  mtlsEnabled: boolean;
  caSecret?: string;
}

const DEFAULT_TLS_POLICY: ListenerTlsPolicy = {
  tlsMinVersion: 'TLSv1_2',
  hsts: false,
  http2: false,
  http3: false,
  mtlsEnabled: false,
};

const listenerKey = (l: ListenerSvc) => `${l.protocol}:${l.port}`;

// 后端 key 契约：小写 `protocol:port`（正则 ^(https?)[-:](\d{1,5})$）；本地状态/存储仍沿用原 listenerKey。
const tlsApiKey = (l: ListenerSvc) => `${l.protocol.toLowerCase()}:${l.port}`;

// 单个监听 TLS 配置的展示状态：source=api 来自后端；source=local 为 localStorage 兜底。
interface TlsPolicyState {
  policy: ListenerTlsPolicy;
  source: 'api' | 'local';
  message?: string; // writable=false / 404 等不可用原因
  backendSource?: string; // 后端返回的 source 字段（配置来源）
}

// 兼容旧版 localStorage 结构（'1.2'/'1.3'、hstsEnabled/http2Enabled/mtlsEnabled/caCertName）。
const normalizeLocalPolicy = (raw: any): ListenerTlsPolicy | null => {
  if (!raw || typeof raw !== 'object') return null;
  return {
    tlsMinVersion: raw.tlsMinVersion === 'TLSv1_3' || raw.tlsMinVersion === '1.3' ? 'TLSv1_3' : 'TLSv1_2',
    hsts: !!(raw.hsts ?? raw.hstsEnabled),
    http2: !!(raw.http2 ?? raw.http2Enabled),
    http3: !!raw.http3,
    mtlsEnabled: !!(raw.mtlsEnabled ?? raw.mtls?.enabled),
    caSecret: raw.caSecret ?? raw.caCertName ?? raw.mtls?.caSecret ?? undefined,
  };
};

// localStorage 兜底读写（仅在 API 不可用时使用）
const loadTlsPolicies = (): Record<string, ListenerTlsPolicy> => {
  try {
    const raw = localStorage.getItem(TLS_LS_KEY);
    if (raw) {
      const obj = JSON.parse(raw);
      if (obj && typeof obj === 'object' && !Array.isArray(obj)) {
        const out: Record<string, ListenerTlsPolicy> = {};
        Object.keys(obj).forEach((k) => {
          const p = normalizeLocalPolicy(obj[k]);
          if (p) out[k] = p;
        });
        return out;
      }
    }
  } catch (e) { /* ignore */ }
  return {};
};

const persistLocalTls = (key: string, policy: ListenerTlsPolicy) => {
  const next = { ...loadTlsPolicies(), [key]: policy };
  try { localStorage.setItem(TLS_LS_KEY, JSON.stringify(next)); } catch (e) { /* ignore */ }
};

const removeLocalTls = (key: string) => {
  const cur = loadTlsPolicies();
  if (!cur[key]) return;
  const next = { ...cur };
  delete next[key];
  try { localStorage.setItem(TLS_LS_KEY, JSON.stringify(next)); } catch (e) { /* ignore */ }
};

// 后端响应 -> 前端表单结构，缺失字段用 base 补齐
const fromApiTls = (res: AlbListenerTls | null | undefined, base: ListenerTlsPolicy = DEFAULT_TLS_POLICY): ListenerTlsPolicy => {
  const min = res?.tlsMinVersion;
  return {
    tlsMinVersion: min === 'TLSv1_3' || min === 'TLSv1_2' ? min : base.tlsMinVersion,
    hsts: res?.hsts ?? base.hsts,
    http2: res?.http2 ?? base.http2,
    http3: res?.http3 ?? base.http3,
    mtlsEnabled: res?.mtls?.enabled ?? base.mtlsEnabled,
    caSecret: res?.mtls?.caSecret ?? base.caSecret,
  };
};

// 前端表单结构 -> PUT 请求体（mtlsEnabled/caSecret -> mtls:{enabled,caSecret}）
const toApiPayload = (p: ListenerTlsPolicy): AlbListenerTlsPayload => ({
  http2: p.http2,
  http3: p.http3,
  hsts: p.hsts,
  tlsMinVersion: p.tlsMinVersion,
  mtls: { enabled: p.mtlsEnabled, caSecret: p.mtlsEnabled ? (p.caSecret || '') : '' },
});

// 纯 HTTP 监听：后端忽略 tlsMinVersion/mtls（GET 返回默认值），前端表单与展示同样归一化；
// http2/http3/hsts 为全局配置，对所有监听有意义。
const forListenerProtocol = (p: ListenerTlsPolicy, protocol: string): ListenerTlsPolicy =>
  protocol === Protocol.https ? p : { ...p, tlsMinVersion: DEFAULT_TLS_POLICY.tlsMinVersion, mtlsEnabled: false, caSecret: undefined };

// ---- 全局 XFF（X-Forwarded-For）处理：GET/PUT /v1/listeners/xff（见 services/alb.ts） ----
// API 不可用（writable=false / 404 / 请求失败）时禁用保存并以 Alert 降级提示；
// 不做 localStorage 兜底，避免误以为配置已下发网关。
const DEFAULT_XFF: AlbListenerXffPayload = {
  enabled: false,
  mode: 'append',
  trustedHops: 1,
  insertClientIp: false,
  insertTrueIp: false,
};

const XFF_MODE_LABELS: Record<string, string> = {
  append: '追加建连IP',
  preserve: '保留原始XFF',
  rewrite: '改写为真实客户端IP',
};

const ListenerList: React.FC = () => {
  const { t } = useTranslation();
  const [listeners, setListeners] = useState<ListenerSvc[]>(loadListeners);
  const [form] = Form.useForm();
  const { loading, data: domains, run } = useRequest(getGatewayDomains, { manual: true });
  const { data: routesResp, run: runRoutes } = useRequest(getGatewayRoutes, { manual: true });
  const [tlsMap, setTlsMap] = useState<Record<string, TlsPolicyState>>({});
  const [tlsEditing, setTlsEditing] = useState<ListenerSvc | null>(null);
  const [tlsOpen, setTlsOpen] = useState(false);
  const [tlsLoading, setTlsLoading] = useState(false);
  const [tlsSaving, setTlsSaving] = useState(false);
  const [tlsModalMeta, setTlsModalMeta] = useState<{ source: 'api' | 'local'; message?: string; backendSource?: string } | null>(null);
  const tlsLoadSeq = useRef(0);
  const [tlsForm] = Form.useForm();
  const { data: certsResp, run: runCerts } = useRequest(getTlsCertificates, { manual: true });
  const mtlsOn = Form.useWatch('mtlsEnabled', tlsForm);
  const tlsHttpsEditing = tlsEditing?.protocol === Protocol.https;

  // ---- 全局连接超时（WS/SSE 空闲、请求总时长） ----
  const [connOpen, setConnOpen] = useState(false);
  const [connLoading, setConnLoading] = useState(false);
  const [connSaving, setConnSaving] = useState(false);
  const [connMeta, setConnMeta] = useState<AlbConnectionSettings | null>(null);
  const [connForm] = Form.useForm();

  // ---- 全局 XFF（X-Forwarded-For）处理 ----
  const [xffOpen, setXffOpen] = useState(false);
  const [xffLoading, setXffLoading] = useState(false);
  const [xffSaving, setXffSaving] = useState(false);
  const [xffMeta, setXffMeta] = useState<AlbListenerXff | null>(null);
  const [xffForm] = Form.useForm();

  // ---- ESA 真实客户端 IP 识别（前置 CDN/ESA 场景） ----
  const [esaOpen, setEsaOpen] = useState(false);
  const [esaLoading, setEsaLoading] = useState(false);
  const [esaSaving, setEsaSaving] = useState(false);
  const [esaMeta, setEsaMeta] = useState<AlbEsaRealIp | null>(null);
  const [esaForm] = Form.useForm();

  // ---- 监听列表头部筛选（仅影响展示，不改动 listeners 数据与既有操作） ----
  const [protocolFilter, setProtocolFilter] = useState<string>('all');
  const [statusFilter, setStatusFilter] = useState<string>('all');
  const [keyword, setKeyword] = useState('');

  useEffect(() => {
    getConnectionSettings().then((r) => { if (r) setConnMeta(r); }).catch(() => {});
    getListenerXff().then((r) => { if (r) setXffMeta(r); }).catch(() => {});
    getEsaRealIp().then((r) => { if (r) setEsaMeta(r); }).catch(() => {});
  }, []);

  const openConnModal = async () => {
    setConnOpen(true);
    connForm.resetFields();
    setConnLoading(true);
    try {
      const res = await getConnectionSettings();
      if (res) {
        setConnMeta(res);
        connForm.setFieldsValue({ idleTimeout: res.idleTimeout, routeTimeout: res.routeTimeout });
      } else {
        setConnMeta(null);
        connForm.setFieldsValue({ idleTimeout: 180, routeTimeout: 0 });
      }
    } catch (e) {
      setConnMeta(null);
      connForm.setFieldsValue({ idleTimeout: 180, routeTimeout: 0 });
    }
    setConnLoading(false);
  };

  const saveConnSettings = async () => {
    const v = await connForm.validateFields();
    if (!connMeta) {
      message.error('连接超时接口不可用，请先部署最新后端。');
      return;
    }
    setConnSaving(true);
    try {
      const res = await putConnectionSettings({ idleTimeout: v.idleTimeout, routeTimeout: v.routeTimeout });
      if (res && res.writable !== false) {
        setConnMeta(res);
        setConnOpen(false);
        message.success('连接超时已保存，全局生效（WS/长连接）。');
      } else {
        message.warning(res?.message || '后端不可写，配置未生效。');
      }
    } catch (e) {
      message.error('保存失败，请重试。');
    }
    setConnSaving(false);
  };

  const openXffModal = async () => {
    setXffOpen(true);
    xffForm.resetFields();
    setXffLoading(true);
    try {
      const res = await getListenerXff();
      if (res) {
        setXffMeta(res);
        xffForm.setFieldsValue({
          enabled: !!res.enabled,
          mode: res.mode === 'preserve' || res.mode === 'rewrite' ? res.mode : 'append',
          trustedHops: typeof res.trustedHops === 'number' ? res.trustedHops : 1,
          insertClientIp: !!res.insertClientIp,
          insertTrueIp: !!res.insertTrueIp,
        });
      } else {
        setXffMeta(null);
        xffForm.setFieldsValue(DEFAULT_XFF);
      }
    } catch (e) {
      setXffMeta(null);
      xffForm.setFieldsValue(DEFAULT_XFF);
    }
    setXffLoading(false);
  };

  const saveXffSettings = async () => {
    const v = await xffForm.validateFields();
    if (!xffMeta) {
      message.error('XFF 接口不可用，请先部署最新后端。');
      return;
    }
    setXffSaving(true);
    try {
      const res = await putListenerXff({
        enabled: !!v.enabled,
        mode: v.mode === 'preserve' || v.mode === 'rewrite' ? v.mode : 'append',
        trustedHops: typeof v.trustedHops === 'number' ? v.trustedHops : 1,
        insertClientIp: !!v.insertClientIp,
        insertTrueIp: !!v.insertTrueIp,
      });
      if (res && res.writable !== false) {
        setXffMeta(res);
        setXffOpen(false);
        message.success('XFF 配置已保存，全局生效。');
      } else {
        // 404（res=null）或 writable=false：更新元信息以禁用保存并展示降级 Alert
        setXffMeta(res);
        message.warning(res?.message || (res ? '后端不可写，配置未生效。' : 'XFF 接口不可用（404），配置未生效。'));
      }
    } catch (e) {
      message.error('保存失败，请重试。');
    }
    setXffSaving(false);
  };

  const openEsaModal = async () => {
    setEsaOpen(true);
    esaForm.resetFields();
    setEsaLoading(true);
    try {
      const res = await getEsaRealIp();
      if (res) {
        setEsaMeta(res);
        esaForm.setFieldsValue({ enabled: !!res.enabled, headerName: res.headerName || 'ali-real-client-ip' });
      } else {
        setEsaMeta(null);
        esaForm.setFieldsValue({ enabled: false, headerName: 'ali-real-client-ip' });
      }
    } catch (e) {
      setEsaMeta(null);
      esaForm.setFieldsValue({ enabled: false, headerName: 'ali-real-client-ip' });
    }
    setEsaLoading(false);
  };

  const saveEsaSettings = async () => {
    const v = await esaForm.validateFields();
    if (!esaMeta) {
      message.error('ESA 真实 IP 接口不可用，请先部署最新后端。');
      return;
    }
    setEsaSaving(true);
    try {
      const res = await putEsaRealIp({ enabled: !!v.enabled, headerName: (v.headerName || '').trim() || 'ali-real-client-ip' });
      if (res && res.writable !== false) {
        setEsaMeta(res);
        setEsaOpen(false);
        message.success('ESA 真实 IP 识别已保存，全局生效。');
      } else {
        setEsaMeta(res);
        message.warning(res?.message || (res ? '后端不可写，配置未生效。' : 'ESA 真实 IP 接口不可用（404），配置未生效。'));
      }
    } catch (e) {
      message.error('保存失败，请重试。');
    }
    setEsaSaving(false);
  };

  useEffect(() => { run(); runRoutes(); }, []);

  // 逐个拉取后端 TLS 配置；API 不可用（writable=false / 404 / 请求失败）时回退 localStorage
  const fetchTlsEntries = (): Promise<Array<[string, TlsPolicyState | null]>> => {
    const local = loadTlsPolicies();
    return Promise.all(
      listeners.map(async (l): Promise<[string, TlsPolicyState | null]> => {
        const key = listenerKey(l);
        const localPolicy = local[key] ? forListenerProtocol(local[key], l.protocol) : undefined;
        try {
          const res = await getListenerTls(tlsApiKey(l));
          if (res === null) {
            return [key, localPolicy
              ? { policy: localPolicy, source: 'local', message: 'TLS 接口不可用（404）：后端尚未提供监听级 TLS 端点。' }
              : null];
          }
          if (res.writable === false) {
            return [key, {
              policy: localPolicy || forListenerProtocol(fromApiTls(res), l.protocol),
              source: 'local',
              message: res.message || '后端 TLS 配置不可写（writable=false）。',
            }];
          }
          return [key, { policy: forListenerProtocol(fromApiTls(res), l.protocol), source: 'api', backendSource: res.source }];
        } catch (e) {
          // 其余错误已由 request 拦截器统一弹窗提示，这里仅做兜底
          return [key, localPolicy
            ? { policy: localPolicy, source: 'local', message: 'TLS 接口请求失败，已回退到浏览器本地缓存。' }
            : null];
        }
      }),
    );
  };

  const applyTlsEntries = (entries: Array<[string, TlsPolicyState | null]>) => {
    const next: Record<string, TlsPolicyState> = {};
    entries.forEach(([key, st]) => { if (st) next[key] = st; });
    setTlsMap(next);
  };

  useEffect(() => {
    let cancelled = false;
    fetchTlsEntries().then((entries) => { if (!cancelled) applyTlsEntries(entries); });
    return () => { cancelled = true; };
  }, [listeners]);

  const persist = (next: ListenerSvc[]) => {
    setListeners(next);
    try { localStorage.setItem(LS_KEY, JSON.stringify(next)); } catch (e) { /* ignore */ }
  };

  // 请求拦截器会解包 data.data，运行时通常为数组；与页面其它数据同样做防御性处理。
  const certList: TlsCertificate[] = Array.isArray(certsResp) ? certsResp : ((certsResp as any)?.data || []);

  const fillTlsForm = (p: ListenerTlsPolicy | undefined, protocol: string) => {
    tlsForm.setFieldsValue(forListenerProtocol({ ...DEFAULT_TLS_POLICY, ...(p || {}) }, protocol));
  };

  const openTlsModal = async (l: ListenerSvc) => {
    setTlsEditing(l);
    setTlsOpen(true);
    tlsForm.resetFields();
    runCerts();
    const key = listenerKey(l);
    // 先用已知缓存回填，避免表单空白；随后以 GET 结果为准
    const cached = tlsMap[key];
    fillTlsForm(cached?.policy, l.protocol);
    setTlsModalMeta(cached ? { source: cached.source, message: cached.message, backendSource: cached.backendSource } : null);
    const seq = ++tlsLoadSeq.current;
    setTlsLoading(true);
    const localPolicy = loadTlsPolicies()[key];
    try {
      const res = await getListenerTls(tlsApiKey(l));
      if (seq !== tlsLoadSeq.current) return; // 已切换监听，丢弃过期响应
      if (res === null) {
        const reason = 'TLS 接口不可用（404）：后端尚未提供监听级 TLS 端点。';
        fillTlsForm(localPolicy, l.protocol);
        setTlsModalMeta({ source: 'local', message: reason });
        if (localPolicy) setTlsMap((prev) => ({ ...prev, [key]: { policy: forListenerProtocol(localPolicy, l.protocol), source: 'local', message: reason } }));
      } else if (res.writable === false) {
        const p = forListenerProtocol(localPolicy || fromApiTls(res), l.protocol);
        const reason = res.message || '后端 TLS 配置不可写（writable=false）。';
        fillTlsForm(p, l.protocol);
        setTlsModalMeta({ source: 'local', message: reason });
        setTlsMap((prev) => ({ ...prev, [key]: { policy: p, source: 'local', message: reason } }));
      } else {
        const p = forListenerProtocol(fromApiTls(res), l.protocol);
        fillTlsForm(p, l.protocol);
        setTlsModalMeta({ source: 'api', backendSource: res.source });
        setTlsMap((prev) => ({ ...prev, [key]: { policy: p, source: 'api', backendSource: res.source } }));
      }
    } catch (e) {
      if (seq !== tlsLoadSeq.current) return;
      // 错误已由 request 拦截器统一弹窗提示；回退本地缓存
      fillTlsForm(localPolicy, l.protocol);
      setTlsModalMeta({ source: 'local', message: 'TLS 接口请求失败，已回退到浏览器本地缓存。' });
    }
    if (seq === tlsLoadSeq.current) setTlsLoading(false);
  };

  const saveTlsPolicy = async () => {
    const v = await tlsForm.validateFields();
    if (!tlsEditing) return;
    const key = listenerKey(tlsEditing);
    const policy: ListenerTlsPolicy = forListenerProtocol({
      tlsMinVersion: v.tlsMinVersion === 'TLSv1_3' ? 'TLSv1_3' : 'TLSv1_2',
      hsts: !!v.hsts,
      http2: !!v.http2,
      http3: !!v.http3,
      mtlsEnabled: !!v.mtlsEnabled,
      caSecret: v.mtlsEnabled ? v.caSecret : undefined,
    }, tlsEditing.protocol);
    // 本地兜底保存：写入 localStorage 并提示不会下发到网关
    const saveLocal = (reason?: string) => {
      persistLocalTls(key, policy);
      setTlsMap((prev) => ({ ...prev, [key]: { policy, source: 'local', message: reason } }));
      setTlsOpen(false);
      message.warning(`TLS 接口不可用，已保存到浏览器 localStorage（${TLS_LS_KEY}），不会下发到网关${reason ? `：${reason}` : ''}`);
    };
    if (tlsModalMeta?.source === 'local') {
      saveLocal(tlsModalMeta.message);
      return;
    }
    setTlsSaving(true);
    try {
      const res = await putListenerTls(tlsApiKey(tlsEditing), toApiPayload(policy));
      if (res === null) {
        saveLocal('TLS 接口不可用（404）：后端尚未提供监听级 TLS 端点。');
      } else if (res.writable === false) {
        saveLocal(res.message || '后端 TLS 配置不可写（writable=false）。');
      } else {
        const saved = fromApiTls(res, policy);
        setTlsMap((prev) => ({ ...prev, [key]: { policy: saved, source: 'api', backendSource: res.source } }));
        removeLocalTls(key); // API 已可写，清理过期的本地兜底
        setTlsOpen(false);
        message.success('TLS/协议设置已保存到服务端');
        // http2/http3/hsts 为全局配置，保存后刷新全部监听摘要
        fetchTlsEntries().then(applyTlsEntries);
      }
    } catch (e) { /* 错误已由 request 拦截器统一弹窗提示；保留弹窗供重试 */ }
    setTlsSaving(false);
  };

  const routes: Route[] = Array.isArray(routesResp) ? routesResp : ((routesResp as any)?.data || []);
  const domainsFor = (l: ListenerSvc) => {
    const all = domains || [];
    return l.protocol === Protocol.https ? all.filter((d) => d.enableHttps === EnableHttpsValue.on) : all;
  };
  const routesForDomain = (name: string) => routes.filter((r) => (r.domains || []).includes(name));

  const filteredListeners = useMemo(() => {
    const kw = keyword.trim().toLowerCase();
    return listeners.filter((l) => {
      if (protocolFilter !== 'all' && l.protocol !== protocolFilter) return false;
      if (statusFilter === 'enabled' && !l.enabled) return false;
      if (statusFilter === 'disabled' && l.enabled) return false;
      if (kw && !`${l.port} ${l.protocol}`.toLowerCase().includes(kw)) return false;
      return true;
    });
  }, [listeners, protocolFilter, statusFilter, keyword]);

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
    removeLocalTls(key); // 清理本地兜底
    setTlsMap((prev) => {
      if (!prev[key]) return prev;
      const next = { ...prev };
      delete next[key];
      return next;
    });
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
    { title: t('listeners.backend.action'), key: 'action', width: 60, render: () => <IconAction icon={<ArrowRightOutlined />} tip={t('listeners.backend.configure')} onClick={() => history?.push('/route')} /> },
  ];

  const domainColumns = (l: ListenerSvc) => [
    { title: t('listeners.domain.name'), dataIndex: 'name', key: 'name' },
    { title: t('listeners.domain.cert'), key: 'cert', render: (_, d) => (l.protocol === Protocol.https && d.certIdentifier ? <Tag>{d.certIdentifier}</Tag> : '-') },
    { title: t('listeners.domain.backendCount'), key: 'count', width: 110, render: (_, d) => routesForDomain(d.name).length },
    {
      title: t('listeners.domain.action'), key: 'action', width: 70,
      render: (_, d) => (
        <Space size={4}>
          <IconAction icon={<SettingOutlined />} tip={t('listeners.domain.certCfg')} onClick={() => history?.push('/domain')} />
          <IconAction icon={<ArrowRightOutlined />} tip={t('listeners.domain.routeCfg')} onClick={() => history?.push('/route')} />
        </Space>
      ),
    },
  ];

  return (
    <PageContainer>
      <Space direction="vertical" size={GAP} style={{ width: '100%' }}>
        {/* 顶部说明行 + 页面工具条：描述 12px 居左，全局设置按钮右对齐（契约 §1.3.1/2，§3.5） */}
        <div style={{ display: 'flex', alignItems: 'flex-start', justifyContent: 'space-between', gap: GAP, flexWrap: 'wrap' }}>
          <span style={{ fontSize: 12, color: DESC_COLOR, lineHeight: 1.5, flex: '1 1 320px' }}>{t('listeners.description')}</span>
          <Space size={8} wrap>
            <Button icon={<FieldTimeOutlined />} onClick={openConnModal}>连接超时</Button>
            {connMeta && (
              <Tag color="cyan">WS 空闲 {connMeta.idleTimeout === 0 ? '不限' : `${connMeta.idleTimeout}s`}</Tag>
            )}
            <Button icon={<FieldTimeOutlined />} onClick={openXffModal}>XFF 配置</Button>
            {xffMeta && (
              <Space size={4} wrap>
                <Tag color={xffMeta.enabled ? 'green' : 'default'} title={xffMeta.source ? `配置来源：${xffMeta.source}` : undefined}>
                  XFF {xffMeta.enabled ? '开启' : '关闭'}
                </Tag>
                {xffMeta.enabled && <Tag color="blue">{XFF_MODE_LABELS[xffMeta.mode] || xffMeta.mode}</Tag>}
                {xffMeta.enabled && xffMeta.insertClientIp && <Tag color="geekblue">X-Client-IP</Tag>}
                {xffMeta.enabled && xffMeta.insertTrueIp && <Tag color="purple">X-True-IP</Tag>}
              </Space>
            )}
            <Button icon={<FieldTimeOutlined />} onClick={openEsaModal}>ESA 真实 IP</Button>
            {esaMeta && esaMeta.enabled && (
              <Tag color="green" title={esaMeta.source ? `配置来源：${esaMeta.source}` : undefined}>
                ESA 真实 IP · {esaMeta.headerName}
              </Tag>
            )}
          </Space>
        </div>

        {/* 添加监听是表单而非图表：ChartCard→SectionCard，Form inline→vertical（§3.5） */}
        <SectionCard title={t('listeners.addListener')} description={t('listeners.mappingDesc')}>
          <Form form={form} layout="vertical">
            <Row gutter={GUTTER} align="bottom">
              <Col xs={24} sm={12} md={6}>
                <Form.Item name="protocol" label={t('listeners.protocol')} initialValue={Protocol.http} rules={[{ required: true }]}>
                  <Select style={{ width: '100%' }} options={[{ value: Protocol.http, label: 'HTTP' }, { value: Protocol.https, label: 'HTTPS' }]} />
                </Form.Item>
              </Col>
              <Col xs={24} sm={12} md={6}>
                <Form.Item name="port" label={t('listeners.localPort')} initialValue={80} rules={[{ required: true }]}>
                  <InputNumber min={1} max={65535} precision={0} style={{ width: '100%' }} />
                </Form.Item>
              </Col>
              <Col xs={24} sm={12} md={6}>
                <Form.Item name="enabled" label={t('listeners.enable')} valuePropName="checked" initialValue={true}>
                  <Switch />
                </Form.Item>
              </Col>
              <Col xs={24} sm={12} md={6}>
                <Form.Item>
                  <Button type="primary" icon={<PlusOutlined />} onClick={addListener}>{t('listeners.addListener')}</Button>
                </Form.Item>
              </Col>
            </Row>
          </Form>
        </SectionCard>

        {/* 监听为卡片列表无统一表头：筛选不进列头漏斗，改 ListToolbar 置于列表卡之上（搜索左 / 协议+状态+刷新右） */}
        <ListToolbar
          search={
            <Input
              allowClear
              aria-label="搜索监听"
              placeholder="搜索端口/协议"
              value={keyword}
              onChange={(e) => setKeyword(e.target.value)}
              style={{ width: 220 }}
            />
          }
          extra={
            <>
              <Select
                aria-label="按协议筛选监听"
                value={protocolFilter}
                onChange={setProtocolFilter}
                style={{ width: 100 }}
                options={[
                  { value: 'all', label: '全部' },
                  { value: Protocol.http, label: 'HTTP' },
                  { value: Protocol.https, label: 'HTTPS' },
                ]}
              />
              <Select
                aria-label="按状态筛选监听"
                value={statusFilter}
                onChange={setStatusFilter}
                style={{ width: 100 }}
                options={[
                  { value: 'all', label: '全部' },
                  { value: 'enabled', label: '启用' },
                  { value: 'disabled', label: '停用' },
                ]}
              />
              <Tooltip title="刷新">
                <Button
                  icon={<RedoOutlined />}
                  aria-label="刷新监听数据"
                  onClick={() => { run(); runRoutes(); fetchTlsEntries().then(applyTlsEntries); }}
                />
              </Tooltip>
            </>
          }
        />
        <SectionCard
          title="监听列表"
        >
          {filteredListeners.length > 0 ? (
            <Space direction="vertical" size={GAP} style={{ width: '100%' }}>
              {filteredListeners.map((l) => {
                const entry = tlsMap[listenerKey(l)];
                const policy = entry?.policy;
                return (
                  // 内层分组用 SubSection 透明节区，禁止卡中卡（§1.3.5）
                  <SubSection
                    key={`${l.protocol}-${l.port}`}
                    title={`${l.protocol} :${l.port}`}
                    extra={
                      <Space>
                        <Button icon={<SettingOutlined />} onClick={() => openTlsModal(l)}>TLS/协议设置</Button>
                        <Switch checked={l.enabled} onChange={(v) => toggleListener(l.port, l.protocol, v)} />
                        <Button danger icon={<DeleteOutlined />} onClick={() => removeListener(l.port, l.protocol)}>{t('listeners.remove')}</Button>
                      </Space>
                    }
                  >
                    {policy && (
                      <Space size={[4, 4]} wrap style={{ marginBottom: 8 }}>
                        {l.protocol === Protocol.https && <Tag color="purple">TLS ≥ {policy.tlsMinVersion === 'TLSv1_3' ? '1.3' : '1.2'}</Tag>}
                        {policy.hsts && <Tag color="green">HSTS</Tag>}
                        {policy.http2 && <Tag color="blue">HTTP/2</Tag>}
                        {policy.http3 && <Tag color="geekblue">HTTP/3</Tag>}
                        {policy.mtlsEnabled && <Tag color="orange">mTLS{policy.caSecret ? `（CA: ${policy.caSecret}）` : ''}</Tag>}
                        {entry?.source === 'api'
                          ? <Tag color="cyan" title={entry?.backendSource ? `配置来源：${entry.backendSource}` : undefined}>服务端</Tag>
                          : <Tag color="warning" title={entry?.message}>本地兜底 · 网关级生效需部署配置</Tag>}
                      </Space>
                    )}
                    <Table
                      loading={loading}
                      dataSource={domainsFor(l)}
                      rowKey="name"
                      columns={domainColumns(l)}
                      size="middle"
                      pagination={false}
                      locale={{ emptyText: <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} className="hg-empty-list" /> }}
                      expandable={{
                        expandedRowRender: (d) => (
                          // 嵌套后端表 small→middle；空态 Empty simple + 固定高（§3.5）
                          <Table
                            dataSource={routesForDomain(d.name)}
                            rowKey="name"
                            columns={backendColumns}
                            size="middle"
                            pagination={false}
                            locale={{ emptyText: <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description={t('listeners.noBackend')} className="hg-empty-section" /> }}
                          />
                        ),
                      }}
                    />
                  </SubSection>
                );
              })}
            </Space>
          ) : (
            <Empty
              image={Empty.PRESENTED_IMAGE_SIMPLE}
              className="hg-empty-list"
              description={listeners.length === 0 ? '暂无监听' : '没有匹配的监听'}
            />
          )}
        </SectionCard>

        {/* 页底辅助说明统一 12px（§3.5） */}
        <Typography.Text type="secondary" style={{ fontSize: 12 }}>{t('listeners.selectHint')}</Typography.Text>
        <Typography.Text type="secondary" style={{ fontSize: 12 }}>{t('listeners.note')}</Typography.Text>
      </Space>

      <Modal
        title={tlsEditing ? `TLS/协议设置 - ${tlsEditing.protocol}:${tlsEditing.port}` : 'TLS/协议设置'}
        open={tlsOpen}
        onOk={saveTlsPolicy}
        onCancel={() => setTlsOpen(false)}
        okText="保存"
        cancelText="取消"
        width={MODAL_W.form}
        forceRender
        loading={tlsLoading}
        confirmLoading={tlsSaving}
        okButtonProps={{ disabled: tlsLoading }}
      >
        {tlsModalMeta?.source === 'local' && (
          <Alert
            type="warning"
            showIcon
            style={{ marginBottom: GAP }}
            message="TLS 接口不可用，已启用本地兜底"
            description={`${tlsModalMeta.message || ''}以下配置仅保存在浏览器 localStorage（${TLS_LS_KEY}），不会下发到网关；网关级生效需部署配置（Gateway/EnvoyFilter 的 TLS 参数）。`}
          />
        )}
        {tlsModalMeta?.source === 'api' && (
          <Alert
            type="info"
            showIcon
            style={{ marginBottom: GAP }}
            message="TLS/协议设置将保存到服务端"
            description={`通过 GET/PUT /v1/listeners/{key}/tls 读写；若接口不可用将自动回退到浏览器本地缓存。${tlsModalMeta.backendSource ? `配置来源：${tlsModalMeta.backendSource}。` : ''}`}
          />
        )}
        {tlsEditing && tlsEditing.protocol !== Protocol.https && (
          <Alert type="info" showIcon style={{ marginBottom: GAP }} message="当前为 HTTP 监听：TLS 最低版本/mTLS 不适用（后端会忽略）；HTTP/2、HTTP/3、HSTS 为全局配置，所有监听共用。" />
        )}
        <Form form={tlsForm} layout="vertical">
          <Form.Item name="tlsMinVersion" label="TLS 最低版本" rules={[{ required: true }]}>
            <Select disabled={!tlsHttpsEditing} options={[{ value: 'TLSv1_2', label: 'TLS 1.2' }, { value: 'TLSv1_3', label: 'TLS 1.3' }]} />
          </Form.Item>
          <Form.Item name="hsts" label="HSTS（Strict-Transport-Security）" valuePropName="checked">
            <Switch />
          </Form.Item>
          <Form.Item name="http2" label="HTTP/2" valuePropName="checked">
            <Switch />
          </Form.Item>
          <Form.Item name="http3" label="HTTP/3（QUIC）" valuePropName="checked">
            <Switch />
          </Form.Item>
          <Form.Item name="mtlsEnabled" label="mTLS（双向认证）" valuePropName="checked">
            <Switch disabled={!tlsHttpsEditing} />
          </Form.Item>
          <Form.Item
            name="caSecret"
            label="CA 证书（校验客户端证书）"
            tooltip="复用现有 TLS 证书列表；证书名作为 mtls.caSecret 下发；证书轮换后需重新保存以刷新"
            dependencies={['mtlsEnabled']}
            rules={[
              ({ getFieldValue }) => ({ required: !!getFieldValue('mtlsEnabled'), message: '开启 mTLS 时必须选择 CA 证书' }),
              ({ getFieldValue }) => ({
                // 后端按 K8s Secret 名（DNS subdomain，≤253 字符）校验 caSecret，这里前置拦截，避免 400
                validator: (_: any, value: string) => {
                  if (!getFieldValue('mtlsEnabled') || !value) return Promise.resolve();
                  if (value.length > 253 || !/^[a-z0-9]([-a-z0-9]*[a-z0-9])?(\.[a-z0-9]([-a-z0-9]*[a-z0-9])?)*$/.test(value)) {
                    return Promise.reject(new Error('CA 证书名需符合 K8s Secret 命名：小写字母/数字/-/.，以字母数字开头结尾，不超过 253 字符'));
                  }
                  return Promise.resolve();
                },
              }),
            ]}
          >
            <Select
              allowClear
              showSearch
              disabled={!mtlsOn || !tlsHttpsEditing}
              placeholder={mtlsOn ? '请选择 CA 证书' : '开启 mTLS 后可选'}
              options={certList.map((c) => ({ value: c.name, label: c.name }))}
              notFoundContent="暂无证书，请先在 TLS 证书页创建"
            />
          </Form.Item>
        </Form>
      </Modal>

      <Modal
        title="连接超时（全局 · WS/长连接）"
        open={connOpen}
        onOk={saveConnSettings}
        onCancel={() => setConnOpen(false)}
        width={MODAL_W.form}
        confirmLoading={connSaving}
        okButtonProps={{ disabled: connLoading || !connMeta || connMeta.writable === false }}
      >
        <Alert
          type="info"
          showIcon
          style={{ marginBottom: GAP }}
          message="空闲超时决定 WebSocket/SSE/长连接静默多久被断开；0=不限；对所有监听全局生效。"
          description={connMeta?.note}
        />
        {connMeta?.writable === false && (
          <Alert type="warning" showIcon style={{ marginBottom: GAP }} message={connMeta.message || '后端不可写。'} />
        )}
        <Form form={connForm} layout="vertical">
          <Form.Item
            name="idleTimeout"
            label="空闲超时（秒）"
            tooltip="WS/SSE 双向无数据超过该值即断开；0=不限；最大 86400"
            rules={[{ required: true, type: 'number', min: 0, max: 86400, message: '请输入 0-86400 秒' }]}
          >
            <InputNumber min={0} max={86400} precision={0} style={{ width: 200 }} addonAfter="秒" />
          </Form.Item>
          {/* 预设按钮去 small→34（控件高度豁免仅表内 inline，§1.3.13） */}
          <Space wrap style={{ marginBottom: GAP }}>
            {[{ v: 180, l: '3分钟' }, { v: 600, l: '10分钟' }, { v: 1800, l: '30分钟' }, { v: 3600, l: '1小时' }, { v: 0, l: '不限' }].map((p) => (
              <Button key={p.v} onClick={() => connForm.setFieldValue('idleTimeout', p.v)}>{p.l}</Button>
            ))}
          </Space>
          <Form.Item
            name="routeTimeout"
            label="请求总超时（秒）"
            tooltip="请求总时长上限；0=不限（WS 建议保持 0）"
            rules={[{ required: true, type: 'number', min: 0, max: 86400, message: '请输入 0-86400 秒' }]}
          >
            <InputNumber min={0} max={86400} precision={0} style={{ width: 200 }} addonAfter="秒" />
          </Form.Item>
        </Form>
      </Modal>

      <Modal
        title="XFF 配置（全局 · X-Forwarded-For）"
        open={xffOpen}
        onOk={saveXffSettings}
        onCancel={() => setXffOpen(false)}
        okText="保存"
        cancelText="取消"
        width={MODAL_W.form}
        confirmLoading={xffSaving}
        okButtonProps={{ disabled: xffLoading || !xffMeta || xffMeta.writable === false }}
      >
        <Alert
          type="info"
          showIcon
          style={{ marginBottom: GAP }}
          message="XFF 处理对所有监听全局生效；通过 GET/PUT /v1/listeners/xff 读写。"
          description="X-Client-IP 取自 XFF 经信任跳数推导的真实 IP；X-True-IP 为与网关建连的对端 IP；rewrite 模式会把 X-Forwarded-For 覆盖为真实 IP。"
        />
        {!xffLoading && !xffMeta && (
          <Alert
            type="warning"
            showIcon
            style={{ marginBottom: GAP }}
            message="XFF 接口不可用（404）：后端尚未提供 /v1/listeners/xff 端点，保存已禁用，请先部署最新后端。"
          />
        )}
        {xffMeta?.writable === false && (
          <Alert type="warning" showIcon style={{ marginBottom: GAP }} message={xffMeta.message || '后端不可写，保存已禁用。'} />
        )}
        <Form form={xffForm} layout="vertical">
          <Form.Item name="enabled" label="开启 XFF 处理" valuePropName="checked" initialValue={false}>
            <Switch />
          </Form.Item>
          <Form.Item name="mode" label="XFF 改写模式" initialValue="append" rules={[{ required: true }]}>
            <Select
              options={[
                { value: 'append', label: '追加建连IP（默认）' },
                { value: 'preserve', label: '保留原始XFF' },
                { value: 'rewrite', label: '改写为真实客户端IP' },
              ]}
            />
          </Form.Item>
          <Form.Item
            name="trustedHops"
            label="信任代理跳数"
            tooltip="WAF/CDN 等前置代理层数，用于从 XFF 推导真实 IP"
            initialValue={1}
            rules={[{ required: true, type: 'number', min: 0, max: 10, message: '请输入 0-10 的整数' }]}
          >
            <InputNumber min={0} max={10} precision={0} style={{ width: 200 }} addonAfter="跳" />
          </Form.Item>
          <Form.Item name="insertClientIp" label="插入 X-Client-IP（真实客户端 IP）" valuePropName="checked" initialValue={false}>
            <Switch />
          </Form.Item>
          <Form.Item name="insertTrueIp" label="插入 X-True-IP（直连建连 IP）" valuePropName="checked" initialValue={false}>
            <Switch />
          </Form.Item>
        </Form>
      </Modal>

      <Modal
        title="ESA 真实客户端 IP 识别（全局 · 前置 CDN/ESA）"
        open={esaOpen}
        onOk={saveEsaSettings}
        onCancel={() => setEsaOpen(false)}
        okText="保存"
        cancelText="取消"
        width={MODAL_W.form}
        confirmLoading={esaSaving}
        okButtonProps={{ disabled: esaLoading || !esaMeta || esaMeta.writable === false }}
      >
        <Alert
          type="info"
          showIcon
          style={{ marginBottom: GAP }}
          message="浏览器与网关之间存在阿里云 ESA/CDN 时，用于识别 ESA 传递的访客真实 IP。"
          description="开启后在 HTTP 过滤器链最前插入 Lua 过滤器：当配置头携带合法 IP 时，重写 x-envoy-external-address 与 X-Forwarded-For 为该 IP，geo-ip / WAF / 限流 / X-Client-IP 注入即时识别真实访客。访问日志的客户端 IP 字段同步切换为该头解析值（该字段在网关重启/重载后生效）。无该头的请求保持原有 XFF 行为。"
        />
        {!esaLoading && !esaMeta && (
          <Alert
            type="warning"
            showIcon
            style={{ marginBottom: GAP }}
            message="ESA 真实 IP 接口不可用（404）：后端尚未提供 /v1/listeners/esa-realip 端点，保存已禁用，请先部署最新后端。"
          />
        )}
        {esaMeta?.writable === false && (
          <Alert type="warning" showIcon style={{ marginBottom: GAP }} message={esaMeta.message || '后端不可写，保存已禁用。'} />
        )}
        <Form form={esaForm} layout="vertical">
          <Form.Item name="enabled" label="开启 ESA 真实 IP 识别" valuePropName="checked" initialValue={false}>
            <Switch />
          </Form.Item>
          <Form.Item
            name="headerName"
            label="ESA 真实 IP 请求头"
            tooltip="ESA 控制台「回源请求头」中携带访客 IP 的头名称，默认 ali-real-client-ip"
            initialValue="ali-real-client-ip"
            rules={[{ required: true, pattern: /^[A-Za-z0-9-]{1,64}$/, message: '仅允许字母/数字/连字符，1-64 位' }]}
          >
            <Input placeholder="ali-real-client-ip" style={{ width: 280 }} />
          </Form.Item>
        </Form>
      </Modal>
    </PageContainer>
  );
};

export default ListenerList;
