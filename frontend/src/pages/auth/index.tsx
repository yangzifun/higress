import React, { useCallback, useEffect, useRef, useState } from 'react';
import { Alert, Button, Divider, Form, Input, InputNumber, message, Select, Space, Switch, Tabs, Typography } from 'antd';
import { PageContainer } from '@ant-design/pro-components';
import { useTranslation } from 'react-i18next';
import SectionCard, { SubSection } from '@/components/SectionCard';
import IconAction from '@/components/IconAction';
import { GAP } from '@/components/tokens';
import { DeleteOutlined } from '@ant-design/icons';
import {
  AUTH_PLUGINS,
  getConsumers,
  getGatewayDomains,
  getGatewayRoutes,
  getScopedInstance,
  putScopedInstance,
} from '@/services/auth';
import type { AlbInstanceScope, AlbPluginInstance, AuthPluginName } from '@/services/auth';

// 认证页：7 个认证插件（jwt-auth/oidc/basic-auth/key-auth/hmac-auth/ext-auth/opa）独立配置，互不覆盖。
// 字段严格对照各插件 README（见 services/auth.ts 注释），不臆造字段。
// 作用域：全局/域名/路由，复用 alb.ts 的 getScopedInstance/putScopedInstance 读写对应 plugin-instances 端点；
// 目标下拉复用 getGatewayDomains/getGatewayRoutes；未选目标禁止保存。
//
// 认证/鉴权分离（jwt-auth/basic-auth/key-auth/hmac-auth 的 README 约束）：
//   同一规则里认证配置（consumers）与鉴权配置（allow）不可共存；global_auth 仅实例级别。
//   故全局作用域下发 consumers(+global_auth)，域名/路由作用域仅下发 allow。
// 消费者绑定：jwt-auth/basic-auth/key-auth 的 consumers 名称用 getConsumers 多选；
//   凭证只写不回显（GET /v1/consumers 不返回 values），新绑定消费者需在此填写凭证，已有凭证从当前实例配置回填保留。
//   key-auth 全局实例另由「消费者」服务以 internal=true 管理，本页读写的是独立的非 internal 实例（见下方提示）。

const { Text } = Typography;

type FormInstance = ReturnType<typeof Form.useForm>[0];
interface Option { value: string; label: string }
interface PanelProps { domainOptions: Option[]; routeOptions: Option[]; consumerOptions: Option[] }

// 每行一条，去除空行与首尾空白（与 access 页一致）。
const parseLines = (text?: string): string[] =>
  (text || '').split(/\r?\n/).map((s) => s.trim()).filter((s) => s.length > 0);
const toLines = (arr?: any): string => (Array.isArray(arr) ? arr.join('\n') : '');

// 合并「消费者」列表与当前实例配置中已出现的名称，保证回填的绑定项可见。
const mergeOptions = (base: Option[], names: string[]): Option[] => {
  const seen = new Set(base.map((o) => o.value));
  const extra = names.filter((n) => n && !seen.has(n)).map((n) => ({ value: n, label: n }));
  return [...base, ...extra];
};
const cfgOf = (inst: AlbPluginInstance | null): Record<string, any> => (inst && inst.configurations) || {};
const consumerNamesOf = (cfg: Record<string, any>): string[] =>
  (Array.isArray(cfg.consumers) ? cfg.consumers : []).map((c: any) => c && c.name).filter(Boolean);
const credentialOf = (c: any): string =>
  (c && (c.credential || (Array.isArray(c.credentials) ? c.credentials[0] : ''))) || '';

// ---- 通用插件实例状态机（作用域/目标/加载/保存/启用），各插件提供 parse/build/init ----
interface BuildResult { configurations?: Record<string, any>; error?: string }
interface PluginHookOpts {
  initialValues: Record<string, any>;
  parse: (inst: AlbPluginInstance | null, scope: AlbInstanceScope) => Record<string, any>;
  build: (values: any, inst: AlbPluginInstance | null, scope: AlbInstanceScope) => BuildResult;
}
interface PluginApi {
  form: FormInstance;
  scope: AlbInstanceScope;
  target: string | null;
  loading: boolean;
  saving: boolean;
  needTarget: boolean;
  instanceRef: React.MutableRefObject<AlbPluginInstance | null>;
  changeScope: (s: AlbInstanceScope) => void;
  setTarget: (t: string | null) => void;
  load: () => Promise<void>;
  save: () => Promise<void>;
}

function usePluginInstance(pluginName: AuthPluginName, opts: PluginHookOpts): PluginApi {
  const [form] = Form.useForm();
  const [scope, setScope] = useState<AlbInstanceScope>('global');
  const [target, setTarget] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const loadSeq = useRef(0);
  const instanceRef = useRef<AlbPluginInstance | null>(null);
  const { initialValues, parse, build } = opts;
  const needTarget = scope !== 'global' && !target;

  const load = useCallback(async () => {
    const seq = ++loadSeq.current;
    if (scope !== 'global' && !target) {
      // 未选目标：不拉取配置并重置表单，避免展示/保存错误作用域的配置
      instanceRef.current = null;
      form.setFieldsValue(initialValues);
      setLoading(false);
      return;
    }
    setLoading(true);
    try {
      const inst = await getScopedInstance(pluginName, scope, scope === 'global' ? null : target);
      if (seq !== loadSeq.current) return; // 作用域已切换，丢弃过期响应
      instanceRef.current = inst || null;
      form.setFieldsValue(parse(inst || null, scope));
    } catch (e) {
      // 错误已由 request 拦截器统一弹窗提示
    }
    if (seq === loadSeq.current) setLoading(false);
  }, [form, scope, target, pluginName, parse, initialValues]);

  useEffect(() => { load(); }, [load]);

  const changeScope = (s: AlbInstanceScope) => { setScope(s); setTarget(null); };

  const save = async () => {
    if (needTarget) { message.warning('请先选择作用域目标（域名/路由）'); return; }
    const values = await form.validateFields();
    const { configurations, error } = build(values, instanceRef.current, scope);
    if (error) { message.error(error); return; }
    if (!configurations) return;
    setSaving(true);
    try {
      await putScopedInstance(pluginName, scope, scope === 'global' ? null : target, {
        enabled: !!values.enabled,
        configurations,
      });
      message.success('配置已保存');
      await load();
    } catch (e) {
      // 错误已由 request 拦截器统一弹窗提示
    }
    setSaving(false);
  };

  return { form, scope, target, loading, saving, needTarget, instanceRef, changeScope, setTarget, load, save };
}

// ---- 共享渲染片段 ----
const ScopeTargetBar: React.FC<{ api: PluginApi; domainOptions: Option[]; routeOptions: Option[] }> = ({ api, domainOptions, routeOptions }) => (
  <Space wrap style={{ marginBottom: 16 }}>
    <span>作用域</span>
    <Select
      value={api.scope}
      style={{ width: 160 }}
      onChange={(v) => api.changeScope(v as AlbInstanceScope)}
      options={[
        { value: 'global', label: '全局' },
        { value: 'domain', label: '域名' },
        { value: 'route', label: '路由' },
      ]}
    />
    {api.scope !== 'global' && (
      <>
        <span>{api.scope === 'domain' ? '目标域名' : '目标路由'}</span>
        <Select
          value={api.target || undefined}
          placeholder={api.scope === 'domain' ? '请选择域名' : '请选择路由'}
          style={{ width: 280 }}
          showSearch
          optionFilterProp="label"
          onChange={(v) => api.setTarget(v)}
          options={api.scope === 'domain' ? domainOptions : routeOptions}
        />
      </>
    )}
  </Space>
);

const NeedTargetAlert: React.FC<{ api: PluginApi }> = ({ api }) =>
  api.needTarget ? (
    <Alert type="info" showIcon style={{ marginBottom: 16 }} message="请先选择目标域名/路由，选择后自动加载对应作用域的配置；未选择目标时禁止保存。" />
  ) : null;

const EnabledItem: React.FC<{ label: string }> = ({ label }) => (
  <Form.Item label={label} name="enabled" valuePropName="checked"><Switch /></Form.Item>
);

const SaveBar: React.FC<{ api: PluginApi }> = ({ api }) => (
  // 保存栏统一 .hg-save-bar：底部右对齐 + 顶部虚线（§1.4 配置页豁免）
  <div className="hg-save-bar">
    <Button onClick={api.load}>重新加载</Button>
    <Button type="primary" loading={api.saving} disabled={api.needTarget} onClick={api.save}>保存</Button>
  </div>
);

