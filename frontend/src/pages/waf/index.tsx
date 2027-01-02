import { SafetyOutlined, ThunderboltOutlined, FileProtectOutlined, StopOutlined, ExperimentOutlined, ReloadOutlined, FileTextOutlined, DashboardOutlined, CheckCircleOutlined, SearchOutlined, DeleteOutlined } from '@ant-design/icons';
import { Alert, Button, Col, Empty, Input, InputNumber, message, Radio, Row, Select, Space, Spin, Switch, Tag, Typography } from 'antd';
import { Column } from '@ant-design/charts';
import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { PageContainer } from '@ant-design/pro-components';
import { useTranslation } from 'react-i18next';
import ChartCard from '@/components/ChartCard';
import FilterTable from '@/components/FilterTable';
import ListToolbar from '@/components/ListToolbar';
import SectionCard from '@/components/SectionCard';
import StatCard from '@/components/StatCard';
import IconAction from '@/components/IconAction';
import { DESC_COLOR, GAP, GUTTER } from '@/components/tokens';
import { getChartSemantic } from '@/components/chartPalette';
import { getWafConfig, getWafLogs, getWafStats, getWafTop, putWafConfig, testWaf, WafConfig, WafLogEntry, WafScope, WafFailStrategy, WafTopEntry, WafTopWindow } from '@/services/waf';
import { getGatewayDomains } from '@/services/domain';
import { getGatewayRoutes } from '@/services/route';

const TEMPLATES: { label: string; rule: string }[] = [
  { label: 'SQL 注入片段', rule: 'SecRule ARGS "@rx (?i:(select|union|insert|update|delete|drop)\\s)" "id:9001,phase:2,deny,status:403"' },
  { label: 'XSS 片段', rule: 'SecRule ARGS "@rx (?i:<script|onerror=|onload=)" "id:9002,phase:2,deny,status:403"' },
  { label: '路径穿越', rule: 'SecRule REQUEST_URI "@rx \\.\\./" "id:9003,phase:1,deny,status:403"' },
  { label: '敏感路径 /admin', rule: 'SecRule REQUEST_URI "@streq /admin" "id:9004,phase:1,t:lowercase,deny,status:403"' },
  { label: '扫描器 UA', rule: 'SecRule REQUEST_HEADERS:User-Agent "@rx (?i:(nikto|sqlmap|nmap|masscan))" "id:9005,phase:1,deny,status:403"' },
];

const scalar = (res: any): number | null => {
  const r = res && res.data && res.data.result;
  if (!r || !r.length || !r[0].value) return null;
  return parseFloat(r[0].value[1]);
};

interface WhitelistEntry {
  kind: 'path' | 'ruleId';
  value: string;
}

const WHITELIST_ID_MIN = 9500;
const WHITELIST_ID_MAX = 9599;

