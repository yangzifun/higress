import React, { useCallback, useEffect, useRef, useState } from 'react';
import { Alert, Button, Collapse, Divider, Form, Input, InputNumber, message, Select, Space, Switch, Tabs, Typography } from 'antd';
import { PageContainer } from '@ant-design/pro-components';
import { useTranslation } from 'react-i18next';
import SectionCard, { SubSection } from '@/components/SectionCard';
import IconAction from '@/components/IconAction';
import { GAP } from '@/components/tokens';
import { DeleteOutlined } from '@ant-design/icons';
import {
  SecurityScope,
  TrafficTagCondition,
  TrafficTagConditionGroup,
  TrafficTagConditionType,
  TrafficTagConfig,
  TrafficTagOperator,
  TrafficTagWeightGroup,
  FrontendGrayConfig,
  FrontendGrayDeployment,
  FrontendGrayInjection,
  FrontendGrayInjectionGlobalConfig,
  FrontendGrayRewrite,
  FrontendGrayRule,
  getTrafficTagInstance,
  putTrafficTagInstance,
  getFrontendGrayInstance,
  putFrontendGrayInstance,
} from '@/services/security';
import { getGatewayDomains } from '@/services/domain';
import { getGatewayRoutes } from '@/services/route';

// 灰度发布页：两个独立插件配置，互不覆盖。
// 1) traffic-tag（流量染色，默认阶段，优先级 400）：
//    README 真实字段：conditionGroups（headerName/headerValue/logic[and|or]/conditions[conditionType(header|parameter|cookie)/
//    key/operator(equal|not_equal|prefix|in|not_in|regex|percentage)/value(string 数组，仅 in/not_in 多值)]）、
//    weightGroups（headerName/headerValue/weight，整数百分比，总和 ≤100）、defaultTagKey/defaultTagVal（须成对配置）。
//    本插件只负责给请求打标（添加请求头），灰度分流需配合路由/转发规则按标记头设置匹配与权重。
// 2) frontend-gray（前端灰度，默认阶段，优先级 1000）：
//    README 真实字段：grayKey/useManifestAsEntry/localStorageGrayKey/graySubKey/storeMaxAge/indexPaths/skippedPaths/
//    skippedByHeaders/rules(name/grayKeyValue/grayTagKey/grayTagValue)/rewrite(host/indexRouting/fileRouting)/
//    baseDeployment(version/backendVersion/versionPredicates)/grayDeployments(name/enabled/version/backendVersion/weight/versionPredicates)/
//    backendGrayTag(默认 x-mse-tag)/uniqueGrayTag(默认 x-higress-uid)/injection(globalConfig/head/body.first/body.last)。
//    versionPredicates：README 类型列写作 string，语义为按路由映射版本，插件源码按 map[string]string 解析，此处以键值对编辑。
// 两 Tab 均支持全局/域名/路由作用域，按作用域读写对应 plugin-instances 端点（services/security.ts）。

const { Text } = Typography;

// ---- 通用工具 ----

const trim = (s?: string): string => (s || '').trim();

// 每行一条，去除空行与首尾空白。
const parseLines = (text?: string): string[] =>
  (text || '')
    .split(/\r?\n/)
    .map((s) => s.trim())
    .filter((s) => s.length > 0);

interface PairRow {
  key: string;
  value: string;
}

const mapToPairs = (m?: Record<string, string>): PairRow[] =>
  Object.keys(m || {}).map((k) => ({ key: k, value: String((m || {})[k]) }));

const pairsToMap = (pairs?: PairRow[]): Record<string, string> => {
  const m: Record<string, string> = {};
  (pairs || []).forEach((p) => {
    const k = trim(p && p.key);
    if (k) m[k] = trim(p && p.value);
  });
  return m;
};

// 轻量正则合法性检查（插件侧为 RE2 引擎，此处仅拦截明显语法错误）。
const findInvalidRegex = (patterns: string[]): string | null => {
  for (const p of patterns) {
    try {
      // eslint-disable-next-line no-new
      new RegExp(p);
    } catch (e) {
      return p;
    }
  }
  return null;
};

// ---- 作用域选择器（全局/域名/路由 + 目标） ----
const ScopePicker: React.FC<{
  scope: SecurityScope;
  target: string | null;
  domainOptions: { value: string; label: string }[];
  routeOptions: { value: string; label: string }[];
  onScopeChange: (s: SecurityScope) => void;
  onTargetChange: (t: string | null) => void;
}> = ({ scope, target, domainOptions, routeOptions, onScopeChange, onTargetChange }) => (
  <Space wrap style={{ marginBottom: 16 }}>
    <span>作用域</span>
    <Select
      value={scope}
      style={{ width: 160 }}
      onChange={(v) => onScopeChange(v as SecurityScope)}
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
          onChange={(v) => onTargetChange(v)}
          options={scope === 'domain' ? domainOptions : routeOptions}
        />
      </>
    )}
  </Space>
);

// ---- 键值对编辑列表（用于 map 类型字段：skippedByHeaders / indexRouting / fileRouting / versionPredicates） ----
const PairFormList: React.FC<{
  name: (string | number)[];
  keyPlaceholder?: string;
  valuePlaceholder?: string;
  addLabel?: string;
}> = ({ name, keyPlaceholder, valuePlaceholder, addLabel }) => (
  <Form.List name={name}>
    {(fields, { add, remove }) => (
      <>
        {fields.map(({ key, name: fieldName, ...rest }) => (
          <Space key={key} align="baseline" style={{ display: 'flex', marginBottom: 8 }} wrap>
            <Form.Item
              {...rest}
              name={[fieldName, 'key']}
              rules={[{ required: true, message: '请输入键' }]}
              style={{ marginBottom: 0 }}
            >
              <Input placeholder={keyPlaceholder || '键'} style={{ width: 240 }} />
            </Form.Item>
            <Form.Item
              {...rest}
              name={[fieldName, 'value']}
              rules={[{ required: true, message: '请输入值' }]}
              style={{ marginBottom: 0 }}
            >
              <Input placeholder={valuePlaceholder || '值'} style={{ width: 320 }} />
            </Form.Item>
            {/* 表单行删除统一图标化（§1.3.4） */}
            <IconAction icon={<DeleteOutlined />} tip="删除条目" danger onClick={() => remove(fieldName)} />
          </Space>
        ))}
        <Form.Item style={{ marginBottom: 8 }}>
          <Button onClick={() => add({ key: '', value: '' })}>{addLabel || '添加条目'}</Button>
        </Form.Item>
      </>
    )}
  </Form.List>
);

// ---- traffic-tag 常量与表单行类型（字段名严格对照 README） ----

const CONDITION_TYPE_OPTIONS: { value: TrafficTagConditionType; label: string }[] = [
  { value: 'header', label: '请求头（header）' },
  { value: 'parameter', label: 'URL 参数（parameter）' },
  { value: 'cookie', label: 'Cookie（cookie）' },
];

const OPERATOR_OPTIONS: { value: TrafficTagOperator; label: string }[] = [
  { value: 'equal', label: '精确匹配（equal）' },
  { value: 'not_equal', label: '不等匹配（not_equal）' },
  { value: 'prefix', label: '前缀匹配（prefix）' },
  { value: 'in', label: '包含于列表（in）' },
  { value: 'not_in', label: '不在列表（not_in）' },
  { value: 'regex', label: '正则匹配（regex，RE2）' },
  { value: 'percentage', label: '百分比匹配（percentage）' },
];