const GlobalAuthItem: React.FC = () => (
  <Form.Item
    label="全局生效（global_auth）"
    name="global_auth"
    valuePropName="checked"
    tooltip="仅实例级别配置：true 全局生效认证；false 仅对配置了 allow 的域名/路由生效；不配置时仅当无域名/路由配置时全局生效"
  >
    <Switch />
  </Form.Item>
);

const AllowItem: React.FC<{ options: Option[] }> = ({ options }) => (
  <Form.Item label="允许访问的消费者（allow）" name="allow" tooltip="仅域名/路由级鉴权配置：允许访问的 consumer 名称；与认证配置 consumers 不可在同一规则共存">
    <Select mode="multiple" style={{ width: '100%' }} placeholder="选择允许访问的消费者" options={options} showSearch optionFilterProp="label" />
  </Form.Item>
);

// 计算消费者名称下拉选项（合并消费者列表与当前实例配置中的名称）。
const useNameOptions = (api: PluginApi, consumerOptions: Option[]): Option[] => {
  const cfg = cfgOf(api.instanceRef.current);
  return mergeOptions(consumerOptions, [...consumerNamesOf(cfg), ...(Array.isArray(cfg.allow) ? cfg.allow : [])]);
};

// ================= jwt-auth =================
const JWT_INITIAL = { enabled: false, global_auth: false, consumerNames: [], jwtConsumers: {}, allow: [] };
const parseJwt = (inst: AlbPluginInstance | null, scope: AlbInstanceScope): Record<string, any> => {
  const cfg = cfgOf(inst);
  const base = { enabled: !!(inst && inst.enabled) };
  if (scope !== 'global') {
    return { ...base, allow: Array.isArray(cfg.allow) ? cfg.allow : [], consumerNames: [], jwtConsumers: {}, global_auth: false };
  }
  const consumers = Array.isArray(cfg.consumers) ? cfg.consumers : [];
  const jwtConsumers: Record<string, any> = {};
  consumers.forEach((c: any) => {
    if (!c || !c.name) return;
    jwtConsumers[c.name] = {
      issuer: c.issuer || '',
      jwks: c.jwks || '',
      keep_token: c.keep_token !== false,
      clock_skew_seconds: typeof c.clock_skew_seconds === 'number' ? c.clock_skew_seconds : null,
      from_headers: Array.isArray(c.from_headers) ? c.from_headers : [],
      from_params: toLines(c.from_params),
      from_cookies: toLines(c.from_cookies),
    };
  });
  return { ...base, global_auth: !!cfg.global_auth, consumerNames: consumerNamesOf(cfg), jwtConsumers, allow: [] };
};
const buildJwt = (values: any, inst: AlbPluginInstance | null, scope: AlbInstanceScope): BuildResult => {
  if (scope !== 'global') return { configurations: { allow: values.allow || [] } };
  const names: string[] = values.consumerNames || [];
  if (!names.length) return { error: '请至少绑定一个消费者（consumers）' };
  const map = values.jwtConsumers || {};
  const consumers: Record<string, any>[] = [];
  for (const name of names) {
    const f = map[name] || {};
    const issuer = (f.issuer || '').trim();
    const jwks = (f.jwks || '').trim();
    if (!issuer) return { error: `请为消费者「${name}」填写签发者（issuer）` };
    if (!jwks) return { error: `请为消费者「${name}」填写 JWKS（jwks）` };
    const consumer: Record<string, any> = { name, issuer, jwks, keep_token: f.keep_token !== false };
    if (f.clock_skew_seconds != null) consumer.clock_skew_seconds = Number(f.clock_skew_seconds);
    const fromHeaders = (Array.isArray(f.from_headers) ? f.from_headers : [])
      .filter((h: any) => h && (h.name || '').trim())
      .map((h: any) => ({ name: h.name.trim(), value_prefix: h.value_prefix == null ? '' : String(h.value_prefix) }));
    if (fromHeaders.length) consumer.from_headers = fromHeaders;
    const fromParams = parseLines(f.from_params);
    if (fromParams.length) consumer.from_params = fromParams;
    const fromCookies = parseLines(f.from_cookies);
    if (fromCookies.length) consumer.from_cookies = fromCookies;
    consumers.push(consumer);
  }
  return { configurations: { consumers, global_auth: !!values.global_auth } };
};
const JwtAuthPanel: React.FC<PanelProps> = ({ domainOptions, routeOptions, consumerOptions }) => {
  const api = usePluginInstance('jwt-auth', { initialValues: JWT_INITIAL, parse: parseJwt, build: buildJwt });
  const nameOptions = useNameOptions(api, consumerOptions);
  return (
    <SectionCard title="JWT 认证（jwt-auth）" loading={api.loading}>
      <Alert type="info" showIcon style={{ marginBottom: 16 }} message="基于 jwt-auth 插件（优先级 340）。全局作用域配置 consumers（name/issuer/jwks/from_headers 等）与 global_auth；域名/路由作用域仅配置 allow 鉴权。认证通过后网关覆盖写入 X-Mse-Consumer 头标识调用方。" />
      <ScopeTargetBar api={api} domainOptions={domainOptions} routeOptions={routeOptions} />
      <NeedTargetAlert api={api} />
      <Form form={api.form} layout="vertical" initialValues={JWT_INITIAL}>
        <EnabledItem label="启用 JWT 认证" />
        {api.scope === 'global' ? (
          <>
            <GlobalAuthItem />
            <Form.Item label="绑定消费者（consumers）" name="consumerNames" tooltip="从「消费者」页已创建的消费者中选择名称；每个消费者需配置 issuer 与 jwks">
              <Select mode="multiple" style={{ width: '100%' }} placeholder="选择消费者" options={nameOptions} showSearch optionFilterProp="label" />
            </Form.Item>
            <Form.Item noStyle shouldUpdate={(p, c) => p.consumerNames !== c.consumerNames}>
              {({ getFieldValue }) => (getFieldValue('consumerNames') || []).map((name: string) => (
                // 内层消费者卡改 SubSection 透明节区，禁止卡中卡（§1.3.5 / §3.15）
                <SubSection key={name} title={`消费者「${name}」`} style={{ marginBottom: GAP }}>
                  <Form.Item label="签发者（issuer）" name={['jwtConsumers', name, 'issuer']} rules={[{ required: true, message: '请输入 issuer（需与 JWT payload 的 iss 一致）' }]}>
                    <Input placeholder="如 abcd 或 https://issuer.example.com" style={{ width: 360 }} />
                  </Form.Item>
                  <Form.Item label="JWKS（jwks）" name={['jwtConsumers', name, 'jwks']} rules={[{ required: true, message: '请输入 JWKS（RFC7517 JSON 字符串）' }]} tooltip={'由验签公钥/对称密钥组成的 JSON Web Key Set，形如 {"keys":[...]}'}>
                    <Input.TextArea rows={4} placeholder={'{"keys":[{"kty":"oct","kid":"123","k":"...","alg":"HS256"}]}'} />
                  </Form.Item>
                  <Space wrap>
                    <Form.Item label="保留 Token（keep_token）" name={['jwtConsumers', name, 'keep_token']} valuePropName="checked" initialValue={true} tooltip="转发给后端时是否保留 JWT，默认 true">
                      <Switch />
                    </Form.Item>
                    <Form.Item label="时钟偏移秒数（clock_skew_seconds）" name={['jwtConsumers', name, 'clock_skew_seconds']} tooltip="校验 exp/iat 允许的时钟偏移，默认 60 秒">
                      <InputNumber min={0} precision={0} style={{ width: 160 }} />
                    </Form.Item>
                  </Space>
                  <Text strong>从请求头抽取 JWT（from_headers）</Text>
                  <Form.List name={['jwtConsumers', name, 'from_headers']}>
                    {(fields, { add, remove }) => (
                      <div style={{ margin: '8px 0 12px' }}>
                        {fields.map(({ key, name: fieldName, ...rest }) => (
                          <Space key={key} align="baseline" style={{ display: 'flex', marginBottom: 8 }} wrap>
                            <Form.Item {...rest} name={[fieldName, 'name']} rules={[{ required: true, message: '请输入请求头名' }]} style={{ marginBottom: 0 }}>
                              <Input placeholder="请求头名，如 Authorization" style={{ width: 220 }} />
                            </Form.Item>
                            <Form.Item {...rest} name={[fieldName, 'value_prefix']} style={{ marginBottom: 0 }}>
                              <Input placeholder="值前缀，如 Bearer " style={{ width: 200 }} />
                            </Form.Item>
                            {/* 表单行删除统一图标化（§1.3.4） */}
                            <IconAction icon={<DeleteOutlined />} tip="删除请求头" danger onClick={() => remove(fieldName)} />
                          </Space>
                        ))}
                        <Button onClick={() => add({ name: '', value_prefix: '' })}>添加请求头</Button>
                      </div>
                    )}
                  </Form.List>
                  <Form.Item label="从 URL 参数抽取（from_params）" name={['jwtConsumers', name, 'from_params']} tooltip="每行一个参数名；未配置任何来源时插件默认 Authorization: Bearer 与 access_token">
                    <Input.TextArea rows={2} placeholder={'access_token'} style={{ width: 360 }} />
                  </Form.Item>
                  <Form.Item label="从 Cookie 抽取（from_cookies）" name={['jwtConsumers', name, 'from_cookies']} tooltip="每行一个 Cookie 名">
                    <Input.TextArea rows={2} placeholder={'token'} style={{ width: 360 }} />
                  </Form.Item>
                </SubSection>
              ))}
            </Form.Item>
          </>
        ) : (
          <AllowItem options={nameOptions} />
        )}
      </Form>
      <Alert type="warning" showIcon message="schema 说明：consumers 每项必填 name/issuer/jwks（wasm-cpp 实现）；from_headers 每项 {name, value_prefix}；from_params/from_cookies 为字符串数组；keep_token 默认 true、clock_skew_seconds 默认 60。global_auth 仅实例级别；域名/路由级仅下发 allow。remote_jwks/claims_to_headers 等可选字段本页未暴露。" />
      <SaveBar api={api} />
    </SectionCard>
  );
};