// 从 SecLang 规则中还原白名单条目：路径白名单（95xx + ctl:ruleEngine=Off）与规则排除（SecRuleUpdateActionById ... pass）
const parseWhitelistRule = (rule: string): WhitelistEntry | null => {
  const r = (rule || '').trim();
  const byId = /^SecRuleUpdateActionById\s+(\d+)\s+pass$/.exec(r);
  if (byId) return { kind: 'ruleId', value: byId[1] };
  const pathRule = /^SecRule\s+REQUEST_URI\s+"@beginsWith\s+([^"]+)"\s+"([^"]*)"$/.exec(r);
  if (pathRule && /\bid:95\d{2}\b/.test(pathRule[2]) && /ctl:ruleEngine=Off/.test(pathRule[2])) {
    return { kind: 'path', value: pathRule[1] };
  }
  return null;
};

// 加载时把白名单生成规则从主规则列表中剔除，单独还原为白名单条目
const splitWhitelist = (secRules: string[]): { main: string[]; whitelist: WhitelistEntry[] } => {
  const main: string[] = [];
  const whitelist: WhitelistEntry[] = [];
  (secRules || []).forEach((r) => {
    const entry = parseWhitelistRule(r);
    if (entry) { whitelist.push(entry); } else { main.push(r); }
  });
  return { main, whitelist };
};

// 保存时把白名单条目生成 SecLang 规则；路径规则 id 从 9500 递增，跳过主规则已占用的 id 避免冲突
const buildWhitelistRules = (entries: WhitelistEntry[], mainRules: string[]): string[] => {
  const used = new Set<number>();
  (mainRules || []).forEach((r) => {
    const m = /\bid:(\d+)/.exec(r);
    if (m) used.add(parseInt(m[1], 10));
  });
  let nextId = WHITELIST_ID_MIN;
  const allocId = (): number => {
    while (used.has(nextId)) nextId += 1;
    if (nextId > WHITELIST_ID_MAX) throw new Error('路径白名单条目过多：9500-9599 的 id 已用尽');
    const id = nextId;
    used.add(id);
    nextId += 1;
    return id;
  };
  return entries.map((e) => (e.kind === 'path'
    ? `SecRule REQUEST_URI "@beginsWith ${e.value}" "id:${allocId()},phase:1,pass,ctl:ruleEngine=Off"`
    : `SecRuleUpdateActionById ${e.value} pass`));
};

const Waf: React.FC = () => {
  const { t } = useTranslation();
  const [cfg, setCfg] = useState<WafConfig | null>(null);
  const [rules, setRules] = useState<string[]>([]);
  const [enabled, setEnabled] = useState(false);
  const [mode, setMode] = useState<'on' | 'detection' | 'off'>('on');
  const [useCRS, setUseCRS] = useState(false);
  const [scope, setScope] = useState<WafScope>('global');
  const [target, setTarget] = useState<string | null>(null);
  const [failStrategy, setFailStrategy] = useState<WafFailStrategy>('FAIL_OPEN');
  const [whitelist, setWhitelist] = useState<WhitelistEntry[]>([]);
  const [domainOptions, setDomainOptions] = useState<{ value: string; label: string }[]>([]);
  const [routeOptions, setRouteOptions] = useState<{ value: string; label: string }[]>([]);
  const [stats, setStats] = useState<{ rate: number | null; total: number | null }>({ rate: null, total: null });
  const [saving, setSaving] = useState(false);
  // 页级配置加载 Spin（峰巢对齐 §3.13：补页级 loading）
  const [cfgLoading, setCfgLoading] = useState(false);
  const [test, setTest] = useState({ host: 'vuln.sunglowsec.com', path: '/admin', method: 'GET', body: '' });
  const [testResult, setTestResult] = useState<{ status: number; blocked: boolean } | null>(null);
  const [logs, setLogs] = useState<WafLogEntry[]>([]);
  const [logsLoading, setLogsLoading] = useState(false);
  // 拦截明细筛选：关键字（host/path/route/method）与方法（全部/GET/POST/PUT/DELETE/其它）
  const [logKeyword, setLogKeyword] = useState('');
  const [logMethod, setLogMethod] = useState('all');
  const [topWindow, setTopWindow] = useState<WafTopWindow>('1h');
  const [top, setTop] = useState<WafTopEntry[]>([]);
  const [topLoading, setTopLoading] = useState(false);
  const [alertThreshold, setAlertThreshold] = useState<number>(() => {
    if (typeof window === 'undefined') return 0;
    const v = parseFloat(localStorage.getItem('waf-alert-threshold') || '0');
    return Number.isFinite(v) && v >= 0 ? v : 0;
  });

  const needTarget = scope !== 'global' && !target;

  const load = useCallback(async () => {
    if (scope !== 'global' && !target) {
      // 尚未选择目标：不拉取配置，避免展示/保存错误作用域的配置
      setCfg(null);
      setEnabled(false);
      setMode('on');
      setUseCRS(false);
      setFailStrategy('FAIL_OPEN');
      setRules([]);
      setWhitelist([]);
      setCfgLoading(false);
      return;
    }
    setCfgLoading(true);
    try {
      const c = await getWafConfig(scope, scope === 'global' ? null : target);
      setCfg(c);
      setEnabled(!!c.enabled);
      setMode(c.mode || 'on');
      setUseCRS(!!c.useCRS);
      setFailStrategy(c.failStrategy || 'FAIL_OPEN');
      const parsed = splitWhitelist(c.secRules || []);
      setRules(parsed.main);
      setWhitelist(parsed.whitelist);
      try {
        const s = await getWafStats();
        setStats({ rate: scalar(s.rate), total: scalar(s.total24h) });
      } catch (e) { /* stats optional */ }
    } finally {
      setCfgLoading(false);
    }
  }, [scope, target]);

  useEffect(() => { load(); }, [load]);

  useEffect(() => {
    getGatewayDomains()
      .then((ds) => setDomainOptions((ds || []).map((d) => ({ value: d.name, label: d.name }))))
      .catch(() => { /* 域名列表加载失败不阻塞页面 */ });
    getGatewayRoutes()
      .then((rs) => {
        const list = Array.isArray(rs) ? rs : ((rs && rs.data) || []);
        setRouteOptions(list.map((r) => ({ value: r.name, label: r.name })));
      })
      .catch(() => { /* 路由列表加载失败不阻塞页面 */ });
  }, []);

  const loadLogs = useCallback(async () => {
    setLogsLoading(true);
    try {
      const res = await getWafLogs(50);
      setLogs(Array.isArray(res) ? res : []);
    } catch (e) { /* interceptor shows error */ }
    setLogsLoading(false);
  }, []);

  const loadTop = useCallback(async (w: WafTopWindow) => {
    setTopLoading(true);
    try {
      const res = await getWafTop(w);
      const list = Array.isArray(res) ? [...res] : [];
      list.sort((a, b) => (Number(b.count) || 0) - (Number(a.count) || 0));
      setTop(list);
    } catch (e) { /* interceptor shows error */ }
    setTopLoading(false);
  }, []);

  useEffect(() => { loadLogs(); }, [loadLogs]);

  useEffect(() => { loadTop(topWindow); }, [topWindow, loadTop]);

  // 每 30s 轮询拦截统计（复用概览 stats），用于告警阈值联动
  useEffect(() => {
    const timer = setInterval(async () => {
      try {
        const s = await getWafStats();
        setStats({ rate: scalar(s.rate), total: scalar(s.total24h) });
      } catch (e) { /* stats optional */ }
    }, 30000);
    return () => clearInterval(timer);
  }, []);

  const rateExceeded = alertThreshold > 0 && (stats.rate ?? 0) > alertThreshold;

  // 拦截明细筛选：关键字不区分大小写匹配 host/path/route/method；方法筛选中其余方法归为「其它」
  const filteredLogs = useMemo(() => {
    const kw = logKeyword.trim().toLowerCase();
    return logs.filter((r) => {
      if (kw) {
        const hit = [r.host, r.path, r.route, r.method].some((v) => String(v || '').toLowerCase().includes(kw));
        if (!hit) return false;
      }
      if (logMethod === 'all') return true;
      const m = (r.method || '').trim().toUpperCase();
      if (logMethod === 'other') return !['GET', 'POST', 'PUT', 'DELETE'].includes(m);
      return m === logMethod;
    });
  }, [logs, logKeyword, logMethod]);
  const hasLogFilter = logKeyword.trim() !== '' || logMethod !== 'all';

  // 按服务聚合（跨集群求和）并按拦截次数降序，供 Top 柱状图展示
  const topByService = useMemo(() => {
    const sums = new Map<string, number>();
    (top || []).forEach((t) => {
      const key = t.service || '-';
      sums.set(key, (sums.get(key) || 0) + (Number(t.count) || 0));
    });
    const list: { service: string; count: number }[] = [];
    sums.forEach((count, service) => list.push({ service, count }));
    return list.sort((a, b) => b.count - a.count);
  }, [top]);

  const onThresholdChange = (v: number | null) => {
    const n = typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : 0;
    setAlertThreshold(n);
    try { localStorage.setItem('waf-alert-threshold', String(n)); } catch (e) { /* 存储失败忽略 */ }
  };

  const validate = (rs: string[]): string | null => {
    const ids = new Set<string>();
    for (let i = 0; i < rs.length; i++) {
      const r = rs[i].trim();
      if (!r.startsWith('Sec')) return `规则 #${i + 1} 必须以 Sec 指令开头`;
      if ((r.match(/"/g) || []).length % 2 !== 0) return `规则 #${i + 1} 双引号不配平`;
      const m = /\bid:(\d+)/.exec(r);
      if (m) {
        if (ids.has(m[1])) return `规则 id ${m[1]} 重复（#${i + 1}）`;
        ids.add(m[1]);
      }
    }
    return null;
  };

  const save = async () => {
    if (needTarget) { message.warning('请先选择作用域目标（域名/路由）'); return; }
    const entries: WhitelistEntry[] = [];
    for (let i = 0; i < whitelist.length; i++) {
      const w = whitelist[i];
      const v = (w.value || '').trim();
      if (!v) { message.error(`白名单 #${i + 1} 的值不能为空`); return; }
      if (w.kind === 'ruleId' && !/^\d+$/.test(v)) { message.error(`白名单 #${i + 1} 的规则 ID 必须为数字`); return; }
      if (w.kind === 'path' && /["\r\n]/.test(v)) { message.error(`白名单 #${i + 1} 的路径不能包含双引号或换行`); return; }
      entries.push({ kind: w.kind, value: v });
    }
    let whitelistRules: string[];
    try {
      whitelistRules = buildWhitelistRules(entries, rules);
    } catch (e: any) {
      message.error(e && e.message ? e.message : '白名单规则生成失败');
      return;
    }
    const merged = [...rules, ...whitelistRules];
    const err = validate(merged);
    if (err) { message.error(err); return; }
    setSaving(true);
    try {
      const c = await putWafConfig({
        enabled, mode, useCRS, secRules: merged,
        scope, target: scope === 'global' ? null : target, failStrategy,
      });
      setCfg(c);
      const parsed = splitWhitelist((c && c.secRules) || merged);
      setRules(parsed.main);
      setWhitelist(parsed.whitelist);
      message.success('WAF 配置已下发');
    } catch (e) { /* interceptor shows error */ }
    setSaving(false);
  };

  const runTest = async () => {
    try {
      const r = await testWaf(test);
      setTestResult(r);
    } catch (e) { /* interceptor */ }
  };

  // 拦截明细一键加白：按现有白名单格式生成路径前缀条目（保存时统一生成 ctl:ruleEngine=Off 规则），
  // 复用白名单保存/下发逻辑。现有格式无 host 维度，host 仅作为来源提示；路径白名单对当前作用域内全部域名生效。
  const addToWhitelist = (r: WafLogEntry) => {
    const path = (r.path || '').trim();
    if (!path) { message.warning('该拦截记录无路径，无法加白'); return; }
    if (/["\r\n]/.test(path)) { message.error('路径包含双引号或换行，无法加白'); return; }
    const covered = whitelist.some((w) => w.kind === 'path' && !!w.value && (path === w.value || path.startsWith(w.value)));
    if (covered) { message.info(`路径 ${path} 已在白名单中（或已被现有前缀覆盖）`); return; }
    setWhitelist((prev) => [...prev, { kind: 'path', value: path }]);
    message.success(`已加入路径白名单：${path}（来自 ${r.host || '-'} 的拦截记录），请点击「保存并下发」生效`);
  };

  const modeTag = mode === 'on' ? <Tag color="green">拦截</Tag> : mode === 'detection' ? <Tag color="orange">观察</Tag> : <Tag>关闭</Tag>;

  return (
    <PageContainer>
      {/* 描述迁移：PageContainer content 被壳层隐藏，改内容顶部 12px 说明行（契约 §1.3.1） */}
      <div style={{ fontSize: 12, color: DESC_COLOR, lineHeight: 1.5, marginBottom: GAP }}>
        WAF 引擎开关、模式与作用域配置，规则测试、自定义规则与白名单管理，拦截明细与 Top 服务排行。
      </div>
      {/* 页级加载统一 Spin（契约 §1.3.6） */}
      <Spin spinning={cfgLoading}>
      {rateExceeded && (
        <Alert type="error" showIcon style={{ marginBottom: GAP }}
          message="WAF 拦截速率超阈值"
          description={`当前拦截速率 ${(stats.rate ?? 0).toFixed(3)}/s，告警阈值 ${alertThreshold}/s，请关注下方拦截明细与 Top 服务。`} />
      )}
      {/* Row gutter 统一 GUTTER（§1.4 裁定） */}
      <Row gutter={GUTTER}>
        <Col xs={12} sm={8} lg={4}>
          <StatCard icon={<SafetyOutlined />} tone={enabled ? 'green' : 'red'} title="防护状态" value={enabled ? '开启' : '关闭'} subnote="WAF 引擎开关" />
        </Col>
        <Col xs={12} sm={8} lg={4}>
          <StatCard icon={<ThunderboltOutlined />} tone={mode === 'on' ? 'green' : mode === 'detection' ? 'orange' : 'blue'} title="模式" value={modeTag} />
        </Col>
        <Col xs={12} sm={8} lg={4}>
          <StatCard icon={<FileProtectOutlined />} tone={useCRS ? 'green' : 'blue'} title="OWASP CRS" value={useCRS ? '开启' : '关闭'} subnote="内置规则集" />
        </Col>
        <Col xs={12} sm={8} lg={4}>
          <StatCard icon={<FileTextOutlined />} tone="blue" title="自定义规则数" value={rules.length} subnote="不含白名单条目" />
        </Col>
        <Col xs={12} sm={8} lg={4}>
          <StatCard icon={<StopOutlined />} tone="red" title="24h 拦截" value={(stats.total ?? 0).toLocaleString(undefined, { maximumFractionDigits: 0 })} />
        </Col>
        <Col xs={12} sm={8} lg={4}>
          <StatCard
            icon={<DashboardOutlined />}
            tone={rateExceeded ? 'red' : 'blue'}
            title="拦截速率"
            value={`${(stats.rate ?? 0).toLocaleString(undefined, { minimumFractionDigits: 3, maximumFractionDigits: 3 })}/s`}
            subnote={alertThreshold > 0 ? `告警阈值 ${alertThreshold}/s` : undefined}
          />
        </Col>
      </Row>

      <Space size={8} wrap style={{ marginTop: GAP }}>
        <Tag color="blue">作用域：{scope === 'global' ? '全局' : `${scope === 'domain' ? '域名' : '路由'} ${target || '（未选择）'}`}</Tag>
        <Tag color={failStrategy === 'FAIL_CLOSE' ? 'orange' : 'green'}>失败策略：{failStrategy === 'FAIL_CLOSE' ? 'FAIL_CLOSE（拦截）' : 'FAIL_OPEN（放行）'}</Tag>
      </Space>

      <Row gutter={GUTTER} style={{ marginTop: GAP }}>
        {/* 固定 span 补响应式断点（契约 §1.3.11） */}
        <Col xs={24} lg={12}>
          <SectionCard title="基础配置" description="引擎开关、模式、作用域与失败策略">
            <Space direction="vertical" size={12} style={{ width: '100%' }}>
              <Space><span>启用 WAF</span><Switch checked={enabled} onChange={setEnabled} /></Space>
              <Space><span>引擎模式</span>
                <Radio.Group value={mode} onChange={(e) => setMode(e.target.value)}>
                  <Radio.Button value="on">拦截</Radio.Button>
                  <Radio.Button value="detection">观察</Radio.Button>
                  <Radio.Button value="off">关闭</Radio.Button>
                </Radio.Group>
              </Space>
              <Space><span>OWASP CRS</span><Switch checked={useCRS} onChange={setUseCRS} /></Space>
              <Space><span>作用域</span>
                <Select value={scope} style={{ width: 160 }}
                  onChange={(v) => { setScope(v as WafScope); setTarget(null); }}
                  options={[{ value: 'global', label: '全局' }, { value: 'domain', label: '域名' }, { value: 'route', label: '路由' }]} />
              </Space>
              {scope !== 'global' && (
                <Space><span>{scope === 'domain' ? '目标域名' : '目标路由'}</span>
                  <Select value={target || undefined} placeholder={scope === 'domain' ? '请选择域名' : '请选择路由'}
                    style={{ width: 280 }} showSearch optionFilterProp="label"
                    onChange={(v) => setTarget(v)}
                    options={scope === 'domain' ? domainOptions : routeOptions} />
                </Space>
              )}
              <Space><span>失败策略</span>
                <Select value={failStrategy} style={{ width: 240 }}
                  onChange={(v) => setFailStrategy(v as WafFailStrategy)}
                  options={[{ value: 'FAIL_OPEN', label: 'FAIL_OPEN（放行）' }, { value: 'FAIL_CLOSE', label: 'FAIL_CLOSE（拦截）' }]} />
              </Space>
              <Space><span>告警阈值(403/s)</span>
                <InputNumber min={0} step={1} style={{ width: 140 }} value={alertThreshold} onChange={onThresholdChange} />
                <Typography.Text type="secondary">0 表示不告警，超阈值时页面顶部告警</Typography.Text>
              </Space>
              {failStrategy === 'FAIL_CLOSE' && (
                <Alert type="warning" showIcon message="FAIL_CLOSE 风险提示：WAF 引擎故障或超时时将拦截请求，可能导致业务不可用，请谨慎选择。" />
              )}
              {needTarget && (
                <Alert type="info" showIcon message="请先选择目标域名/路由，选择后自动加载对应作用域的配置。" />
              )}
              <Alert type="info" showIcon message="观察模式只记录不拦截，建议上线前先观察调误报。" />
              <Button type="primary" loading={saving} disabled={needTarget} onClick={save}>保存并下发</Button>
            </Space>
          </SectionCard>
        </Col>
        <Col xs={24} lg={12}>
          <SectionCard title="规则测试" description="发送探针请求验证规则拦截效果" extra={<ExperimentOutlined />}>
            <Space direction="vertical" size={8} style={{ width: '100%' }}>
              <Input addonBefore="Host" value={test.host} onChange={(e) => setTest({ ...test, host: e.target.value })} />
              <Space.Compact style={{ width: '100%' }}>
                <Select value={test.method} style={{ width: 100 }} onChange={(v) => setTest({ ...test, method: v })} options={[{ value: 'GET' }, { value: 'POST' }]} />
                <Input value={test.path} onChange={(e) => setTest({ ...test, path: e.target.value })} />
              </Space.Compact>
              {test.method === 'POST' && <Input.TextArea rows={2} placeholder="请求 body" value={test.body} onChange={(e) => setTest({ ...test, body: e.target.value })} />}
              <Button onClick={runTest}>发送探针</Button>
              {testResult && (
                <Alert type={testResult.blocked ? 'success' : 'warning'} showIcon
                  message={`状态码 ${testResult.status} · ${testResult.blocked ? '已被 WAF 拦截' : '未被拦截'}`} />
              )}
            </Space>
          </SectionCard>
        </Col>
      </Row>

      <SectionCard title="自定义规则（SecLang）" description="SecLang 规则，保存时与白名单一并下发" style={{ marginTop: GAP }}
        extra={
          <Space>
            <Select placeholder="添加预置模板" style={{ width: 180 }} value={null}
              onChange={(v) => { const t = TEMPLATES.find(x => x.label === v); if (t) setRules([...rules, t.rule]); }}
              options={TEMPLATES.map(t => ({ value: t.label, label: t.label }))} />
            <Button onClick={() => setRules([...rules, 'SecRule REQUEST_URI "@streq /blocked" "id:9000,phase:1,deny,status:403"'])}>新增规则</Button>
          </Space>
        }>
        <Space direction="vertical" size={8} style={{ width: '100%' }}>
          {rules.map((r, i) => (
            <Space.Compact key={i} style={{ width: '100%' }}>
              <Input.TextArea autoSize={{ minRows: 1, maxRows: 4 }} value={r} onChange={(e) => setRules(rules.map((x, j) => j === i ? e.target.value : x))} />
              {/* 表单行删除统一图标化（契约 §1.3.4） */}
              <IconAction icon={<DeleteOutlined />} tip={t('misc.delete')} danger onClick={() => setRules(rules.filter((_, j) => j !== i))} />
            </Space.Compact>
          ))}
          {/* 空态统一 Empty simple + 节区固定高（契约 §1.3.6） */}
          {rules.length === 0 && <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="暂无自定义规则，可添加预置模板或新增规则。" className="hg-empty-section" />}
        </Space>
        {/* 保存栏统一 .hg-save-bar（顶部虚线 + 右对齐，§1.4） */}
        <div className="hg-save-bar">
          <Button type="primary" loading={saving} disabled={needTarget} onClick={save}>保存并下发</Button>
        </div>
      </SectionCard>

      <SectionCard title={`白名单 / 排除（${whitelist.length}）`} description="路径白名单与规则排除，自动转换为 SecLang 规则" style={{ marginTop: GAP }}
        extra={
          <Space>
            <Button onClick={() => setWhitelist([...whitelist, { kind: 'path', value: '' }])}>新增路径白名单</Button>
            <Button onClick={() => setWhitelist([...whitelist, { kind: 'ruleId', value: '' }])}>新增规则排除</Button>
          </Space>
        }>
        <Space direction="vertical" size={8} style={{ width: '100%' }}>
          {whitelist.map((w, i) => (
            <Space.Compact key={i} style={{ width: '100%' }}>
              <Select value={w.kind} style={{ width: 140 }}
                onChange={(v) => setWhitelist(whitelist.map((x, j) => (j === i ? { ...x, kind: v as WhitelistEntry['kind'] } : x)))}
                options={[{ value: 'path', label: '路径前缀' }, { value: 'ruleId', label: '规则 ID' }]} />
              <Input value={w.value}
                placeholder={w.kind === 'path' ? '如 /healthz（前缀匹配，关闭该路径的规则引擎）' : '如 9001（将该规则动作改为 pass）'}
                onChange={(e) => setWhitelist(whitelist.map((x, j) => (j === i ? { ...x, value: e.target.value } : x)))} />
              {/* 表单行删除统一图标化（契约 §1.3.4） */}
              <IconAction icon={<DeleteOutlined />} tip={t('misc.delete')} danger onClick={() => setWhitelist(whitelist.filter((_, j) => j !== i))} />
            </Space.Compact>
          ))}
          {whitelist.length === 0 && (
            <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="暂无白名单条目。路径白名单生成 ctl:ruleEngine=Off 规则（id 从 9500 起）；规则排除生成 SecRuleUpdateActionById。" className="hg-empty-section" />
          )}
          <Alert type="info" showIcon message="白名单条目在保存时自动转换为 SecLang 规则，与自定义规则一并下发；路径白名单会关闭匹配路径上的规则引擎，请谨慎配置。" />
        </Space>
        <div className="hg-save-bar">
          <Button type="primary" loading={saving} disabled={needTarget} onClick={save}>保存并下发</Button>
        </div>
      </SectionCard>

      {/* 峰巢形态：拦截明细工具条在该卡之上，左关键字搜索，右刷新；方法筛选集成「方法」列头 */}
      <ListToolbar
        style={{ marginTop: GAP }}
        search={(
          <Input
            allowClear
            prefix={<SearchOutlined />}
            placeholder="搜索 Host / 路径 / 路由 / 方法"
            aria-label="搜索 Host、路径、路由或方法"
            value={logKeyword}
            onChange={(e) => setLogKeyword(e.target.value)}
            style={{ width: 240 }}
          />
        )}
        extra={<Button icon={<ReloadOutlined />} loading={logsLoading} onClick={loadLogs}>刷新</Button>}
      />
      <SectionCard title="拦截明细" description="近期 WAF 拦截日志明细">
        <FilterTable
          rowKey={(r, i) => `${r.time || ''}-${r.path || ''}-${i}`}
          size="middle"
          loading={logsLoading}
          dataSource={filteredLogs}
          pagination={{ pageSize: 10, showSizeChanger: false }}
          scroll={{ x: 1040 }}
          headerFilters={{
            method: (
              <Select
                value={logMethod}
                onChange={(v) => setLogMethod(v)}
                style={{ width: 120 }}
                options={[
                  { value: 'all', label: '全部' },
                  { value: 'GET', label: 'GET' },
                  { value: 'POST', label: 'POST' },
                  { value: 'PUT', label: 'PUT' },
                  { value: 'DELETE', label: 'DELETE' },
                  { value: 'other', label: '其它' },
                ]}
              />
            ),
          }}
          locale={{ emptyText: <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description={hasLogFilter ? '暂无匹配的拦截日志' : '暂无拦截日志'} className="hg-empty-list" /> }}
          columns={[
            { title: '时间', dataIndex: 'time', key: 'time', width: 180, render: (v: string) => v || '-' },
            { title: 'Host', dataIndex: 'host', key: 'host', width: 180, ellipsis: true, render: (v: string) => v || '-' },
            { title: '路径', dataIndex: 'path', key: 'path', ellipsis: true, render: (v: string) => v || '-' },
            { title: '路由', dataIndex: 'route', key: 'route', width: 140, ellipsis: true, render: (v: string) => v || '-' },
            { title: '方法', dataIndex: 'method', key: 'method', width: 80, render: (v: string) => v || '-' },
            { title: '状态', dataIndex: 'status', key: 'status', width: 80, render: (v: number) => (Number(v) === 403 ? <Tag color="red">403</Tag> : <Tag>{v ?? '-'}</Tag>) },
            { title: '上游', dataIndex: 'upstream', key: 'upstream', width: 160, ellipsis: true, render: (v: string) => v || '-' },
            {
              title: '操作', key: 'action', width: 60,
              render: (_: any, r: WafLogEntry) => (
                <IconAction icon={<CheckCircleOutlined />} tip="加白" disabled={needTarget} onClick={() => addToWhitelist(r)} />
              ),
            },
          ]}
        />
      </SectionCard>

      <ChartCard title="拦截 Top（按服务）" description="按服务聚合的拦截次数排行" style={{ marginTop: GAP }}
        extra={
          <Space>
            <Select value={topWindow} style={{ width: 120 }}
              onChange={(v) => setTopWindow(v as WafTopWindow)}
              options={[{ value: '1h', label: '近 1 小时' }, { value: '6h', label: '近 6 小时' }, { value: '24h', label: '近 24 小时' }]} />
            <Button icon={<ReloadOutlined />} loading={topLoading} onClick={() => loadTop(topWindow)}>刷新</Button>
          </Space>
        }>
        {topByService.length === 0 ? (
          // 图表空态固定高 260（EMPTY_H.chart，与 Column 高度一致）
          <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="暂无拦截数据" className="hg-empty-chart" />
        ) : (
          <Column
            data={topByService}
            xField="service"
            yField="count"
            height={260}
            animation={false}
            padding={[28, 16, 40, 48]}
            label={{ position: 'top', formatter: (v: any) => String(v.count), layout: [{ type: 'hide-overlap' }] }}
            xAxis={{ label: { autoRotate: true, autoHide: false } }}
            color={getChartSemantic().error}
            tooltip={{ formatter: (v: any) => ({ name: '拦截次数', value: v.count }) }}
          />
        )}
      </ChartCard>
      </Spin>
    </PageContainer>
  );
};

export default Waf;