interface TtConditionRow {
  conditionType: TrafficTagConditionType;
  key: string;
  operator: TrafficTagOperator;
  value: string[];
}
interface TtConditionGroupRow {
  headerName: string;
  headerValue: string;
  logic: 'and' | 'or';
  conditions: TtConditionRow[];
}
interface TtWeightGroupRow {
  headerName: string;
  headerValue: string;
  weight: number | null;
}

const TT_INITIAL = {
  enabled: false,
  defaultTagKey: '',
  defaultTagVal: '',
  weightGroups: [] as TtWeightGroupRow[],
  conditionGroups: [] as TtConditionGroupRow[],
};

// ---- frontend-gray 表单行类型与初始值 ----

interface FgRuleRow {
  name: string;
  grayKeyValue: string[];
  grayTagKey: string;
  grayTagValue: string[];
}
interface FgDeploymentRow {
  name: string;
  enabled: boolean;
  version: string;
  backendVersion: string;
  weight: number | null;
  versionPredicates: PairRow[];
}

const FG_INITIAL = {
  enabled: false,
  grayKey: '',
  graySubKey: '',
  localStorageGrayKey: '',
  storeMaxAge: null as number | null,
  useManifestAsEntry: false,
  backendGrayTag: '',
  uniqueGrayTag: '',
  indexPaths: '',
  skippedPaths: '',
  skippedByHeaders: [] as PairRow[],
  rules: [] as FgRuleRow[],
  rewrite: { host: '', indexRouting: [] as PairRow[], fileRouting: [] as PairRow[] },
  baseDeployment: { version: '', backendVersion: '', versionPredicates: [] as PairRow[] },
  grayDeployments: [] as FgDeploymentRow[],
  injection: { globalEnabled: false, globalKey: '', globalFeatureKey: '', globalValue: '', head: '', bodyFirst: '', bodyLast: '' },
};