// ================= basic-auth =================
const BASIC_INITIAL = { enabled: false, global_auth: false, consumerNames: [], credentialMap: {}, allow: [] };
const parseBasic = (inst: AlbPluginInstance | null, scope: AlbInstanceScope): Record<string, any> => {
  const cfg = cfgOf(inst);
  const base = { enabled: !!(inst && inst.enabled) };
  if (scope !== 'global') {
    return { ...base, allow: Array.isArray(cfg.allow) ? cfg.allow : [], consumerNames: [], credentialMap: {}, global_auth: false };
  }
  const consumers = Array.isArray(cfg.consumers) ? cfg.consumers : [];
  const credentialMap: Record<string, string> = {};
  consumers.forEach((c: any) => { if (c && c.name) credentialMap[c.name] = credentialOf(c); });
  return { ...base, global_auth: !!cfg.global_auth, consumerNames: consumerNamesOf(cfg), credentialMap, allow: [] };
};
const buildBasic = (values: any, inst: AlbPluginInstance | null, scope: AlbInstanceScope): BuildResult => {
  if (scope !== 'global') return { configurations: { allow: values.allow || [] } };
  const names: string[] = values.consumerNames || [];
  if (!names.length) return { error: '请至少绑定一个消费者（consumers）' };
  const cfg = cfgOf(inst);
  const existing: Record<string, string> = {};
  (Array.isArray(cfg.consumers) ? cfg.consumers : []).forEach((c: any) => { if (c && c.name) existing[c.name] = credentialOf(c); });
  const map = values.credentialMap || {};
  const consumers: Record<string, any>[] = [];
  for (const name of names) {
    const credential = ((map[name] || '').trim()) || existing[name] || '';
    if (!credential) return { error: `请为消费者「${name}」填写凭证（credential，格式 用户名:密码）` };
    consumers.push({ name, credential });
  }
  return { configurations: { consumers, global_auth: !!values.global_auth } };
};
const BasicAuthPanel: React.FC<PanelProps> = ({ domainOptions, routeOptions, consumerOptions }) => {
  const api = usePluginInstance('basic-auth', { initialValues: BASIC_INITIAL, parse: parseBasic, build: buildBasic });
  const nameOptions = useNameOptions(api, consumerOptions);
  return (
    <SectionCard title="Basic 认证（basic-auth）" loading={api.loading}>
      <Alert type="info" showIcon style={{ marginBottom: 16 }} message="基于 basic-auth 插件（优先级 320）。全局作用域配置 consumers（name/credential，凭证为「用户名:密码」）与 global_auth；域名/路由作用域仅配置 allow 鉴权。" />
      <ScopeTargetBar api={api} domainOptions={domainOptions} routeOptions={routeOptions} />
      <NeedTargetAlert api={api} />
      <Form form={api.form} layout="vertical" initialValues={BASIC_INITIAL}>
        <EnabledItem label="启用 Basic 认证" />
        {api.scope === 'global' ? (
          <>
            <GlobalAuthItem />
            <Form.Item label="绑定消费者（consumers）" name="consumerNames" tooltip="从「消费者」页已创建的消费者中选择；凭证只写不回显，新绑定的消费者需在此填写凭证">
              <Select mode="multiple" style={{ width: '100%' }} placeholder="选择消费者" options={nameOptions} showSearch optionFilterProp="label" />
            </Form.Item>
            <Form.Item noStyle shouldUpdate={(p, c) => p.consumerNames !== c.consumerNames}>
              {({ getFieldValue }) => (getFieldValue('consumerNames') || []).map((name: string) => (
                <Form.Item key={name} label={`消费者「${name}」凭证（credential）`} name={['credentialMap', name]} rules={[{ required: true, message: '请填写凭证（用户名:密码）' }]}>
                  <Input.Password placeholder="用户名:密码，如 admin:123456" style={{ width: 360 }} autoComplete="new-password" />
                </Form.Item>
              ))}
            </Form.Item>
          </>
        ) : (
          <AllowItem options={nameOptions} />
        )}
      </Form>
      <Alert type="warning" showIcon message="schema 说明：consumers 每项为 {name, credential}，credential 为「用户名:密码」且不可重复；global_auth 仅实例级别。域名/路由级仅下发 allow（鉴权），不下发 consumers。" />
      <SaveBar api={api} />
    </SectionCard>
  );
};

// ================= key-auth =================
const KEY_INITIAL = { enabled: false, global_auth: false, consumerNames: [], credentialMap: {}, keys: '', in_query: true, in_header: true, allow: [] };
const parseKey = (inst: AlbPluginInstance | null, scope: AlbInstanceScope): Record<string, any> => {
  const cfg = cfgOf(inst);
  const base = { enabled: !!(inst && inst.enabled) };
  if (scope !== 'global') {
    return { ...base, allow: Array.isArray(cfg.allow) ? cfg.allow : [], consumerNames: [], credentialMap: {}, keys: '', in_query: true, in_header: true, global_auth: false };
  }
  const consumers = Array.isArray(cfg.consumers) ? cfg.consumers : [];
  const credentialMap: Record<string, string> = {};
  consumers.forEach((c: any) => { if (c && c.name) credentialMap[c.name] = credentialOf(c); });
  return {
    ...base,
    global_auth: !!cfg.global_auth,
    consumerNames: consumerNamesOf(cfg),
    credentialMap,
    keys: toLines(cfg.keys),
    in_query: cfg.in_query !== false,
    in_header: cfg.in_header !== false,
    allow: [],
  };
};
const buildKey = (values: any, inst: AlbPluginInstance | null, scope: AlbInstanceScope): BuildResult => {
  if (scope !== 'global') return { configurations: { allow: values.allow || [] } };
  const names: string[] = values.consumerNames || [];
  if (!names.length) return { error: '请至少绑定一个消费者（consumers）' };
  const keys = parseLines(values.keys);
  if (!keys.length) return { error: '请至少配置一个 API Key 来源字段名（keys）' };
  const inQuery = !!values.in_query;
  const inHeader = !!values.in_header;
  if (!inQuery && !inHeader) return { error: 'in_query 与 in_header 至少有一个为 true' };
  const cfg = cfgOf(inst);
  const existing: Record<string, string> = {};
  (Array.isArray(cfg.consumers) ? cfg.consumers : []).forEach((c: any) => { if (c && c.name) existing[c.name] = credentialOf(c); });
  const map = values.credentialMap || {};
  const consumers: Record<string, any>[] = [];
  for (const name of names) {
    const credential = ((map[name] || '').trim()) || existing[name] || '';
    if (!credential) return { error: `请为消费者「${name}」填写凭证（credential，即 API Key）` };
    consumers.push({ name, credential });
  }
  return { configurations: { consumers, keys, in_query: inQuery, in_header: inHeader, global_auth: !!values.global_auth } };
};
const KeyAuthPanel: React.FC<PanelProps> = ({ domainOptions, routeOptions, consumerOptions }) => {
  const api = usePluginInstance('key-auth', { initialValues: KEY_INITIAL, parse: parseKey, build: buildKey });
  const nameOptions = useNameOptions(api, consumerOptions);
  return (
    <SectionCard title="Key 认证（key-auth）" loading={api.loading}>
      <Alert type="info" showIcon style={{ marginBottom: 16 }} message="基于 key-auth 插件（优先级 310）。全局作用域配置 consumers（name/credential）、keys、in_query/in_header 与 global_auth；域名/路由作用域仅配置 allow 鉴权。" />
      {api.scope === 'global' && (
        <Alert type="warning" showIcon style={{ marginBottom: 16 }} message="提示：key-auth 的全局实例通常由「消费者」页以 internal 方式统一管理（凭证只写不回显）。本页读写的是独立的非 internal 全局实例；若已在「消费者」页维护凭证，建议优先在消费者页管理，避免两份配置不一致。" />
      )}
      <ScopeTargetBar api={api} domainOptions={domainOptions} routeOptions={routeOptions} />
      <NeedTargetAlert api={api} />
      <Form form={api.form} layout="vertical" initialValues={KEY_INITIAL}>
        <EnabledItem label="启用 Key 认证" />
        {api.scope === 'global' ? (
          <>
            <GlobalAuthItem />
            <Form.Item label="绑定消费者（consumers）" name="consumerNames" tooltip="从「消费者」页已创建的消费者中选择；凭证只写不回显，新绑定的消费者需在此填写 API Key">
              <Select mode="multiple" style={{ width: '100%' }} placeholder="选择消费者" options={nameOptions} showSearch optionFilterProp="label" />
            </Form.Item>
            <Form.Item noStyle shouldUpdate={(p, c) => p.consumerNames !== c.consumerNames}>
              {({ getFieldValue }) => (getFieldValue('consumerNames') || []).map((name: string) => (
                <Form.Item key={name} label={`消费者「${name}」凭证（credential）`} name={['credentialMap', name]} rules={[{ required: true, message: '请填写凭证（API Key）' }]}>
                  <Input.Password placeholder="API Key，如 2bda943c-ba2b-11ec-ba07-00163e1250b5" style={{ width: 360 }} autoComplete="new-password" />
                </Form.Item>
              ))}
            </Form.Item>
            <Form.Item label="API Key 来源字段名（keys）" name="keys" rules={[{ required: true, message: '请至少配置一个来源字段名' }]} tooltip="每行一个，可为 URL 参数名或 HTTP 请求头名，如 apikey、x-api-key">
              <Input.TextArea rows={3} placeholder={'apikey\nx-api-key'} style={{ width: 360 }} />
            </Form.Item>
            <Space wrap>
              <Form.Item label="从 URL 参数解析（in_query）" name="in_query" valuePropName="checked" tooltip="默认 true">
                <Switch />
              </Form.Item>
              <Form.Item label="从请求头解析（in_header）" name="in_header" valuePropName="checked" tooltip="默认 true；与 in_query 至少一个为 true">
                <Switch />
              </Form.Item>
            </Space>
          </>
        ) : (
          <AllowItem options={nameOptions} />
        )}
      </Form>
      <Alert type="warning" showIcon message="schema 说明：consumers 每项为 {name, credential}，credential 不可重复；keys 为字符串数组（必填）；in_query/in_header 至少一个为 true（默认均 true）；global_auth 仅实例级别。域名/路由级仅下发 allow。" />
      <SaveBar api={api} />
    </SectionCard>
  );
};

// ================= hmac-auth =================
const HMAC_INITIAL = { enabled: false, global_auth: false, date_offset: null, consumers: [{ name: '', key: '', secret: '' }], allow: [] };
const parseHmac = (inst: AlbPluginInstance | null, scope: AlbInstanceScope): Record<string, any> => {
  const cfg = cfgOf(inst);
  const base = { enabled: !!(inst && inst.enabled) };
  if (scope !== 'global') {
    return { ...base, allow: Array.isArray(cfg.allow) ? cfg.allow : [], consumers: [{ name: '', key: '', secret: '' }], date_offset: null, global_auth: false };
  }
  const consumers = (Array.isArray(cfg.consumers) ? cfg.consumers : []).map((c: any) => ({
    name: (c && c.name) || '', key: (c && c.key) || '', secret: (c && c.secret) || '',
  }));
  return {
    ...base,
    global_auth: !!cfg.global_auth,
    date_offset: typeof cfg.date_offset === 'number' ? cfg.date_offset : null,
    consumers: consumers.length ? consumers : [{ name: '', key: '', secret: '' }],
    allow: [],
  };
};
const buildHmac = (values: any, inst: AlbPluginInstance | null, scope: AlbInstanceScope): BuildResult => {
  if (scope !== 'global') return { configurations: { allow: values.allow || [] } };
  const rows = (values.consumers || []).map((r: any) => ({
    name: (r.name || '').trim(), key: (r.key || '').trim(), secret: (r.secret || '').trim(),
  })).filter((r: any) => r.name || r.key || r.secret);
  if (!rows.length) return { error: '请至少配置一个消费者（consumers）' };
  for (const r of rows) {
    if (!r.name || !r.key || !r.secret) return { error: '每个消费者需完整填写 name/key/secret' };
  }
  const configurations: Record<string, any> = { consumers: rows, global_auth: !!values.global_auth };
  if (values.date_offset != null) configurations.date_offset = Number(values.date_offset);
  return { configurations };
};
const HmacAuthPanel: React.FC<PanelProps> = ({ domainOptions, routeOptions, consumerOptions }) => {
  const api = usePluginInstance('hmac-auth', { initialValues: HMAC_INITIAL, parse: parseHmac, build: buildHmac });
  const nameOptions = useNameOptions(api, consumerOptions);
  return (
    <SectionCard title="HMAC 认证（hmac-auth）" loading={api.loading}>
      <Alert type="info" showIcon style={{ marginBottom: 16 }} message="基于 hmac-auth 插件（优先级 330）。全局作用域配置 consumers（name/key/secret）与 date_offset、global_auth；域名/路由作用域仅配置 allow 鉴权。客户端用 x-ca-key 携带 key，并用 secret 生成签名。" />
      <ScopeTargetBar api={api} domainOptions={domainOptions} routeOptions={routeOptions} />
      <NeedTargetAlert api={api} />
      <Form form={api.form} layout="vertical" initialValues={HMAC_INITIAL}>
        <EnabledItem label="启用 HMAC 认证" />
        {api.scope === 'global' ? (
          <>
            <GlobalAuthItem />
            <Form.Item label="最大时间偏移秒数（date_offset）" name="date_offset" tooltip="根据请求头 Date 解析客户端 UTC 时间，允许的最大偏移（秒），用于防重放；留空则不校验">
              <InputNumber min={0} precision={0} style={{ width: 200 }} />
            </Form.Item>
            <Text strong>消费者（consumers）</Text>
            <Form.List name="consumers">
              {(fields, { add, remove }) => (
                <div style={{ margin: '8px 0 12px' }}>
                  {fields.map(({ key, name, ...rest }) => (
                    <Space key={key} align="baseline" style={{ display: 'flex', marginBottom: 8 }} wrap>
                      <Form.Item {...rest} name={[name, 'name']} rules={[{ required: true, message: '请输入名称' }]} style={{ marginBottom: 0 }}>
                        <Input placeholder="消费者名称" style={{ width: 180 }} />
                      </Form.Item>
                      <Form.Item {...rest} name={[name, 'key']} rules={[{ required: true, message: '请输入 key' }]} style={{ marginBottom: 0 }}>
                        <Input placeholder="key（x-ca-key）" style={{ width: 200 }} />
                      </Form.Item>
                      <Form.Item {...rest} name={[name, 'secret']} rules={[{ required: true, message: '请输入 secret' }]} style={{ marginBottom: 0 }}>
                        <Input.Password placeholder="secret" style={{ width: 200 }} autoComplete="new-password" />
                      </Form.Item>
                      <IconAction icon={<DeleteOutlined />} tip="删除消费者" danger disabled={fields.length <= 1} onClick={() => remove(name)} />
                    </Space>
                  ))}
                  <Button onClick={() => add({ name: '', key: '', secret: '' })}>添加消费者</Button>
                </div>
              )}
            </Form.List>
          </>
        ) : (
          <AllowItem options={nameOptions} />
        )}
      </Form>
      <Alert type="warning" showIcon message="schema 说明：consumers 每项为 {name, key, secret}，key 不可重复；date_offset 选填（秒）；global_auth 仅实例级别。域名/路由级仅下发 allow。" />
      <SaveBar api={api} />
    </SectionCard>
  );
};