const Gray: React.FC = () => {
  const { t } = useTranslation();
  // 域名/路由目标选项（两 Tab 共用，复用 getGatewayDomains / getGatewayRoutes）
  const [domainOptions, setDomainOptions] = useState<{ value: string; label: string }[]>([]);
  const [routeOptions, setRouteOptions] = useState<{ value: string; label: string }[]>([]);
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

  // ---- Tab 1：traffic-tag（流量染色） ----
  const [ttForm] = Form.useForm();
  const [ttLoading, setTtLoading] = useState(false);
  const [ttSaving, setTtSaving] = useState(false);
  const [ttScope, setTtScope] = useState<SecurityScope>('global');
  const [ttTarget, setTtTarget] = useState<string | null>(null);
  const ttLoadSeq = useRef(0);
  const ttNeedTarget = ttScope !== 'global' && !ttTarget;

  const loadTt = useCallback(async () => {
    const seq = ++ttLoadSeq.current;
    if (ttScope !== 'global' && !ttTarget) {
      // 尚未选择目标：不拉取配置并重置表单，避免展示/保存错误作用域的配置
      ttForm.setFieldsValue(TT_INITIAL);
      setTtLoading(false);
      return;
    }
    setTtLoading(true);
    try {
      const inst = await getTrafficTagInstance(ttScope, ttScope === 'global' ? null : ttTarget);
      if (seq !== ttLoadSeq.current) return; // 作用域已切换，丢弃过期响应
      const cfg: TrafficTagConfig = (inst && inst.configurations) || {};
      ttForm.setFieldsValue({
        enabled: !!(inst && inst.enabled),
        defaultTagKey: typeof cfg.defaultTagKey === 'string' ? cfg.defaultTagKey : '',
        defaultTagVal: typeof cfg.defaultTagVal === 'string' ? cfg.defaultTagVal : '',
        weightGroups: (Array.isArray(cfg.weightGroups) ? cfg.weightGroups : []).map((g) => ({
          headerName: g.headerName || '',
          headerValue: g.headerValue || '',
          weight: typeof g.weight === 'number' ? g.weight : null,
        })),
        conditionGroups: (Array.isArray(cfg.conditionGroups) ? cfg.conditionGroups : []).map((g) => ({
          headerName: g.headerName || '',
          headerValue: g.headerValue || '',
          logic: g.logic === 'or' ? 'or' : 'and',
          conditions: (Array.isArray(g.conditions) ? g.conditions : []).map((c) => ({
            conditionType: c.conditionType || 'header',
            key: c.key || '',
            operator: c.operator || 'equal',
            value: Array.isArray(c.value) ? c.value.map(String) : [],
          })),
        })),
      });
    } catch (e) {
      // 错误已由 request 拦截器统一弹窗提示
    }
    if (seq === ttLoadSeq.current) setTtLoading(false);
  }, [ttForm, ttScope, ttTarget]);

  useEffect(() => {
    loadTt();
  }, [loadTt]);

  const saveTt = async () => {
    if (ttNeedTarget) {
      message.warning('请先选择作用域目标（域名/路由）');
      return;
    }
    const values = await ttForm.validateFields();
    const defaultTagKey = trim(values.defaultTagKey);
    const defaultTagVal = trim(values.defaultTagVal);
    if ((defaultTagKey && !defaultTagVal) || (!defaultTagKey && defaultTagVal)) {
      message.error('defaultTagKey 与 defaultTagVal 必须同时配置才能生效');
      return;
    }
    // 权重组：weight 为 0-100 整数，总和不超过 100（剩余权重不打标）
    const weightRows: TtWeightGroupRow[] = values.weightGroups || [];
    const weightGroups: TrafficTagWeightGroup[] = [];
    let weightSum = 0;
    for (let i = 0; i < weightRows.length; i++) {
      const g = weightRows[i] || ({} as TtWeightGroupRow);
      const headerName = trim(g.headerName);
      const headerValue = trim(g.headerValue);
      if (!headerName || !headerValue) {
        message.error(`权重组 #${i + 1}：headerName 与 headerValue 必填`);
        return;
      }
      const w = Number(g.weight);
      if (!Number.isInteger(w) || w < 0 || w > 100) {
        message.error(`权重组 #${i + 1}：weight 必须为 0-100 的整数`);
        return;
      }
      weightSum += w;
      weightGroups.push({ headerName, headerValue, weight: w });
    }
    if (weightSum > 100) {
      message.error(`权重总和不能超过 100（当前 ${weightSum}）`);
      return;
    }
    // 条件组：logic 小写 and/or；conditions 至少一条；仅 in/not_in 支持多值
    const groupRows: TtConditionGroupRow[] = values.conditionGroups || [];
    const conditionGroups: TrafficTagConditionGroup[] = [];
    for (let i = 0; i < groupRows.length; i++) {
      const g = groupRows[i] || ({} as TtConditionGroupRow);
      const headerName = trim(g.headerName);
      const headerValue = trim(g.headerValue);
      if (!headerName || !headerValue) {
        message.error(`条件组 #${i + 1}：headerName 与 headerValue 必填`);
        return;
      }
      const logic: 'and' | 'or' = g.logic === 'or' ? 'or' : 'and';
      const condRows: TtConditionRow[] = g.conditions || [];
      if (!condRows.length) {
        message.error(`条件组 #${i + 1}：至少配置一条条件（conditions）`);
        return;
      }
      const conditions: TrafficTagCondition[] = [];
      for (let j = 0; j < condRows.length; j++) {
        const c = condRows[j] || ({} as TtConditionRow);
        const key = trim(c.key);
        if (!key) {
          message.error(`条件组 #${i + 1} 条件 #${j + 1}：请输入关键字（key）`);
          return;
        }
        const operator: TrafficTagOperator = c.operator || 'equal';
        const vals = (c.value || []).map(trim).filter((s) => s.length > 0);
        if (!vals.length) {
          message.error(`条件组 #${i + 1} 条件 #${j + 1}：请输入条件值（value）`);
          return;
        }
        const multi = operator === 'in' || operator === 'not_in';
        if (!multi && vals.length > 1) {
          message.error(`条件组 #${i + 1} 条件 #${j + 1}：操作符 ${operator} 仅支持单个值（in/not_in 才支持多值）`);
          return;
        }
        if (operator === 'percentage') {
          const pv = Number(vals[0]);
          if (!Number.isFinite(pv) || pv < 0 || pv > 100) {
            message.error(`条件组 #${i + 1} 条件 #${j + 1}：percentage 的值必须为 0-100 的数字`);
            return;
          }
        }
        if (operator === 'regex') {
          const bad = findInvalidRegex(vals);
          if (bad) {
            message.error(`条件组 #${i + 1} 条件 #${j + 1}：非法正则 ${bad}`);
            return;
          }
        }
        conditions.push({ conditionType: c.conditionType || 'header', key, operator, value: vals });
      }
      conditionGroups.push({ headerName, headerValue, logic, conditions });
    }
    const configurations: TrafficTagConfig = {};
    if (defaultTagKey && defaultTagVal) {
      configurations.defaultTagKey = defaultTagKey;
      configurations.defaultTagVal = defaultTagVal;
    }
    if (weightGroups.length) configurations.weightGroups = weightGroups;
    if (conditionGroups.length) configurations.conditionGroups = conditionGroups;
    setTtSaving(true);
    try {
      await putTrafficTagInstance(ttScope, ttScope === 'global' ? null : ttTarget, {
        enabled: !!values.enabled,
        configurations,
      });
      message.success('流量染色配置已保存');
      await loadTt();
    } catch (e) {
      // 错误已由 request 拦截器统一弹窗提示
    }
    setTtSaving(false);
  };

  // ---- Tab 2：frontend-gray（前端灰度） ----
  const [fgForm] = Form.useForm();
  const [fgLoading, setFgLoading] = useState(false);
  const [fgSaving, setFgSaving] = useState(false);
  const [fgScope, setFgScope] = useState<SecurityScope>('global');
  const [fgTarget, setFgTarget] = useState<string | null>(null);
  const fgLoadSeq = useRef(0);
  const fgNeedTarget = fgScope !== 'global' && !fgTarget;

  const loadFg = useCallback(async () => {
    const seq = ++fgLoadSeq.current;
    if (fgScope !== 'global' && !fgTarget) {
      fgForm.setFieldsValue(FG_INITIAL);
      setFgLoading(false);
      return;
    }
    setFgLoading(true);
    try {
      const inst = await getFrontendGrayInstance(fgScope, fgScope === 'global' ? null : fgTarget);
      if (seq !== fgLoadSeq.current) return; // 作用域已切换，丢弃过期响应
      const cfg: FrontendGrayConfig = (inst && inst.configurations) || {};
      const rewrite = cfg.rewrite || {};
      const base = cfg.baseDeployment || {};
      const inj = cfg.injection || {};
      const gc = inj.globalConfig || {};
      const body = inj.body || {};
      fgForm.setFieldsValue({
        enabled: !!(inst && inst.enabled),
        grayKey: cfg.grayKey || '',
        graySubKey: cfg.graySubKey || '',
        localStorageGrayKey: cfg.localStorageGrayKey || '',
        storeMaxAge: typeof cfg.storeMaxAge === 'number' ? cfg.storeMaxAge : null,
        useManifestAsEntry: !!cfg.useManifestAsEntry,
        backendGrayTag: cfg.backendGrayTag || '',
        uniqueGrayTag: cfg.uniqueGrayTag || '',
        indexPaths: Array.isArray(cfg.indexPaths) ? cfg.indexPaths.join('\n') : '',
        skippedPaths: Array.isArray(cfg.skippedPaths) ? cfg.skippedPaths.join('\n') : '',
        skippedByHeaders: mapToPairs(cfg.skippedByHeaders),
        rules: (Array.isArray(cfg.rules) ? cfg.rules : []).map((r) => ({
          name: r.name || '',
          grayKeyValue: Array.isArray(r.grayKeyValue) ? r.grayKeyValue.map(String) : [],
          grayTagKey: r.grayTagKey || '',
          grayTagValue: Array.isArray(r.grayTagValue) ? r.grayTagValue.map(String) : [],
        })),
        rewrite: {
          host: rewrite.host || '',
          indexRouting: mapToPairs(rewrite.indexRouting),
          fileRouting: mapToPairs(rewrite.fileRouting),
        },
        baseDeployment: {
          version: base.version || '',
          backendVersion: base.backendVersion || '',
          versionPredicates: mapToPairs(base.versionPredicates),
        },
        grayDeployments: (Array.isArray(cfg.grayDeployments) ? cfg.grayDeployments : []).map((d) => ({
          name: d.name || '',
          enabled: !!d.enabled,
          version: d.version || '',
          backendVersion: d.backendVersion || '',
          weight: typeof d.weight === 'number' ? d.weight : null,
          versionPredicates: mapToPairs(d.versionPredicates),
        })),
        injection: {
          globalEnabled: !!gc.enabled,
          globalKey: gc.key || '',
          globalFeatureKey: gc.featureKey || '',
          globalValue: gc.value || '',
          head: Array.isArray(inj.head) ? inj.head.join('\n') : '',
          bodyFirst: Array.isArray(body.first) ? body.first.join('\n') : '',
          bodyLast: Array.isArray(body.last) ? body.last.join('\n') : '',
        },
      });
    } catch (e) {
      // 错误已由 request 拦截器统一弹窗提示
    }
    if (seq === fgLoadSeq.current) setFgLoading(false);
  }, [fgForm, fgScope, fgTarget]);

  useEffect(() => {
    loadFg();
  }, [loadFg]);

  const saveFg = async () => {
    if (fgNeedTarget) {
      message.warning('请先选择作用域目标（域名/路由）');
      return;
    }
    const values = await fgForm.validateFields();

    // 灰度规则：name 必填且唯一
    const ruleRows: FgRuleRow[] = values.rules || [];
    const rules: FrontendGrayRule[] = [];
    const ruleNames: Record<string, boolean> = {};
    for (let i = 0; i < ruleRows.length; i++) {
      const r = ruleRows[i] || ({} as FgRuleRow);
      const name = trim(r.name);
      if (!name) {
        message.error(`灰度规则 #${i + 1}：请输入规则名称（name）`);
        return;
      }
      if (ruleNames[name]) {
        message.error(`灰度规则名称重复：${name}`);
        return;
      }
      ruleNames[name] = true;
      const rule: FrontendGrayRule = { name };
      const ids = (r.grayKeyValue || []).map(trim).filter((s) => s.length > 0);
      if (ids.length) rule.grayKeyValue = ids;
      if (trim(r.grayTagKey)) rule.grayTagKey = trim(r.grayTagKey);
      const tagVals = (r.grayTagValue || []).map(trim).filter((s) => s.length > 0);
      if (tagVals.length) rule.grayTagValue = tagVals;
      rules.push(rule);
    }

    // 基线版本：配置了 baseDeployment 任一字段时 version 必填
    const base = values.baseDeployment || {};
    const basePredPairs = (base.versionPredicates || []).filter((p: PairRow) => trim(p && p.key));
    let baseDeployment: FrontendGrayDeployment | undefined;
    if (trim(base.version) || trim(base.backendVersion) || basePredPairs.length) {
      if (!trim(base.version)) {
        message.error('基线版本（baseDeployment.version）必填');
        return;
      }
      baseDeployment = { version: trim(base.version) };
      if (trim(base.backendVersion)) baseDeployment.backendVersion = trim(base.backendVersion);
      if (basePredPairs.length) baseDeployment.versionPredicates = pairsToMap(basePredPairs);
    }

    // 灰度版本：name/version 必填；weight 为 0-100 整数
    const depRows: FgDeploymentRow[] = values.grayDeployments || [];
    const grayDeployments: FrontendGrayDeployment[] = [];
    let hasPositiveWeight = false;
    for (let i = 0; i < depRows.length; i++) {
      const d = depRows[i] || ({} as FgDeploymentRow);
      const name = trim(d.name);
      if (!name) {
        message.error(`灰度版本 #${i + 1}：请输入名称（name，与 rules[].name 关联）`);
        return;
      }
      if (!trim(d.version)) {
        message.error(`灰度版本 ${name}：请输入版本号（version）`);
        return;
      }
      const dep: FrontendGrayDeployment = { name, enabled: !!d.enabled, version: trim(d.version) };
      if (trim(d.backendVersion)) dep.backendVersion = trim(d.backendVersion);
      if (d.weight != null) {
        const w = Number(d.weight);
        if (!Number.isInteger(w) || w < 0 || w > 100) {
          message.error(`灰度版本 ${name}：weight 必须为 0-100 的整数`);
          return;
        }
        dep.weight = w;
        if (d.enabled && w > 0) hasPositiveWeight = true;
      }
      const preds = (d.versionPredicates || []).filter((p: PairRow) => trim(p && p.key));
      if (preds.length) dep.versionPredicates = pairsToMap(preds);
      grayDeployments.push(dep);
    }
    // 与插件源码解析校验一致：未启用按比例灰度时，每个启用的灰度版本必须存在同名规则
    if (!hasPositiveWeight) {
      for (const dep of grayDeployments) {
        if (dep.enabled && !ruleNames[dep.name || '']) {
          message.error(`灰度版本 ${dep.name} 已启用但未配置 weight：必须在灰度规则（rules）中存在同名规则，或为其设置正权重`);
          return;
        }
      }
    }

    // rewrite 重写（OSS/CDN 部署）
    const rw = values.rewrite || {};
    const indexPairs = (rw.indexRouting || []).filter((p: PairRow) => trim(p && p.key));
    const filePairs = (rw.fileRouting || []).filter((p: PairRow) => trim(p && p.key));
    let rewrite: FrontendGrayRewrite | undefined;
    if (trim(rw.host) || indexPairs.length || filePairs.length) {
      rewrite = {};
      if (trim(rw.host)) rewrite.host = trim(rw.host);
      if (indexPairs.length) rewrite.indexRouting = pairsToMap(indexPairs);
      if (filePairs.length) rewrite.fileRouting = pairsToMap(filePairs);
    }

    // injection 首页注入（key/featureKey 仅允许字母、数字、下划线，与插件校验一致）
    const inj = values.injection || {};
    const head = parseLines(inj.head);
    const bodyFirst = parseLines(inj.bodyFirst);
    const bodyLast = parseLines(inj.bodyLast);
    const globalKey = trim(inj.globalKey);
    const globalFeatureKey = trim(inj.globalFeatureKey);
    const globalValue = trim(inj.globalValue);
    const nameRe = /^[a-zA-Z0-9_]+$/;
    if (globalKey && !nameRe.test(globalKey)) {
      message.error('injection.globalConfig.key 仅允许字母、数字、下划线');
      return;
    }
    if (globalFeatureKey && !nameRe.test(globalFeatureKey)) {
      message.error('injection.globalConfig.featureKey 仅允许字母、数字、下划线');
      return;
    }
    let injection: FrontendGrayInjection | undefined;
    if (inj.globalEnabled || globalKey || globalFeatureKey || globalValue || head.length || bodyFirst.length || bodyLast.length) {
      injection = {};
      const gc: FrontendGrayInjectionGlobalConfig = {};
      if (inj.globalEnabled) gc.enabled = true;
      if (globalKey) gc.key = globalKey;
      if (globalFeatureKey) gc.featureKey = globalFeatureKey;
      if (globalValue) gc.value = globalValue;
      if (Object.keys(gc).length) injection.globalConfig = gc;
      if (head.length) injection.head = head;
      if (bodyFirst.length || bodyLast.length) {
        injection.body = {};
        if (bodyFirst.length) injection.body.first = bodyFirst;
        if (bodyLast.length) injection.body.last = bodyLast;
      }
    }

    const configurations: FrontendGrayConfig = {};
    if (trim(values.grayKey)) configurations.grayKey = trim(values.grayKey);
    if (trim(values.graySubKey)) configurations.graySubKey = trim(values.graySubKey);
    if (trim(values.localStorageGrayKey)) configurations.localStorageGrayKey = trim(values.localStorageGrayKey);
    if (values.storeMaxAge != null) {
      const age = Number(values.storeMaxAge);
      if (!Number.isInteger(age) || age <= 0) {
        message.error('storeMaxAge 必须为正整数（秒）');
        return;
      }
      configurations.storeMaxAge = age;
    }
    if (values.useManifestAsEntry) configurations.useManifestAsEntry = true;
    if (trim(values.backendGrayTag)) configurations.backendGrayTag = trim(values.backendGrayTag);
    if (trim(values.uniqueGrayTag)) configurations.uniqueGrayTag = trim(values.uniqueGrayTag);
    const indexPaths = parseLines(values.indexPaths);
    if (indexPaths.length) configurations.indexPaths = indexPaths;
    const skippedPaths = parseLines(values.skippedPaths);
    if (skippedPaths.length) configurations.skippedPaths = skippedPaths;
    const skippedHeaders = (values.skippedByHeaders || []).filter((p: PairRow) => trim(p && p.key));
    if (skippedHeaders.length) configurations.skippedByHeaders = pairsToMap(skippedHeaders);
    if (rules.length) configurations.rules = rules;
    if (rewrite) configurations.rewrite = rewrite;
    if (baseDeployment) configurations.baseDeployment = baseDeployment;
    if (grayDeployments.length) configurations.grayDeployments = grayDeployments;
    if (injection) configurations.injection = injection;

    setFgSaving(true);
    try {
      await putFrontendGrayInstance(fgScope, fgScope === 'global' ? null : fgTarget, {
        enabled: !!values.enabled,
        configurations,
      });
      message.success('前端灰度配置已保存');
      await loadFg();
    } catch (e) {
      // 错误已由 request 拦截器统一弹窗提示
    }
    setFgSaving(false);
  };

  // ---- Tab 1 渲染：traffic-tag ----
  const trafficTagTab = (
    <SectionCard title="流量染色（traffic-tag）" loading={ttLoading}>
      <Alert
        type="info"
        showIcon
        style={{ marginBottom: 16 }}
        message="基于 traffic-tag 插件，按权重或请求内容（header/parameter/cookie）给请求添加标记头（如 x-mse-tag: gray）。注意：本插件只负责打标，不做分流；灰度发布需配合路由/转发规则按标记头设置匹配条件与目标服务权重，打标比例与转发权重配合才能得到预期的灰度流量比例。支持全局/域名/路由作用域。"
      />
      <ScopePicker
        scope={ttScope}
        target={ttTarget}
        domainOptions={domainOptions}
        routeOptions={routeOptions}
        onScopeChange={(s) => {
          setTtScope(s);
          setTtTarget(null);
        }}
        onTargetChange={(t) => setTtTarget(t)}
      />
      {ttNeedTarget && (
        <Alert
          type="info"
          showIcon
          style={{ marginBottom: 16 }}
          message="请先选择目标域名/路由，选择后自动加载对应作用域的配置；未选择目标时禁止保存。"
        />
      )}
      <Form form={ttForm} layout="vertical" initialValues={TT_INITIAL}>
        <Form.Item label="启用流量染色" name="enabled" valuePropName="checked">
          <Switch />
        </Form.Item>
        <Space wrap align="start">
          <Form.Item
            label="默认标记键（defaultTagKey）"
            name="defaultTagKey"
            tooltip="未匹配任何条件时添加的标记头名称；需与 defaultTagVal 同时配置才生效"
          >
            <Input placeholder="x-mse-tag" style={{ width: 220 }} />
          </Form.Item>
          <Form.Item
            label="默认标记值（defaultTagVal）"
            name="defaultTagVal"
            tooltip="未匹配任何条件时添加的标记头值；需与 defaultTagKey 同时配置才生效"
          >
            <Input placeholder="base" style={{ width: 220 }} />
          </Form.Item>
        </Space>

        {/* 卡内 Divider 一律 dashed（§1.3.5） */}
        <Divider dashed style={{ margin: '8px 0 12px' }} />
        <div style={{ marginBottom: 12 }}>
          <Text strong>权重组（weightGroups）：按权重百分比随机打标</Text>
        </div>
        <Form.List name="weightGroups">
          {(fields, { add, remove }) => (
            <>
              {fields.map(({ key, name, ...rest }) => (
                <Space key={key} align="baseline" style={{ display: 'flex', marginBottom: 8 }} wrap>
                  <Form.Item
                    {...rest}
                    name={[name, 'headerName']}
                    rules={[{ required: true, message: '请输入请求头名称' }]}
                    style={{ marginBottom: 0 }}
                  >
                    <Input placeholder="标记头名称，如 x-mse-tag" style={{ width: 220 }} />
                  </Form.Item>
                  <Form.Item
                    {...rest}
                    name={[name, 'headerValue']}
                    rules={[{ required: true, message: '请输入请求头值' }]}
                    style={{ marginBottom: 0 }}
                  >
                    <Input placeholder="标记值，如 gray" style={{ width: 180 }} />
                  </Form.Item>
                  <Form.Item
                    {...rest}
                    name={[name, 'weight']}
                    rules={[{ required: true, message: '请输入权重' }]}
                    style={{ marginBottom: 0 }}
                  >
                    <InputNumber min={0} max={100} precision={0} placeholder="权重%" style={{ width: 120 }} />
                  </Form.Item>
                  <IconAction icon={<DeleteOutlined />} tip="删除权重组" danger onClick={() => remove(name)} />
                </Space>
              ))}
              <Form.Item>
                <Space wrap>
                  <Button onClick={() => add({ headerName: '', headerValue: '', weight: null })}>添加权重组</Button>
                  <Form.Item noStyle shouldUpdate={(prev, cur) => prev.weightGroups !== cur.weightGroups}>
                    {({ getFieldValue }) => {
                      const gs: TtWeightGroupRow[] = getFieldValue('weightGroups') || [];
                      const sum = gs.reduce((acc, g) => acc + (Number(g && g.weight) || 0), 0);
                      return (
                        <Text type={sum > 100 ? 'danger' : 'secondary'}>
                          权重合计：{sum}/100{sum <= 100 ? `（剩余 ${100 - sum}% 不打标）` : '（超出 100，无法保存）'}
                        </Text>
                      );
                    }}
                  </Form.Item>
                </Space>
              </Form.Item>
            </>
          )}
        </Form.List>

        <Divider dashed style={{ margin: '8px 0 12px' }} />
        <div style={{ marginBottom: 12 }}>
          <Text strong>条件组（conditionGroups）：按请求内容打标</Text>
        </div>
        <Form.List name="conditionGroups">
          {(fields, { add, remove }) => (
            <>
              {fields.map(({ key, name, ...rest }) => (
                // 内层条件组卡改 SubSection 透明节区，禁止卡中卡（§1.3.5 / §3.17）
                <SubSection
                  key={key}
                  style={{ marginBottom: GAP }}
                  title={`条件组 #${name + 1}`}
                  extra={
                    <IconAction icon={<DeleteOutlined />} tip="删除条件组" danger onClick={() => remove(name)} />
                  }
                >
                  <Space wrap align="start">
                    <Form.Item
                      {...rest}
                      label="标记头名称（headerName）"
                      name={[name, 'headerName']}
                      rules={[{ required: true, message: '请输入请求头名称' }]}
                    >
                      <Input placeholder="x-mse-tag" style={{ width: 200 }} />
                    </Form.Item>
                    <Form.Item
                      {...rest}
                      label="标记值（headerValue）"
                      name={[name, 'headerValue']}
                      rules={[{ required: true, message: '请输入请求头值' }]}
                    >
                      <Input placeholder="gray" style={{ width: 160 }} />
                    </Form.Item>
                    <Form.Item
                      {...rest}
                      label="条件逻辑（logic）"
                      name={[name, 'logic']}
                      rules={[{ required: true, message: '请选择逻辑关系' }]}
                      tooltip="组内多条条件的组合逻辑，必须为小写 and/or"
                    >
                      <Select
                        style={{ width: 160 }}
                        options={[
                          { value: 'and', label: 'and（全部满足）' },
                          { value: 'or', label: 'or（任一满足）' },
                        ]}
                      />
                    </Form.Item>
                  </Space>
                  <Form.List name={[name, 'conditions']}>
                    {(condFields, condOps) => (
                      <>
                        {condFields.map(({ key: cKey, name: cName, ...cRest }) => (
                          <Space key={cKey} align="baseline" style={{ display: 'flex', marginBottom: 8 }} wrap>
                            <Form.Item
                              {...cRest}
                              name={[cName, 'conditionType']}
                              rules={[{ required: true, message: '请选择条件类型' }]}
                              style={{ marginBottom: 0 }}
                            >
                              <Select style={{ width: 200 }} options={CONDITION_TYPE_OPTIONS} />
                            </Form.Item>
                            <Form.Item
                              {...cRest}
                              name={[cName, 'key']}
                              rules={[{ required: true, message: '请输入关键字' }]}
                              style={{ marginBottom: 0 }}
                            >
                              <Input placeholder="key，如 role" style={{ width: 160 }} />
                            </Form.Item>
                            <Form.Item
                              {...cRest}
                              name={[cName, 'operator']}
                              rules={[{ required: true, message: '请选择操作符' }]}
                              style={{ marginBottom: 0 }}
                            >
                              <Select
                                style={{ width: 240 }}
                                options={OPERATOR_OPTIONS}
                                onChange={(op) => {
                                  // 切换为单值操作符时截断多余值（仅 in/not_in 支持多值）
                                  if (op !== 'in' && op !== 'not_in') {
                                    const cur: string[] =
                                      ttForm.getFieldValue(['conditionGroups', name, 'conditions', cName, 'value']) || [];
                                    if (cur.length > 1) {
                                      ttForm.setFieldValue(['conditionGroups', name, 'conditions', cName, 'value'], cur.slice(0, 1));
                                    }
                                  }
                                }}
                              />
                            </Form.Item>
                            <Form.Item
                              noStyle
                              shouldUpdate={(prev, cur) =>
                                prev?.conditionGroups?.[name]?.conditions?.[cName]?.operator !==
                                cur?.conditionGroups?.[name]?.conditions?.[cName]?.operator
                              }
                            >
                              {({ getFieldValue }) => {
                                const op: TrafficTagOperator =
                                  getFieldValue(['conditionGroups', name, 'conditions', cName, 'operator']) || 'equal';
                                const multi = op === 'in' || op === 'not_in';
                                return (
                                  <Form.Item
                                    {...cRest}
                                    name={[cName, 'value']}
                                    rules={[{ required: true, message: '请输入条件值' }]}
                                    style={{ marginBottom: 0 }}
                                    tooltip={
                                      multi
                                        ? '支持多个值：输入后回车添加'
                                        : op === 'percentage'
                                          ? 'hash(get(key)) % 100 < value 时命中，值为 0-100 的数字，同一 key 结果幂等'
                                          : op === 'regex'
                                            ? 'RE2 正则表达式，输入后回车确认'
                                            : '输入值后回车确认（仅单个值）'
                                    }
                                  >
                                    <Select
                                      mode="tags"
                                      style={{ width: 260 }}
                                      maxCount={multi ? undefined : 1}
                                      placeholder={multi ? '输入多个值，回车分隔' : '输入值后回车'}
                                      tokenSeparators={[',']}
                                    />
                                  </Form.Item>
                                );
                              }}
                            </Form.Item>
                            <IconAction icon={<DeleteOutlined />} tip="删除条件" danger disabled={condFields.length <= 1} onClick={() => condOps.remove(cName)} />
                          </Space>
                        ))}
                        <Form.Item>
                          <Button onClick={() => condOps.add({ conditionType: 'header', key: '', operator: 'equal', value: [] })}>
                            添加条件
                          </Button>
                        </Form.Item>
                      </>
                    )}
                  </Form.List>
                </SubSection>
              ))}
              <Form.Item>
                <Button
                  onClick={() =>
                    add({
                      headerName: '',
                      headerValue: '',
                      logic: 'and',
                      conditions: [{ conditionType: 'header', key: '', operator: 'equal', value: [] }],
                    })
                  }
                >
                  添加条件组
                </Button>
              </Form.Item>
            </>
          )}
        </Form.List>

      </Form>
      <Alert
        type="warning"
        showIcon
        message="schema 说明：operator 支持 equal/not_equal/prefix/in/not_in/regex/percentage，仅 in/not_in 支持多值；regex 使用 RE2 引擎；percentage 基于 key 值哈希（幂等），weight 为随机分配比例（总和 ≤100，剩余权重不打标，同一请求多次匹配可能命中不同组）。defaultTagKey/defaultTagVal 需成对配置。灰度分流需配合转发规则权重，本插件仅打标。域名/路由作用域分别读写 /v1/domains/{域名}/plugin-instances 与 /v1/routes/{路由}/plugin-instances。"
      />
      {/* 保存栏统一 .hg-save-bar：底部右对齐 + 顶部虚线（§1.4 配置页豁免） */}
      <div className="hg-save-bar">
        <Button onClick={loadTt}>重新加载</Button>
        <Button type="primary" loading={ttSaving} disabled={ttNeedTarget} onClick={saveTt}>
          保存
        </Button>
      </div>
    </SectionCard>
  );

  // ---- Tab 2 渲染：frontend-gray ----
  const frontendGrayTab = (
    <SectionCard title="前端灰度（frontend-gray）" loading={fgLoading}>
      <Alert
        type="info"
        showIcon
        style={{ marginBottom: 16 }}
        message="基于 frontend-gray 插件实现前端资源版本灰度（A/B 实验、按用户/按比例灰度），配合 rewrite 用于 OSS/CDN 前端部署。按用户灰度依赖 grayKey（Cookie/Header 中的用户 ID）或规则标签；按比例灰度基于客户端标识哈希，同一用户命中稳定。后端服务灰度：backendVersion 会写入 Cookie（键为 backendGrayTag，默认 x-mse-tag），仍需配合转发规则按该标签匹配并设置权重。支持全局/域名/路由作用域。"
      />
      <ScopePicker
        scope={fgScope}
        target={fgTarget}
        domainOptions={domainOptions}
        routeOptions={routeOptions}
        onScopeChange={(s) => {
          setFgScope(s);
          setFgTarget(null);
        }}
        onTargetChange={(t) => setFgTarget(t)}
      />
      {fgNeedTarget && (
        <Alert
          type="info"
          showIcon
          style={{ marginBottom: 16 }}
          message="请先选择目标域名/路由，选择后自动加载对应作用域的配置；未选择目标时禁止保存。"
        />
      )}
      <Form form={fgForm} layout="vertical" initialValues={FG_INITIAL}>
        <Form.Item label="启用前端灰度" name="enabled" valuePropName="checked">
          <Switch />
        </Form.Item>
        <Form.Item
          label="用户标识键（grayKey）"
          name="grayKey"
          tooltip="用户 ID 的唯一标识，来自 Cookie 或 Header，如 userid；不填则使用 rules 的 grayTagKey/grayTagValue 过滤灰度规则"
        >
          <Input placeholder="userid" style={{ width: 280 }} />
        </Form.Item>

        <Divider dashed style={{ margin: '8px 0 12px' }} />
        <div style={{ marginBottom: 12 }}>
          <Text strong>灰度规则（rules）</Text>
        </div>
        <Form.List name="rules">
          {(fields, { add, remove }) => (
            <>
              {fields.map(({ key, name, ...rest }) => (
                // 内层规则卡改 SubSection 透明节区（§1.3.5 / §3.17）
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
                      {...rest}
                      label="规则名称（name）"
                      name={[name, 'name']}
                      rules={[{ required: true, message: '请输入规则名称' }]}
                      tooltip="唯一标识，与 grayDeployments[].name 关联生效"
                    >
                      <Input placeholder="如 beta-user" style={{ width: 200 }} />
                    </Form.Item>
                    <Form.Item
                      {...rest}
                      label="用户 ID 白名单（grayKeyValue）"
                      name={[name, 'grayKeyValue']}
                      tooltip="命中白名单的用户走灰度版本；输入后回车添加"
                    >
                      <Select mode="tags" style={{ width: 300 }} placeholder="如 00000002，回车添加多个" tokenSeparators={[',']} />
                    </Form.Item>
                    <Form.Item
                      {...rest}
                      label="分类标签键（grayTagKey）"
                      name={[name, 'grayTagKey']}
                      tooltip="用户分类打标的标签 key，来自 Cookie，如 level"
                    >
                      <Input placeholder="level" style={{ width: 160 }} />
                    </Form.Item>
                    <Form.Item
                      {...rest}
                      label="分类标签值（grayTagValue）"
                      name={[name, 'grayTagValue']}
                      tooltip="标签 value 列表，来自 Cookie，如 level3/level5"
                    >
                      <Select mode="tags" style={{ width: 260 }} placeholder="如 level3，回车添加多个" tokenSeparators={[',']} />
                    </Form.Item>
                  </Space>
                </SubSection>
              ))}
              <Form.Item>
                <Button onClick={() => add({ name: '', grayKeyValue: [], grayTagKey: '', grayTagValue: [] })}>添加灰度规则</Button>
              </Form.Item>
            </>
          )}
        </Form.List>

        <Divider dashed style={{ margin: '8px 0 12px' }} />
        <div style={{ marginBottom: 12 }}>
          <Text strong>基线版本（baseDeployment，兜底版本）</Text>
        </div>
        <Space wrap align="start">
          <Form.Item
            label="基线版本号（version）"
            name={['baseDeployment', 'version']}
            tooltip="未命中灰度时使用的兜底版本；配置 baseDeployment 时必填"
          >
            <Input placeholder="base" style={{ width: 200 }} />
          </Form.Item>
          <Form.Item
            label="后端基线版本（backendVersion）"
            name={['baseDeployment', 'backendVersion']}
            tooltip="写入 Cookie 的后端灰度版本，键为 backendGrayTag（默认 x-mse-tag）"
          >
            <Input placeholder="选填" style={{ width: 200 }} />
          </Form.Item>
        </Space>
        <div style={{ marginBottom: 8 }}>
          <Text type="secondary">多版本映射（versionPredicates，选填，微前端场景：按路由路径映射不同版本）</Text>
        </div>
        <PairFormList
          name={['baseDeployment', 'versionPredicates']}
          keyPlaceholder="路由路径，如 /app1"
          valuePlaceholder="版本号，如 0.0.1"
          addLabel="添加版本映射"
        />

        <Divider dashed style={{ margin: '8px 0 12px' }} />
        <div style={{ marginBottom: 12 }}>
          <Text strong>灰度版本（grayDeployments）</Text>
        </div>
        <Form.List name="grayDeployments">
          {(fields, { add, remove }) => (
            <>
              {fields.map(({ key, name, ...rest }) => (
                // 内层灰度版本卡改 SubSection 透明节区（§1.3.5 / §3.17）
                <SubSection
                  key={key}
                  style={{ marginBottom: GAP }}
                  title={`灰度版本 #${name + 1}`}
                  extra={
                    <IconAction icon={<DeleteOutlined />} tip="删除灰度版本" danger onClick={() => remove(name)} />
                  }
                >
                  <Space wrap align="start">
                    <Form.Item
                      {...rest}
                      label="名称（name）"
                      name={[name, 'name']}
                      rules={[{ required: true, message: '请输入名称' }]}
                      tooltip="与 rules[].name 关联；未配置 weight 时必须存在同名灰度规则"
                    >
                      <Input placeholder="如 beta-user" style={{ width: 180 }} />
                    </Form.Item>
                    <Form.Item {...rest} label="启用（enabled）" name={[name, 'enabled']} valuePropName="checked">
                      <Switch />
                    </Form.Item>
                    <Form.Item
                      {...rest}
                      label="灰度版本号（version）"
                      name={[name, 'version']}
                      rules={[{ required: true, message: '请输入版本号' }]}
                      tooltip="命中灰度规则时使用此版本；非 CDN 部署时在 header 添加 x-higress-tag"
                    >
                      <Input placeholder="gray" style={{ width: 160 }} />
                    </Form.Item>
                    <Form.Item
                      {...rest}
                      label="后端灰度版本（backendVersion）"
                      name={[name, 'backendVersion']}
                      tooltip="写入 Cookie，键为 backendGrayTag（默认 x-mse-tag）"
                    >
                      <Input placeholder="选填" style={{ width: 160 }} />
                    </Form.Item>
                    <Form.Item
                      {...rest}
                      label="比例灰度权重（weight）"
                      name={[name, 'weight']}
                      tooltip="0-100 的整数，如 50 表示 50% 流量走灰度。配置正权重后按比例灰度优先生效（仅第一个正权重的部署生效）；留空则按用户灰度"
                    >
                      <InputNumber min={0} max={100} precision={0} placeholder="选填" style={{ width: 120 }} />
                    </Form.Item>
                  </Space>
                  <div style={{ marginBottom: 8 }}>
                    <Text type="secondary">多版本映射（versionPredicates，选填）</Text>
                  </div>
                  <PairFormList
                    name={[name, 'versionPredicates']}
                    keyPlaceholder="路由路径，如 /app1"
                    valuePlaceholder="版本号"
                    addLabel="添加版本映射"
                  />
                </SubSection>
              ))}
              <Form.Item>
                <Button
                  onClick={() => add({ name: '', enabled: true, version: '', backendVersion: '', weight: null, versionPredicates: [] })}
                >
                  添加灰度版本
                </Button>
              </Form.Item>
            </>
          )}
        </Form.List>

        {/* Collapse 与 plugin 风格统一：ghost + bordered=false（§3.17 裁定） */}
        <Collapse
          ghost
          bordered={false}
          style={{ marginBottom: GAP }}
          items={[
            {
              key: 'identity',
              label: '用户标识与 Cookie 高级配置',
              forceRender: true,
              children: (
                <>
                  <Space wrap align="start">
                    <Form.Item
                      label="JSON 子键（graySubKey）"
                      name="graySubKey"
                      tooltip="用户身份以 JSON 透出时取其中的字段，如 userInfo:{ userCode:'001' } 取 userCode"
                    >
                      <Input placeholder="userCode" style={{ width: 180 }} />
                    </Form.Item>
                    <Form.Item
                      label="LocalStorage 标识键（localStorageGrayKey）"
                      name="localStorageGrayKey"
                      tooltip="JWT 鉴权场景：用户 ID 来自 localStorage；配置后 grayKey 失效（需首页注入脚本将其同步到 Cookie）"
                    >
                      <Input placeholder="选填" style={{ width: 200 }} />
                    </Form.Item>
                    <Form.Item
                      label="Cookie 存储时长（storeMaxAge，秒）"
                      name="storeMaxAge"
                      tooltip="网关设置 Cookie 最大存储时长，默认 1 年（31536000 秒）"
                    >
                      <InputNumber min={1} precision={0} placeholder="默认 31536000" style={{ width: 180 }} />
                    </Form.Item>
                  </Space>
                  <Space wrap align="start">
                    <Form.Item
                      label="使用 manifest 作为入口（useManifestAsEntry）"
                      name="useManifestAsEntry"
                      valuePropName="checked"
                      tooltip="微前端架构：按 manifest 文件内容加载不同版本前端资源"
                    >
                      <Switch />
                    </Form.Item>
                    <Form.Item
                      label="后端灰度标签键（backendGrayTag）"
                      name="backendGrayTag"
                      tooltip="默认 x-mse-tag；Cookie 中携带 ${backendGrayTag}:${backendVersion}"
                    >
                      <Input placeholder="x-mse-tag" style={{ width: 180 }} />
                    </Form.Item>
                    <Form.Item
                      label="比例灰度唯一标识键（uniqueGrayTag）"
                      name="uniqueGrayTag"
                      tooltip="默认 x-higress-uid；按比例灰度时网关生成 UUID 存入 Cookie，用于会话黏贴与全链路灰度串联"
                    >
                      <Input placeholder="x-higress-uid" style={{ width: 180 }} />
                    </Form.Item>
                  </Space>
                </>
              ),
            },
            {
              key: 'paths',
              label: '路径与请求头过滤',
              forceRender: true,
              children: (
                <>
                  <Form.Item
                    label="强制处理路径（indexPaths）"
                    name="indexPaths"
                    tooltip="Glob 模式，每行一条；如微前端场景 /resource/**/manifest-main.json 需走插件转发逻辑"
                  >
                    <Input.TextArea rows={3} placeholder={'每行一条 Glob，如：\n/resource/**/manifest-main.json'} style={{ maxWidth: 640 }} />
                  </Form.Item>
                  <Form.Item
                    label="排除路径（skippedPaths）"
                    name="skippedPaths"
                    tooltip="Glob 模式，每行一条；避免插件处理这些请求，如 rewrite 场景的 /api/**"
                  >
                    <Input.TextArea rows={3} placeholder={'每行一条 Glob，如：\n/api/**'} style={{ maxWidth: 640 }} />
                  </Form.Item>
                  <div style={{ marginBottom: 8 }}>
                    <Text type="secondary">
                      排除请求头（skippedByHeaders）：命中则不处理；skippedPaths 优先级更高，页面 HTML 请求不受此配置影响
                    </Text>
                  </div>
                  <PairFormList name={['skippedByHeaders']} keyPlaceholder="请求头名称" valuePlaceholder="请求头值" addLabel="添加请求头过滤" />
                </>
              ),
            },
            {
              key: 'rewrite',
              label: 'rewrite 重写（OSS/CDN 部署）',
              forceRender: true,
              children: (
                <>
                  <Form.Item
                    label="源站地址（rewrite.host）"
                    name={['rewrite', 'host']}
                    tooltip="OSS 设置为 VPC 内网访问地址"
                  >
                    <Input placeholder="frontend-gray.oss-cn-shanghai-internal.aliyuncs.com" style={{ maxWidth: 560 }} />
                  </Form.Item>
                  <div style={{ marginBottom: 8 }}>
                    <Text type="secondary">
                      首页重写（indexRouting）：路径前缀 → 首页文件，{'{version}'} 运行时替换为生效版本号
                    </Text>
                  </div>
                  <PairFormList
                    name={['rewrite', 'indexRouting']}
                    keyPlaceholder="/app1"
                    valuePlaceholder="/mfe/app1/{version}/index.html"
                    addLabel="添加首页路由"
                  />
                  <div style={{ marginBottom: 8 }}>
                    <Text type="secondary">文件重写（fileRouting）：路径前缀 → 资源目录</Text>
                  </div>
                  <PairFormList
                    name={['rewrite', 'fileRouting']}
                    keyPlaceholder="/app1/"
                    valuePlaceholder="/mfe/app1/{version}"
                    addLabel="添加文件路由"
                  />
                </>
              ),
            },
            {
              key: 'injection',
              label: 'injection 首页注入',
              forceRender: true,
              children: (
                <>
                  <Space wrap align="start">
                    <Form.Item
                      label="启用全局变量注入（globalConfig.enabled）"
                      name={['injection', 'globalEnabled']}
                      valuePropName="checked"
                    >
                      <Switch />
                    </Form.Item>
                    <Form.Item
                      label="全局变量键（globalConfig.key）"
                      name={['injection', 'globalKey']}
                      tooltip="注入到 window 全局变量的 key，默认 HIGRESS_CONSOLE_CONFIG；仅允许字母、数字、下划线"
                    >
                      <Input placeholder="HIGRESS_CONSOLE_CONFIG" style={{ width: 240 }} />
                    </Form.Item>
                    <Form.Item
                      label="规则命中情况键（globalConfig.featureKey）"
                      name={['injection', 'globalFeatureKey']}
                      tooltip='返回 rules 命中情况，如 {"beta-user":true,"inner-user":false}；默认 FEATURE_STATUS'
                    >
                      <Input placeholder="FEATURE_STATUS" style={{ width: 200 }} />
                    </Form.Item>
                  </Space>
                  <Form.Item label="自定义全局变量值（globalConfig.value）" name={['injection', 'globalValue']}>
                    <Input.TextArea rows={2} placeholder='选填，如 {"env":"gray"}' style={{ maxWidth: 640 }} />
                  </Form.Item>
                  <Form.Item
                    label="head 注入（injection.head）"
                    name={['injection', 'head']}
                    tooltip="每行一条 HTML 片段，注入 head 标签"
                  >
                    <Input.TextArea rows={3} placeholder={'每行一条，如：\n<script>console.log("Header")</script>'} style={{ maxWidth: 640 }} />
                  </Form.Item>
                  <Form.Item label="body 首部注入（injection.body.first）" name={['injection', 'bodyFirst']}>
                    <Input.TextArea rows={3} placeholder="每行一条 HTML 片段，注入 body 标签首部" style={{ maxWidth: 640 }} />
                  </Form.Item>
                  <Form.Item label="body 尾部注入（injection.body.last）" name={['injection', 'bodyLast']}>
                    <Input.TextArea rows={3} placeholder="每行一条 HTML 片段，注入 body 标签尾部" style={{ maxWidth: 640 }} />
                  </Form.Item>
                </>
              ),
            },
          ]}
        />

      </Form>
      <Alert
        type="warning"
        showIcon
        message="schema 说明：rules[].name 与 grayDeployments[].name 关联；未配置 weight 的启用灰度版本必须存在同名规则，否则插件拒绝加载。同时配置按用户与按比例灰度时，按比例灰度优先生效（仅第一个正权重部署生效）。rewrite 的 {version} 运行时替换为生效版本号。injection.globalConfig.key/featureKey 仅允许字母、数字、下划线。前端灰度面向静态资源版本；后端流量灰度需配合「流量染色」Tab 与转发规则权重。域名/路由作用域分别读写 /v1/domains/{域名}/plugin-instances 与 /v1/routes/{路由}/plugin-instances。"
      />
      <div className="hg-save-bar">
        <Button onClick={loadFg}>重新加载</Button>
        <Button type="primary" loading={fgSaving} disabled={fgNeedTarget} onClick={saveFg}>
          保存
        </Button>
      </div>
    </SectionCard>
  );

  return (
    <PageContainer title={t('menu.gray')}>
      <Tabs
        defaultActiveKey="traffic-tag"
        items={[
          { key: 'traffic-tag', label: '流量染色（traffic-tag）', children: trafficTagTab },
          { key: 'frontend-gray', label: '前端灰度（frontend-gray）', children: frontendGrayTab },
        ]}
      />
    </PageContainer>
  );
};

export default Gray;