// ================= oidc =================
const OIDC_INITIAL = {
  enabled: false, client_id: '', client_secret: '', oidc_issuer_url: '', redirect_url: '', scope: 'openid', provider: 'oidc',
  service_name: '', service_port: null, service_host: '', cookie_secret: '', cookie_name: '_oauth2_proxy', cookie_expire: '168h0m0s',
  cookie_secure: true, cookie_httponly: true, cookie_samesite: '', pass_authorization_header: true, pass_access_token: false,
  match_type: 'whitelist', oidc_verifier_request_timeout: 2000, match_list: [],
};
const parseOidc = (inst: AlbPluginInstance | null): Record<string, any> => {
  const cfg = cfgOf(inst);
  const matchList = (Array.isArray(cfg.match_list) ? cfg.match_list : []).map((r: any) => ({
    match_rule_domain: (r && r.match_rule_domain) || '', match_rule_path: (r && r.match_rule_path) || '', match_rule_type: (r && r.match_rule_type) || 'prefix',
  }));
  return {
    enabled: !!(inst && inst.enabled),
    client_id: cfg.client_id || '', client_secret: cfg.client_secret || '', oidc_issuer_url: cfg.oidc_issuer_url || '',
    redirect_url: cfg.redirect_url || '', scope: cfg.scope || 'openid', provider: cfg.provider || 'oidc',
    service_name: cfg.service_name || '', service_port: typeof cfg.service_port === 'number' ? cfg.service_port : null, service_host: cfg.service_host || '',
    cookie_secret: cfg.cookie_secret || '', cookie_name: cfg.cookie_name || '_oauth2_proxy', cookie_expire: cfg.cookie_expire || '168h0m0s',
    cookie_secure: cfg.cookie_secure !== false, cookie_httponly: cfg.cookie_httponly !== false, cookie_samesite: cfg.cookie_samesite || '',
    pass_authorization_header: cfg.pass_authorization_header !== false, pass_access_token: !!cfg.pass_access_token,
    match_type: cfg.match_type === 'blacklist' ? 'blacklist' : 'whitelist',
    oidc_verifier_request_timeout: typeof cfg.oidc_verifier_request_timeout === 'number' ? cfg.oidc_verifier_request_timeout : 2000,
    match_list: matchList,
  };
};
const buildOidc = (values: any): BuildResult => {
  const clientId = (values.client_id || '').trim();
  const clientSecret = (values.client_secret || '').trim();
  const issuer = (values.oidc_issuer_url || '').trim();
  const redirect = (values.redirect_url || '').trim();
  const serviceName = (values.service_name || '').trim();
  if (!clientId) return { error: '请输入 OAuth Client ID（client_id）' };
  if (!clientSecret) return { error: '请输入 OAuth Client Secret（client_secret）' };
  if (!issuer) return { error: '请输入 OIDC Issuer URL（oidc_issuer_url）' };
  if (!redirect) return { error: '请输入 OAuth 重定向 URL（redirect_url）' };
  if (!serviceName) return { error: '请输入 OIDC 服务名称（service_name，需先在服务来源中配置）' };
  const configurations: Record<string, any> = {
    client_id: clientId, client_secret: clientSecret, oidc_issuer_url: issuer, redirect_url: redirect,
    scope: (values.scope || '').trim() || 'openid', provider: (values.provider || '').trim() || 'oidc',
    service_name: serviceName, cookie_secure: !!values.cookie_secure, cookie_httponly: !!values.cookie_httponly,
    pass_authorization_header: !!values.pass_authorization_header, pass_access_token: !!values.pass_access_token,
    match_type: values.match_type === 'blacklist' ? 'blacklist' : 'whitelist',
  };
  if (values.service_port != null) configurations.service_port = Number(values.service_port);
  if ((values.service_host || '').trim()) configurations.service_host = values.service_host.trim();
  if ((values.cookie_secret || '').trim()) configurations.cookie_secret = values.cookie_secret.trim();
  if ((values.cookie_name || '').trim()) configurations.cookie_name = values.cookie_name.trim();
  if ((values.cookie_expire || '').trim()) configurations.cookie_expire = values.cookie_expire.trim();
  if (values.cookie_samesite) configurations.cookie_samesite = values.cookie_samesite;
  if (values.oidc_verifier_request_timeout != null) configurations.oidc_verifier_request_timeout = Number(values.oidc_verifier_request_timeout);
  const matchList = (values.match_list || [])
    .map((r: any) => ({
      match_rule_domain: (r.match_rule_domain || '').trim(), match_rule_path: (r.match_rule_path || '').trim(), match_rule_type: r.match_rule_type || 'prefix',
    }))
    .filter((r: any) => r.match_rule_domain || r.match_rule_path);
  if (matchList.length) configurations.match_list = matchList;
  return { configurations };
};
const OidcPanel: React.FC<PanelProps> = ({ domainOptions, routeOptions }) => {
  const api = usePluginInstance('oidc', { initialValues: OIDC_INITIAL, parse: parseOidc, build: buildOidc });
  return (
    <SectionCard title="OIDC 认证（oidc）" loading={api.loading}>
      <Alert type="info" showIcon style={{ marginBottom: 16 }} message="基于 oidc 插件（优先级 350）。需先在「服务来源」配置 OIDC Provider 服务（service_name），插件初始化时访问该服务获取 openid-configuration。验证后请求携带 Authorization（IDToken）。" />
      <ScopeTargetBar api={api} domainOptions={domainOptions} routeOptions={routeOptions} />
      <NeedTargetAlert api={api} />
      <Form form={api.form} layout="vertical" initialValues={OIDC_INITIAL}>
        <EnabledItem label="启用 OIDC 认证" />
        <Form.Item label="Client ID（client_id）" name="client_id" rules={[{ required: true, message: '请输入 client_id' }]}>
          <Input placeholder="OAuth Client ID" style={{ width: 360 }} />
        </Form.Item>
        <Form.Item label="Client Secret（client_secret）" name="client_secret" rules={[{ required: true, message: '请输入 client_secret' }]}>
          <Input.Password placeholder="OAuth Client Secret" style={{ width: 360 }} autoComplete="new-password" />
        </Form.Item>
        <Form.Item label="Issuer URL（oidc_issuer_url）" name="oidc_issuer_url" rules={[{ required: true, message: '请输入 oidc_issuer_url' }]}>
          <Input placeholder="https://dev-xxx.us.auth0.com/" style={{ width: 420 }} />
        </Form.Item>
        <Form.Item label="重定向 URL（redirect_url）" name="redirect_url" rules={[{ required: true, message: '请输入 redirect_url' }]}>
          <Input placeholder="https://internalapp.yourcompany.com/oauth2/callback" style={{ width: 420 }} />
        </Form.Item>
        <Form.Item label="Scope（scope）" name="scope" tooltip="OAuth scope，空格分隔，如 openid email offline_access">
          <Input placeholder="openid email" style={{ width: 360 }} />
        </Form.Item>
        <Form.Item label="Provider（provider）" name="provider" tooltip="OAuth provider，默认 oidc；可为 aliyun/github 等">
          <Input placeholder="oidc" style={{ width: 240 }} />
        </Form.Item>
        {/* 卡内 Divider 一律 dashed（§1.3.5） */}
        <Divider dashed style={{ margin: '8px 0 12px' }} />
        <Text strong>OIDC 服务（需先在服务来源中配置）</Text>
        <Space wrap style={{ marginTop: 8 }}>
          <Form.Item label="服务名称（service_name）" name="service_name" rules={[{ required: true, message: '请输入 service_name' }]}>
            <Input placeholder="如 auth.dns / keycloak.static" style={{ width: 240 }} />
          </Form.Item>
          <Form.Item label="服务端口（service_port）" name="service_port">
            <InputNumber min={1} max={65535} precision={0} style={{ width: 140 }} />
          </Form.Item>
          <Form.Item label="服务 Host（service_host）" name="service_host" tooltip="固定地址服务时填写，如 127.0.0.1:9090">
            <Input placeholder="选填" style={{ width: 220 }} />
          </Form.Item>
        </Space>
        <Divider dashed style={{ margin: '8px 0 12px' }} />
        <Text strong>Cookie 与令牌传递</Text>
        <Space wrap style={{ marginTop: 8 }}>
          <Form.Item label="Cookie 密钥（cookie_secret）" name="cookie_secret" tooltip="用于加密 cookie 的种子串（可 base64），建议填写">
            <Input.Password placeholder="选填，建议填写" style={{ width: 260 }} autoComplete="new-password" />
          </Form.Item>
          <Form.Item label="Cookie 名称（cookie_name）" name="cookie_name">
            <Input placeholder="_oauth2_proxy" style={{ width: 200 }} />
          </Form.Item>
          <Form.Item label="Cookie 有效期（cookie_expire）" name="cookie_expire" tooltip="duration 字符串，如 168h0m0s；0 为会话级">
            <Input placeholder="168h0m0s" style={{ width: 160 }} />
          </Form.Item>
          <Form.Item label="SameSite（cookie_samesite）" name="cookie_samesite">
            <Select style={{ width: 140 }} options={[{ value: '', label: '默认（空）' }, { value: 'lax', label: 'lax' }, { value: 'strict', label: 'strict' }, { value: 'none', label: 'none' }]} />
          </Form.Item>
        </Space>
        <Space wrap>
          <Form.Item label="Secure Cookie（cookie_secure）" name="cookie_secure" valuePropName="checked" tooltip="仅 HTTPS，默认 true"><Switch /></Form.Item>
          <Form.Item label="HttpOnly（cookie_httponly）" name="cookie_httponly" valuePropName="checked" tooltip="默认 true"><Switch /></Form.Item>
          <Form.Item label="传递 IDToken（pass_authorization_header）" name="pass_authorization_header" valuePropName="checked" tooltip="经 Authorization Bearer 传给上游，默认 true"><Switch /></Form.Item>
          <Form.Item label="传递 AccessToken（pass_access_token）" name="pass_access_token" valuePropName="checked" tooltip="经 X-Forwarded-Access-Token 传给上游，默认 false"><Switch /></Form.Item>
        </Space>
        <Form.Item label="Verifier 发现超时毫秒（oidc_verifier_request_timeout）" name="oidc_verifier_request_timeout">
          <InputNumber min={1} precision={0} style={{ width: 180 }} />
        </Form.Item>
        <Divider dashed style={{ margin: '8px 0 12px' }} />
        <Text strong>黑白名单（match_type / match_list）</Text>
        <Form.Item label="匹配模式（match_type）" name="match_type" style={{ marginTop: 8 }} tooltip="whitelist：命中规则跳过验证；blacklist：命中规则才验证">
          <Select style={{ width: 220 }} options={[{ value: 'whitelist', label: '白名单（whitelist）' }, { value: 'blacklist', label: '黑名单（blacklist）' }]} />
        </Form.Item>
        <Form.List name="match_list">
          {(fields, { add, remove }) => (
            <div style={{ marginBottom: 12 }}>
              {fields.map(({ key, name, ...rest }) => (
                <Space key={key} align="baseline" style={{ display: 'flex', marginBottom: 8 }} wrap>
                  <Form.Item {...rest} name={[name, 'match_rule_domain']} style={{ marginBottom: 0 }}>
                    <Input placeholder="域名，如 *.bar.com" style={{ width: 200 }} />
                  </Form.Item>
                  <Form.Item {...rest} name={[name, 'match_rule_path']} style={{ marginBottom: 0 }}>
                    <Input placeholder="路径，如 /foo" style={{ width: 180 }} />
                  </Form.Item>
                  <Form.Item {...rest} name={[name, 'match_rule_type']} style={{ marginBottom: 0 }}>
                    <Select style={{ width: 130 }} options={[{ value: 'exact', label: 'exact' }, { value: 'prefix', label: 'prefix' }, { value: 'regex', label: 'regex' }]} />
                  </Form.Item>
                  <IconAction icon={<DeleteOutlined />} tip="删除匹配规则" danger onClick={() => remove(name)} />
                </Space>
              ))}
              <Button onClick={() => add({ match_rule_domain: '', match_rule_path: '', match_rule_type: 'prefix' })}>添加匹配规则</Button>
            </div>
          )}
        </Form.List>
      </Form>
      <Alert type="warning" showIcon message="schema 说明：字段名以 README 为准（issuer 对应 oidc_issuer_url，scopes 对应 scope）；service_name 必填且需先配置服务来源；match_list 每项 {match_rule_domain, match_rule_path, match_rule_type}。cookie_domains/cookie_path/cookie_refresh/cookie_csrf_* 等可选字段本页未暴露。" />
      <SaveBar api={api} />
    </SectionCard>
  );
};

// ================= ext-auth =================
const EXT_INITIAL = {
  enabled: false,
  http_service: {
    endpoint_mode: 'envoy',
    endpoint: { service_name: '', service_port: 80, service_host: '', path_prefix: '', path: '', request_method: 'GET' },
    timeout: 1000,
    authorization_request: { with_request_body: false, max_request_body_bytes: null, allowed_headers: '' },
    authorization_response: { allowed_upstream_headers: '' },
  },
  failure_mode_allow: false, failure_mode_allow_header_add: false, status_on_error: 403, match_type: 'whitelist', match_list: [],
};
const parseExt = (inst: AlbPluginInstance | null): Record<string, any> => {
  const cfg = cfgOf(inst);
  const hs = cfg.http_service || {};
  const ep = hs.endpoint || {};
  const ar = hs.authorization_request || {};
  const ap = hs.authorization_response || {};
  const exactLines = (arr: any): string => (Array.isArray(arr) ? arr.map((m: any) => m && m.exact).filter(Boolean).join('\n') : '');
  const matchList = (Array.isArray(cfg.match_list) ? cfg.match_list : []).map((r: any) => ({
    match_rule_domain: (r && r.match_rule_domain) || '', match_rule_path: (r && r.match_rule_path) || '', match_rule_type: (r && r.match_rule_type) || 'prefix',
  }));
  return {
    enabled: !!(inst && inst.enabled),
    http_service: {
      endpoint_mode: hs.endpoint_mode === 'forward_auth' ? 'forward_auth' : 'envoy',
      endpoint: {
        service_name: ep.service_name || '', service_port: typeof ep.service_port === 'number' ? ep.service_port : 80,
        service_host: ep.service_host || '', path_prefix: ep.path_prefix || '', path: ep.path || '', request_method: ep.request_method || 'GET',
      },
      timeout: typeof hs.timeout === 'number' ? hs.timeout : 1000,
      authorization_request: {
        with_request_body: !!ar.with_request_body,
        max_request_body_bytes: typeof ar.max_request_body_bytes === 'number' ? ar.max_request_body_bytes : null,
        allowed_headers: exactLines(ar.allowed_headers),
      },
      authorization_response: { allowed_upstream_headers: exactLines(ap.allowed_upstream_headers) },
    },
    failure_mode_allow: !!cfg.failure_mode_allow, failure_mode_allow_header_add: !!cfg.failure_mode_allow_header_add,
    status_on_error: typeof cfg.status_on_error === 'number' ? cfg.status_on_error : 403,
    match_type: cfg.match_type === 'blacklist' ? 'blacklist' : 'whitelist', match_list: matchList,
  };
};
const buildExt = (values: any): BuildResult => {
  const hs = values.http_service || {};
  const ep = hs.endpoint || {};
  const mode = hs.endpoint_mode === 'forward_auth' ? 'forward_auth' : 'envoy';
  const serviceName = (ep.service_name || '').trim();
  if (!serviceName) return { error: '请输入授权服务名称（http_service.endpoint.service_name，带服务类型 FQDN）' };
  const endpoint: Record<string, any> = { service_name: serviceName };
  if (ep.service_port != null) endpoint.service_port = Number(ep.service_port);
  if ((ep.service_host || '').trim()) endpoint.service_host = ep.service_host.trim();
  if (mode === 'envoy') {
    const pathPrefix = (ep.path_prefix || '').trim();
    if (!pathPrefix) return { error: 'endpoint_mode 为 envoy 时必填请求路径前缀（path_prefix）' };
    endpoint.path_prefix = pathPrefix;
  } else {
    const path = (ep.path || '').trim();
    if (!path) return { error: 'endpoint_mode 为 forward_auth 时必填请求路径（path）' };
    endpoint.path = path;
    endpoint.request_method = (ep.request_method || 'GET').trim() || 'GET';
  }
  const httpService: Record<string, any> = { endpoint_mode: mode, endpoint };
  if (hs.timeout != null) httpService.timeout = Number(hs.timeout);
  const ar = hs.authorization_request || {};
  const authorizationRequest: Record<string, any> = {};
  if (ar.with_request_body) authorizationRequest.with_request_body = true;
  if (ar.max_request_body_bytes != null) authorizationRequest.max_request_body_bytes = Number(ar.max_request_body_bytes);
  const allowedHeaders = parseLines(ar.allowed_headers).map((h) => ({ exact: h }));
  if (allowedHeaders.length) authorizationRequest.allowed_headers = allowedHeaders;
  if (Object.keys(authorizationRequest).length) httpService.authorization_request = authorizationRequest;
  const ap = hs.authorization_response || {};
  const allowedUpstream = parseLines(ap.allowed_upstream_headers).map((h) => ({ exact: h }));
  if (allowedUpstream.length) httpService.authorization_response = { allowed_upstream_headers: allowedUpstream };
  const configurations: Record<string, any> = {
    http_service: httpService,
    failure_mode_allow: !!values.failure_mode_allow,
    failure_mode_allow_header_add: !!values.failure_mode_allow_header_add,
    status_on_error: Number(values.status_on_error) > 0 ? Number(values.status_on_error) : 403,
    match_type: values.match_type === 'blacklist' ? 'blacklist' : 'whitelist',
  };
  const matchList = (values.match_list || [])
    .map((r: any) => ({ match_rule_domain: (r.match_rule_domain || '').trim(), match_rule_path: (r.match_rule_path || '').trim(), match_rule_type: r.match_rule_type || 'prefix' }))
    .filter((r: any) => r.match_rule_domain || r.match_rule_path);
  if (matchList.length) configurations.match_list = matchList;
  return { configurations };
};
const ExtAuthPanel: React.FC<PanelProps> = ({ domainOptions, routeOptions }) => {
  const api = usePluginInstance('ext-auth', { initialValues: EXT_INITIAL, parse: parseExt, build: buildExt });
  return (
    <SectionCard title="外部认证（ext-auth）" loading={api.loading}>
      <Alert type="info" showIcon style={{ marginBottom: 16 }} message="基于 ext-auth 插件（优先级 360），向外部授权服务发送鉴权请求。核心为 http_service（endpoint_mode/endpoint/timeout）；endpoint/timeout 嵌套在 http_service 下（以 README 为准）。" />
      <ScopeTargetBar api={api} domainOptions={domainOptions} routeOptions={routeOptions} />
      <NeedTargetAlert api={api} />
      <Form form={api.form} layout="vertical" initialValues={EXT_INITIAL}>
        <EnabledItem label="启用外部认证" />
        <Form.Item label="端点模式（http_service.endpoint_mode）" name={['http_service', 'endpoint_mode']} tooltip="envoy：沿用原始方法，path_prefix 拼接原始路径；forward_auth：用配置的 request_method 与 path">
          <Select style={{ width: 240 }} options={[{ value: 'envoy', label: 'envoy' }, { value: 'forward_auth', label: 'forward_auth' }]} />
        </Form.Item>
        <Form.Item label="授权服务名称（endpoint.service_name）" name={['http_service', 'endpoint', 'service_name']} rules={[{ required: true, message: '请输入 service_name' }]} tooltip="带服务类型的完整 FQDN，如 ext-auth.dns、ext-auth.my-ns.svc.cluster.local">
          <Input placeholder="ext-auth.backend.svc.cluster.local" style={{ width: 420 }} />
        </Form.Item>
        <Space wrap>
          <Form.Item label="服务端口（endpoint.service_port）" name={['http_service', 'endpoint', 'service_port']} tooltip="默认 80">
            <InputNumber min={1} max={65535} precision={0} style={{ width: 140 }} />
          </Form.Item>
          <Form.Item label="服务 Host（endpoint.service_host）" name={['http_service', 'endpoint', 'service_host']} tooltip="选填，不填与 FQDN 一致">
            <Input placeholder="选填" style={{ width: 220 }} />
          </Form.Item>
          <Form.Item label="超时毫秒（http_service.timeout）" name={['http_service', 'timeout']} tooltip="连接超时，默认 1000ms">
            <InputNumber min={1} precision={0} style={{ width: 160 }} />
          </Form.Item>
        </Space>
        <Form.Item noStyle shouldUpdate={(p, c) => p.http_service?.endpoint_mode !== c.http_service?.endpoint_mode}>
          {({ getFieldValue }) => getFieldValue(['http_service', 'endpoint_mode']) === 'forward_auth' ? (
            <Space wrap>
              <Form.Item label="请求路径（endpoint.path）" name={['http_service', 'endpoint', 'path']} rules={[{ required: true, message: 'forward_auth 模式必填 path' }]}>
                <Input placeholder="/auth" style={{ width: 240 }} />
              </Form.Item>
              <Form.Item label="请求方法（endpoint.request_method）" name={['http_service', 'endpoint', 'request_method']} tooltip="默认 GET">
                <Select style={{ width: 140 }} options={['GET', 'POST', 'PUT', 'DELETE', 'HEAD', 'PATCH'].map((m) => ({ value: m, label: m }))} />
              </Form.Item>
            </Space>
          ) : (
            <Form.Item label="请求路径前缀（endpoint.path_prefix）" name={['http_service', 'endpoint', 'path_prefix']} rules={[{ required: true, message: 'envoy 模式必填 path_prefix' }]} tooltip="必须为绝对且规范的路径，拼接原始请求路径">
              <Input placeholder="/auth" style={{ width: 240 }} />
            </Form.Item>
          )}
        </Form.Item>
        <Divider dashed style={{ margin: '8px 0 12px' }} />
        <Text strong>鉴权请求/响应（可选）</Text>
        <Space wrap style={{ marginTop: 8 }}>
          <Form.Item label="携带请求体（with_request_body）" name={['http_service', 'authorization_request', 'with_request_body']} valuePropName="checked" tooltip="缓冲客户端请求体发送至鉴权请求，默认 false"><Switch /></Form.Item>
          <Form.Item label="请求体最大字节（max_request_body_bytes）" name={['http_service', 'authorization_request', 'max_request_body_bytes']} tooltip="超过返回 413；默认 10MB">
            <InputNumber min={1} precision={0} style={{ width: 180 }} />
          </Form.Item>
        </Space>
        <Form.Item label="转发至授权服务的请求头（allowed_headers）" name={['http_service', 'authorization_request', 'allowed_headers']} tooltip="每行一个请求头名，按精确匹配（exact）下发；Authorization 默认自动携带">
          <Input.TextArea rows={2} placeholder={'x-auth-version'} style={{ width: 360 }} />
        </Form.Item>
        <Form.Item label="回传至上游的响应头（allowed_upstream_headers）" name={['http_service', 'authorization_response', 'allowed_upstream_headers']} tooltip="每行一个响应头名，按精确匹配（exact）下发">
          <Input.TextArea rows={2} placeholder={'x-user-id'} style={{ width: 360 }} />
        </Form.Item>
        <Divider dashed style={{ margin: '8px 0 12px' }} />
        <Text strong>失败策略与黑白名单</Text>
        <Space wrap style={{ marginTop: 8 }}>
          <Form.Item label="失败放行（failure_mode_allow）" name="failure_mode_allow" valuePropName="checked" tooltip="通信失败或 5xx 时仍放行，默认 false"><Switch /></Form.Item>
          <Form.Item label="失败放行加头（failure_mode_allow_header_add）" name="failure_mode_allow_header_add" valuePropName="checked" tooltip="与 failure_mode_allow 同时为 true 时添加 x-envoy-auth-failure-mode-allowed: true"><Switch /></Form.Item>
          <Form.Item label="错误状态码（status_on_error）" name="status_on_error" tooltip="授权服务不可达或 5xx 时返回给客户端的状态码，默认 403">
            <InputNumber min={100} max={599} precision={0} style={{ width: 140 }} />
          </Form.Item>
          <Form.Item label="匹配模式（match_type）" name="match_type">
            <Select style={{ width: 200 }} options={[{ value: 'whitelist', label: '白名单（whitelist）' }, { value: 'blacklist', label: '黑名单（blacklist）' }]} />
          </Form.Item>
        </Space>
        <Form.List name="match_list">
          {(fields, { add, remove }) => (
            <div style={{ marginBottom: 12 }}>
              {fields.map(({ key, name, ...rest }) => (
                <Space key={key} align="baseline" style={{ display: 'flex', marginBottom: 8 }} wrap>
                  <Form.Item {...rest} name={[name, 'match_rule_domain']} style={{ marginBottom: 0 }}>
                    <Input placeholder="域名，如 api.example.com" style={{ width: 200 }} />
                  </Form.Item>
                  <Form.Item {...rest} name={[name, 'match_rule_path']} style={{ marginBottom: 0 }}>
                    <Input placeholder="路径，如 /public" style={{ width: 180 }} />
                  </Form.Item>
                  <Form.Item {...rest} name={[name, 'match_rule_type']} style={{ marginBottom: 0 }}>
                    <Select style={{ width: 130 }} options={['exact', 'prefix', 'suffix', 'contains', 'regex'].map((t) => ({ value: t, label: t }))} />
                  </Form.Item>
                  <IconAction icon={<DeleteOutlined />} tip="删除匹配规则" danger onClick={() => remove(name)} />
                </Space>
              ))}
              <Button onClick={() => add({ match_rule_domain: '', match_rule_path: '', match_rule_type: 'prefix' })}>添加匹配规则</Button>
            </div>
          )}
        </Form.List>
      </Form>
      <Alert type="warning" showIcon message="schema 说明：endpoint/timeout 嵌套于 http_service；envoy 模式必填 path_prefix，forward_auth 模式必填 path（request_method 默认 GET）；allowed_headers/allowed_upstream_headers 本页按精确匹配（exact）下发。headers_to_add/allowed_properties/allowed_client_headers/match_rule_method/match_rule_headers 等可选字段本页未暴露。" />
      <SaveBar api={api} />
    </SectionCard>
  );
};

// ================= opa =================
const OPA_INITIAL = { enabled: false, serviceSource: 'k8s', serviceName: '', servicePort: '', namespace: '', host: '', policy: '', timeout: '5s' };
const parseOpa = (inst: AlbPluginInstance | null): Record<string, any> => {
  const cfg = cfgOf(inst);
  return {
    enabled: !!(inst && inst.enabled),
    serviceSource: ['k8s', 'nacos', 'ip', 'route'].indexOf(cfg.serviceSource) !== -1 ? cfg.serviceSource : 'k8s',
    serviceName: cfg.serviceName || '', servicePort: cfg.servicePort != null ? String(cfg.servicePort) : '',
    namespace: cfg.namespace || '', host: cfg.host || '', policy: cfg.policy || '', timeout: cfg.timeout || '5s',
  };
};
const buildOpa = (values: any): BuildResult => {
  const serviceSource = values.serviceSource || 'k8s';
  const policy = (values.policy || '').trim();
  const timeout = (values.timeout || '').trim();
  if (!policy) return { error: '请输入 OPA 策略名称（policy）' };
  if (!timeout) return { error: '请输入访问超时时间（timeout，如 5s）' };
  const serviceName = (values.serviceName || '').trim();
  const servicePort = (values.servicePort || '').trim();
  const namespace = (values.namespace || '').trim();
  const host = (values.host || '').trim();
  if (serviceSource !== 'route') {
    if (!serviceName) return { error: `serviceSource 为 ${serviceSource} 时必填 serviceName` };
    if (!servicePort) return { error: `serviceSource 为 ${serviceSource} 时必填 servicePort` };
  }
  if ((serviceSource === 'k8s' || serviceSource === 'nacos') && !namespace) return { error: `serviceSource 为 ${serviceSource} 时必填 namespace` };
  if (serviceSource === 'ip' && !host) return { error: 'serviceSource 为 ip 时必填 host' };
  const configurations: Record<string, any> = { serviceSource, policy, timeout };
  if (serviceSource !== 'route') { configurations.serviceName = serviceName; configurations.servicePort = servicePort; }
  if (serviceSource === 'k8s' || serviceSource === 'nacos') configurations.namespace = namespace;
  if (serviceSource === 'ip') configurations.host = host;
  return { configurations };
};
const OpaPanel: React.FC<PanelProps> = ({ domainOptions, routeOptions }) => {
  const api = usePluginInstance('opa', { initialValues: OPA_INITIAL, parse: parseOpa, build: buildOpa });
  return (
    <SectionCard title="OPA 策略（opa）" loading={api.loading}>
      <Alert type="info" showIcon style={{ marginBottom: 16 }} message="基于 opa 插件（优先级 225）实现 OPA 策略控制。需配置 policy、timeout、serviceSource（k8s/nacos/ip/route）及对应服务字段；policy 为 OPA 中已创建的策略名。" />
      <ScopeTargetBar api={api} domainOptions={domainOptions} routeOptions={routeOptions} />
      <NeedTargetAlert api={api} />
      <Form form={api.form} layout="vertical" initialValues={OPA_INITIAL}>
        <EnabledItem label="启用 OPA 策略" />
        <Form.Item label="服务来源类型（serviceSource）" name="serviceSource" rules={[{ required: true, message: '请选择 serviceSource' }]}>
          <Select style={{ width: 220 }} options={[{ value: 'k8s', label: 'k8s' }, { value: 'nacos', label: 'nacos' }, { value: 'ip', label: 'ip' }, { value: 'route', label: 'route' }]} />
        </Form.Item>
        <Form.Item noStyle shouldUpdate={(p, c) => p.serviceSource !== c.serviceSource}>
          {({ getFieldValue }) => {
            const ss = getFieldValue('serviceSource');
            return (
              <Space wrap>
                {ss !== 'route' && (
                  <>
                    <Form.Item label="服务名称（serviceName）" name="serviceName" rules={[{ required: true, message: '请输入 serviceName' }]}>
                      <Input placeholder="opa" style={{ width: 220 }} />
                    </Form.Item>
                    <Form.Item label="服务端口（servicePort）" name="servicePort" rules={[{ required: true, message: '请输入 servicePort' }]}>
                      <Input placeholder="8181" style={{ width: 140 }} />
                    </Form.Item>
                  </>
                )}
                {(ss === 'k8s' || ss === 'nacos') && (
                  <Form.Item label="命名空间（namespace）" name="namespace" rules={[{ required: true, message: '请输入 namespace' }]}>
                    <Input placeholder="higress-backend" style={{ width: 220 }} />
                  </Form.Item>
                )}
                {ss === 'ip' && (
                  <Form.Item label="服务主机（host）" name="host" rules={[{ required: true, message: '请输入 host' }]}>
                    <Input placeholder="127.0.0.1:8181" style={{ width: 220 }} />
                  </Form.Item>
                )}
              </Space>
            );
          }}
        </Form.Item>
        <Form.Item label="策略名称（policy）" name="policy" rules={[{ required: true, message: '请输入 policy' }]} tooltip="OPA 中已创建的策略名，如 example1">
          <Input placeholder="example1" style={{ width: 280 }} />
        </Form.Item>
        <Form.Item label="访问超时（timeout）" name="timeout" rules={[{ required: true, message: '请输入 timeout' }]} tooltip="duration 字符串，如 5s">
          <Input placeholder="5s" style={{ width: 160 }} />
        </Form.Item>
      </Form>
      <Alert type="warning" showIcon message="schema 说明：policy/timeout/serviceSource 必填；serviceSource 为 k8s/nacos/ip 时必填 serviceName/servicePort，为 k8s/nacos 时必填 namespace，为 ip 时必填 host；servicePort 按 README 为字符串。" />
      <SaveBar api={api} />
    </SectionCard>
  );
};

// ================= 页面入口 =================
const PANELS: Record<AuthPluginName, React.FC<PanelProps>> = {
  'jwt-auth': JwtAuthPanel,
  oidc: OidcPanel,
  'basic-auth': BasicAuthPanel,
  'key-auth': KeyAuthPanel,
  'hmac-auth': HmacAuthPanel,
  'ext-auth': ExtAuthPanel,
  opa: OpaPanel,
};

const Auth: React.FC = () => {
  const { t } = useTranslation();
  const [domainOptions, setDomainOptions] = useState<Option[]>([]);
  const [routeOptions, setRouteOptions] = useState<Option[]>([]);
  const [consumerOptions, setConsumerOptions] = useState<Option[]>([]);

  // 作用域目标与消费者选项（复用 getGatewayDomains/getGatewayRoutes/getConsumers），加载失败不阻塞页面。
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
    getConsumers()
      .then((cs) => setConsumerOptions((cs || []).map((c) => ({ value: c.name, label: c.name }))))
      .catch(() => { /* 消费者列表加载失败不阻塞页面 */ });
  }, []);

  return (
    <PageContainer title={t('menu.auth')}>
      <Tabs
        defaultActiveKey="jwt-auth"
        items={AUTH_PLUGINS.map((p) => {
          const PanelComp = PANELS[p.name];
          return {
            key: p.name,
            label: p.label,
            children: <PanelComp domainOptions={domainOptions} routeOptions={routeOptions} consumerOptions={consumerOptions} />,
          };
        })}
      />
    </PageContainer>
  );
};

export default Auth;
