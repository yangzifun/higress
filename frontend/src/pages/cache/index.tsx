import React, { useCallback, useEffect, useRef, useState } from 'react';
import { Alert, Button, Divider, Form, Input, InputNumber, message, Select, Space, Switch, Tabs, Typography } from 'antd';
import { PageContainer } from '@ant-design/pro-components';
import { useTranslation } from 'react-i18next';
import SectionCard from '@/components/SectionCard';
import { GAP } from '@/components/tokens';
import { AlbInstanceScope, getScopedInstance, putScopedInstance } from '@/services/alb';
import { getGatewayDomains } from '@/services/domain';
import { getGatewayRoutes } from '@/services/route';

// 缓存页：两个独立插件配置，互不覆盖。
// 1) response-cache（wasm-go 通用响应缓存）：
//    真实字段以插件源码 config/config.go、cache/provider.go 与 spec.yaml 核对：
//    cache{ type(仅 redis), serviceName(必填), servicePort(默认 6379，static 服务为 80), serviceHost(选填),
//    username, password, timeout(默认 10000 毫秒), cacheTTL(默认 0 永不过期), cacheKeyPrefix(默认 "higress-resp-cache:") }
//    + cacheKeyFromHeader / cacheKeyFromBody（非空时只支持配置一项）+ cacheValueFromBodyType（默认 application/json）
//    + cacheValueFromBody + cacheResponseCode（数字数组，默认 [200]）。
//    注意：README 将 cacheKeyPrefix 写在顶层且默认 "higress-response-cache:"，但插件源码与 spec.yaml
//    均位于 cache 对象内、默认 "higress-resp-cache:"，此处以源码为准；serviceHost 源码标注选填，亦从源码。
//    路由作用域按 spec.routeConfigSchema 仅配置键值提取字段，Redis 连接（cache）复用全局配置。
// 2) cache-control（wasm-go 浏览器缓存控制）：
//    README 真实字段：suffix（选填，多后缀用 | 分割，留空匹配所有后缀）+ expires（必填，数字秒或 epoch/max）。
// 两个插件均支持全局/域名/路由三种作用域，按作用域读写对应 plugin-instances 端点（复用 services/alb.ts）。

const { Text } = Typography;

interface ScopePickerProps {
  scope: AlbInstanceScope;
  target: string | null;
  domainOptions: { value: string; label: string }[];
  routeOptions: { value: string; label: string }[];
  onScopeChange: (scope: AlbInstanceScope) => void;
  onTargetChange: (target: string | null) => void;
}

// 作用域选择器：全局 / 域名 / 路由 + 目标（两个 Tab 复用）
const ScopePicker: React.FC<ScopePickerProps> = ({
  scope,
  target,
  domainOptions,
  routeOptions,
  onScopeChange,
  onTargetChange,
}) => (
  <Space wrap style={{ marginBottom: 16 }}>
    <span>作用域</span>
    <Select
      value={scope}
      style={{ width: 160 }}
      onChange={(v) => onScopeChange(v as AlbInstanceScope)}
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

const Cache: React.FC = () => {
  const { t } = useTranslation();
  // ---- response-cache（通用响应缓存，全局/域名/路由多作用域） ----
  const [rcForm] = Form.useForm();
  const [rcLoading, setRcLoading] = useState(false);
  const [rcSaving, setRcSaving] = useState(false);
  const [rcScope, setRcScope] = useState<AlbInstanceScope>('global');
  const [rcTarget, setRcTarget] = useState<string | null>(null);
  const rcLoadSeq = useRef(0);

  // ---- cache-control（浏览器缓存控制，全局/域名/路由多作用域） ----
  const [ccForm] = Form.useForm();
  const [ccLoading, setCcLoading] = useState(false);
  const [ccSaving, setCcSaving] = useState(false);
  const [ccScope, setCcScope] = useState<AlbInstanceScope>('global');
  const [ccTarget, setCcTarget] = useState<string | null>(null);
  const ccLoadSeq = useRef(0);

  // ---- 域名/路由目标选项（两个 Tab 共享，复用 getGatewayDomains / getGatewayRoutes） ----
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

  const rcNeedTarget = rcScope !== 'global' && !rcTarget;
  const ccNeedTarget = ccScope !== 'global' && !ccTarget;

  // ---- response-cache 加载回填 ----
  const loadResponseCache = useCallback(async () => {
    const seq = ++rcLoadSeq.current;
    if (rcScope !== 'global' && !rcTarget) {
      // 尚未选择目标：不拉取配置并重置表单，避免展示/保存错误作用域的配置
      rcForm.resetFields();
      setRcLoading(false);
      return;
    }
    setRcLoading(true);
    try {
      const inst = await getScopedInstance('response-cache', rcScope, rcScope === 'global' ? null : rcTarget);
      if (seq !== rcLoadSeq.current) return; // 作用域已切换，丢弃过期响应
      const cfg: Record<string, any> = (inst && inst.configurations) || {};
      const cache = cfg.cache || {};
      rcForm.setFieldsValue({
        enabled: !!(inst && inst.enabled),
        cache: {
          type: typeof cache.type === 'string' && cache.type ? cache.type : 'redis',
          serviceName: typeof cache.serviceName === 'string' ? cache.serviceName : '',
          serviceHost: typeof cache.serviceHost === 'string' ? cache.serviceHost : '',
          servicePort: typeof cache.servicePort === 'number' ? cache.servicePort : null,
          username: typeof cache.username === 'string' ? cache.username : '',
          password: typeof cache.password === 'string' ? cache.password : '',
          timeout: typeof cache.timeout === 'number' ? cache.timeout : null,
          cacheTTL: typeof cache.cacheTTL === 'number' ? cache.cacheTTL : null,
          cacheKeyPrefix: typeof cache.cacheKeyPrefix === 'string' ? cache.cacheKeyPrefix : '',
        },
        cacheKeyFromHeader: typeof cfg.cacheKeyFromHeader === 'string' ? cfg.cacheKeyFromHeader : '',
        cacheKeyFromBody: typeof cfg.cacheKeyFromBody === 'string' ? cfg.cacheKeyFromBody : '',
        cacheValueFromBodyType: typeof cfg.cacheValueFromBodyType === 'string' ? cfg.cacheValueFromBodyType : '',
        cacheValueFromBody: typeof cfg.cacheValueFromBody === 'string' ? cfg.cacheValueFromBody : '',
        cacheResponseCode: Array.isArray(cfg.cacheResponseCode) ? cfg.cacheResponseCode.map((c: any) => String(c)) : [],
      });
    } catch (e) {
      // 错误已由 request 拦截器统一弹窗提示
    }
    if (seq === rcLoadSeq.current) setRcLoading(false);
  }, [rcForm, rcScope, rcTarget]);

  useEffect(() => {
    loadResponseCache();
  }, [loadResponseCache]);

  // ---- response-cache 保存下发 ----
  const saveResponseCache = async () => {
    if (rcNeedTarget) {
      message.warning('请先选择作用域目标（域名/路由）');
      return;
    }
    const values = await rcForm.validateFields();
    const keyFromHeader = (values.cacheKeyFromHeader || '').trim();
    const keyFromBody = (values.cacheKeyFromBody || '').trim();
    if (keyFromHeader && keyFromBody) {
      message.error('cacheKeyFromHeader 与 cacheKeyFromBody 不能同时配置（非空时只支持配置一项）');
      return;
    }
    const configurations: Record<string, any> = {};
    if (rcScope !== 'route') {
      const c = values.cache || {};
      const serviceName = (c.serviceName || '').trim();
      if (!serviceName) {
        message.error('请输入缓存服务名称（cache.serviceName）');
        return;
      }
      const cache: Record<string, any> = { type: c.type || 'redis', serviceName };
      if ((c.serviceHost || '').trim()) cache.serviceHost = c.serviceHost.trim();
      if (c.servicePort != null) cache.servicePort = Number(c.servicePort);
      if ((c.username || '').trim()) cache.username = c.username.trim();
      if (c.password) cache.password = c.password;
      if (c.timeout != null) cache.timeout = Number(c.timeout);
      if (c.cacheTTL != null) cache.cacheTTL = Number(c.cacheTTL);
      if ((c.cacheKeyPrefix || '').trim()) cache.cacheKeyPrefix = c.cacheKeyPrefix.trim();
      configurations.cache = cache;
    }
    if (keyFromHeader) configurations.cacheKeyFromHeader = keyFromHeader;
    if (keyFromBody) configurations.cacheKeyFromBody = keyFromBody;
    const valueType = (values.cacheValueFromBodyType || '').trim();
    if (valueType) configurations.cacheValueFromBodyType = valueType;
    const valueFromBody = (values.cacheValueFromBody || '').trim();
    if (valueFromBody) configurations.cacheValueFromBody = valueFromBody;
    const codes: number[] = (values.cacheResponseCode || []).map((v: any) => Number(v));
    if (codes.length) {
      for (const code of codes) {
        if (!Number.isInteger(code) || code < 100 || code > 999) {
          message.error(`响应状态码 ${code} 无效：必须为 100-999 的整数`);
          return;
        }
      }
      configurations.cacheResponseCode = codes;
    }
    setRcSaving(true);
    try {
      await putScopedInstance('response-cache', rcScope, rcScope === 'global' ? null : rcTarget, {
        enabled: !!values.enabled,
        configurations,
      });
      message.success('响应缓存配置已保存');
      await loadResponseCache();
    } catch (e) {
      // 错误已由 request 拦截器统一弹窗提示
    }
    setRcSaving(false);
  };

  // ---- cache-control 加载回填 ----
  const loadCacheControl = useCallback(async () => {
    const seq = ++ccLoadSeq.current;
    if (ccScope !== 'global' && !ccTarget) {
      ccForm.resetFields();
      setCcLoading(false);
      return;
    }
    setCcLoading(true);
    try {
      const inst = await getScopedInstance('cache-control', ccScope, ccScope === 'global' ? null : ccTarget);
      if (seq !== ccLoadSeq.current) return;
      const cfg: Record<string, any> = (inst && inst.configurations) || {};
      ccForm.setFieldsValue({
        enabled: !!(inst && inst.enabled),
        suffix: typeof cfg.suffix === 'string' ? cfg.suffix : '',
        expires: cfg.expires != null ? String(cfg.expires) : '',
      });
    } catch (e) {
      // 错误已由 request 拦截器统一弹窗提示
    }
    if (seq === ccLoadSeq.current) setCcLoading(false);
  }, [ccForm, ccScope, ccTarget]);

  useEffect(() => {
    loadCacheControl();
  }, [loadCacheControl]);

  // ---- cache-control 保存下发 ----
  const saveCacheControl = async () => {
    if (ccNeedTarget) {
      message.warning('请先选择作用域目标（域名/路由）');
      return;
    }
    const values = await ccForm.validateFields();
    const configurations: Record<string, any> = { expires: (values.expires || '').trim() };
    const suffix = (values.suffix || '').trim();
    if (suffix) configurations.suffix = suffix;
    setCcSaving(true);
    try {
      await putScopedInstance('cache-control', ccScope, ccScope === 'global' ? null : ccTarget, {
        enabled: !!values.enabled,
        configurations,
      });
      message.success('浏览器缓存控制配置已保存');
      await loadCacheControl();
    } catch (e) {
      // 错误已由 request 拦截器统一弹窗提示
    }
    setCcSaving(false);
  };

  // ---- Tab 1：response-cache（通用响应缓存） ----
  const responseCacheTab = (
    <SectionCard title="通用响应缓存（response-cache）" loading={rcLoading}>
      <Alert
        type="info"
        showIcon
        style={{ marginBottom: 16 }}
        message="基于 response-cache 插件，从请求头/请求体提取缓存 key，缓存响应 body 并直接命中返回，支持全局/域名/路由作用域。携带请求头 x-higress-skip-response-cache: on 的请求跳过缓存；命中情况见响应头 x-cache-status（hit/miss/skip）。"
      />
      <ScopePicker
        scope={rcScope}
        target={rcTarget}
        domainOptions={domainOptions}
        routeOptions={routeOptions}
        onScopeChange={(s) => {
          setRcScope(s);
          setRcTarget(null);
        }}
        onTargetChange={setRcTarget}
      />
      {rcNeedTarget && (
        <Alert
          type="info"
          showIcon
          style={{ marginBottom: 16 }}
          message="请先选择目标域名/路由，选择后自动加载对应作用域的配置；未选择目标时禁止保存。"
        />
      )}
      {rcScope === 'route' && (
        <Alert
          type="info"
          showIcon
          style={{ marginBottom: 16 }}
          message="路由作用域仅配置缓存键值提取规则（spec.routeConfigSchema），Redis 缓存服务连接（cache）复用全局配置，请先在全局作用域配置并启用缓存服务。"
        />
      )}
      <Form
        form={rcForm}
        layout="vertical"
        initialValues={{
          enabled: false,
          cache: {
            type: 'redis',
            serviceName: '',
            serviceHost: '',
            servicePort: null,
            username: '',
            password: '',
            timeout: null,
            cacheTTL: null,
            cacheKeyPrefix: '',
          },
          cacheKeyFromHeader: '',
          cacheKeyFromBody: '',
          cacheValueFromBodyType: '',
          cacheValueFromBody: '',
          cacheResponseCode: [],
        }}
      >
        <Form.Item label="启用响应缓存" name="enabled" valuePropName="checked">
          <Switch />
        </Form.Item>

        {rcScope !== 'route' && (
          <>
            <Divider style={{ margin: '8px 0 12px' }} />
            <div style={{ marginBottom: 12 }}>
              <Text strong>缓存服务（cache，必填）</Text>
            </div>
            <Space wrap>
              <Form.Item
                label="缓存服务类型（type）"
                name={['cache', 'type']}
                rules={[{ required: true, message: '请选择缓存服务类型' }]}
                tooltip="插件当前仅支持 redis"
              >
                <Select style={{ width: 160 }} options={[{ value: 'redis', label: 'redis' }]} />
              </Form.Item>
              <Form.Item
                label="缓存服务名称（serviceName）"
                name={['cache', 'serviceName']}
                rules={[{ required: true, message: '请输入缓存服务名称' }]}
                tooltip="需包含服务类型后缀，如 my-redis.dns、redis.static；static 类型服务端口固定为 80"
              >
                <Input placeholder="my-redis.dns" style={{ width: 280 }} />
              </Form.Item>
              <Form.Item label="缓存服务域名（serviceHost）" name={['cache', 'serviceHost']} tooltip="选填，缓存服务地址">
                <Input placeholder="选填" style={{ width: 240 }} />
              </Form.Item>
              <Form.Item label="服务端口（servicePort）" name={['cache', 'servicePort']} tooltip="默认 6379；serviceName 为 .static 后缀时默认 80">
                <InputNumber min={1} max={65535} precision={0} placeholder="默认 6379" style={{ width: 160 }} />
              </Form.Item>
            </Space>
            <Space wrap>
              <Form.Item label="用户名（username）" name={['cache', 'username']}>
                <Input placeholder="选填" style={{ width: 160 }} />
              </Form.Item>
              <Form.Item label="密码（password）" name={['cache', 'password']}>
                <Input.Password placeholder="选填" style={{ width: 180 }} />
              </Form.Item>
              <Form.Item label="超时时间（timeout）" name={['cache', 'timeout']} tooltip="访问缓存服务的超时时间，单位毫秒，默认 10000">
                <InputNumber min={1} precision={0} placeholder="默认 10000" addonAfter="毫秒" style={{ width: 200 }} />
              </Form.Item>
              <Form.Item label="缓存过期时间（cacheTTL）" name={['cache', 'cacheTTL']} tooltip="单位秒，默认 0 表示永不过期">
                <InputNumber min={0} precision={0} placeholder="默认 0" addonAfter="秒" style={{ width: 180 }} />
              </Form.Item>
              <Form.Item label="缓存 Key 前缀（cache.cacheKeyPrefix）" name={['cache', 'cacheKeyPrefix']} tooltip="位于 cache 对象内（以插件源码为准），默认 higress-resp-cache:">
                <Input placeholder="默认 higress-resp-cache:" style={{ width: 260 }} />
              </Form.Item>
            </Space>
          </>
        )}

        <Divider style={{ margin: '8px 0 12px' }} />
        <div style={{ marginBottom: 12 }}>
          <Text strong>缓存键值提取</Text>
        </div>
        <Space wrap>
          <Form.Item
            label="请求头取 key（cacheKeyFromHeader）"
            name="cacheKeyFromHeader"
            tooltip="从请求头固定字段提取缓存 key；与 cacheKeyFromBody 非空时只能配置一项"
          >
            <Input placeholder="如 x-http-cache-key" style={{ width: 260 }} />
          </Form.Item>
          <Form.Item
            label="请求体取 key（cacheKeyFromBody）"
            name="cacheKeyFromBody"
            tooltip="留空表示提取整个请求 body 作为 key；否则按 GJSON PATH 语法从 JSON 请求体提取；仅在 cacheKeyFromHeader 为空时生效"
          >
            <Input placeholder="GJSON PATH，如 messages.@reverse.0.content" style={{ width: 340 }} />
          </Form.Item>
        </Space>
        <Space wrap>
          <Form.Item
            label="缓存 body 类型（cacheValueFromBodyType）"
            name="cacheValueFromBodyType"
            tooltip="命中缓存时响应的 Content-Type，默认 application/json"
          >
            <Input placeholder="默认 application/json" style={{ width: 240 }} />
          </Form.Item>
          <Form.Item
            label="响应体取 value（cacheValueFromBody）"
            name="cacheValueFromBody"
            tooltip="留空表示缓存整个响应 body；类型为 application/json 时支持 GJSON PATH 语法提取"
          >
            <Input placeholder="GJSON PATH，留空缓存整个 body" style={{ width: 340 }} />
          </Form.Item>
          <Form.Item
            label="可缓存响应码（cacheResponseCode）"
            name="cacheResponseCode"
            tooltip="数字列表，100-999；留空默认仅缓存 200"
          >
            <Select
              mode="tags"
              style={{ width: 280 }}
              placeholder="输入状态码后回车，如 200"
              tokenSeparators={[',']}
              open={false}
              suffixIcon={null}
            />
          </Form.Item>
        </Space>

      </Form>
      <Alert
        type="warning"
        showIcon
        message="schema 说明：cacheKeyFromHeader 与 cacheKeyFromBody 非空时只能配置一项，同时配置插件解析会报错；cacheKeyPrefix 位于 cache 对象内（默认 higress-resp-cache:，README 的顶层写法已过时）；路由作用域不下发 cache 段，复用全局缓存服务配置。域名/路由作用域分别读写 /v1/domains/{域名}/plugin-instances 与 /v1/routes/{路由}/plugin-instances。"
      />
      <Space style={{ display: 'flex', width: '100%', justifyContent: 'flex-end', marginTop: GAP }}>
        <Button onClick={loadResponseCache}>重新加载</Button>
        <Button type="primary" loading={rcSaving} disabled={rcNeedTarget} onClick={saveResponseCache}>
          保存
        </Button>
      </Space>
    </SectionCard>
  );

  // ---- Tab 2：cache-control（浏览器缓存控制） ----
  const cacheControlTab = (
    <SectionCard title="浏览器缓存控制（cache-control）" loading={ccLoading}>
      <Alert
        type="info"
        showIcon
        style={{ marginBottom: 16 }}
        message="基于 cache-control 插件，按 URL 文件后缀为响应添加 Expires 与 Cache-Control 头部，方便浏览器缓存 jpg、png 等静态文件，支持全局/域名/路由作用域。与响应缓存独立配置，互不覆盖。"
      />
      <ScopePicker
        scope={ccScope}
        target={ccTarget}
        domainOptions={domainOptions}
        routeOptions={routeOptions}
        onScopeChange={(s) => {
          setCcScope(s);
          setCcTarget(null);
        }}
        onTargetChange={setCcTarget}
      />
      {ccNeedTarget && (
        <Alert
          type="info"
          showIcon
          style={{ marginBottom: 16 }}
          message="请先选择目标域名/路由，选择后自动加载对应作用域的配置；未选择目标时禁止保存。"
        />
      )}
      <Form
        form={ccForm}
        layout="vertical"
        initialValues={{ enabled: false, suffix: '', expires: '' }}
      >
        <Form.Item label="启用浏览器缓存控制" name="enabled" valuePropName="checked">
          <Switch />
        </Form.Item>
        <Form.Item
          label="文件后缀（suffix）"
          name="suffix"
          tooltip="匹配的文件后缀名，多个后缀用 | 分割，如 png|jpg；留空表示匹配所有后缀"
        >
          <Input placeholder="如 jpg|png|jpeg，留空匹配所有后缀" style={{ width: 320 }} />
        </Form.Item>
        <Form.Item
          label="缓存时间（expires）"
          name="expires"
          rules={[
            { required: true, whitespace: true, message: '请输入缓存时间（expires）' },
            { pattern: /^(\d+|epoch|max)$/, message: 'expires 必须为数字秒数（如 3600）或 epoch / max' },
          ]}
          tooltip="数字单位为秒，如缓存 1 小时填 3600；也可填 epoch 或 max，与 nginx 中语义相同（max 缓存至 2037-12-31 23:55:55 GMT）"
        >
          <Input placeholder="如 3600、epoch 或 max" style={{ width: 240 }} />
        </Form.Item>
      </Form>
      <Alert
        type="warning"
        showIcon
        message="schema 说明：expires 必填，仅接受数字秒数或 epoch / max；suffix 选填，多后缀用 | 分割，留空匹配所有后缀。示例：suffix=jpg|png|jpeg、expires=3600 表示缓存图片文件 1 小时。"
      />
      <Space style={{ display: 'flex', width: '100%', justifyContent: 'flex-end', marginTop: GAP }}>
        <Button onClick={loadCacheControl}>重新加载</Button>
        <Button type="primary" loading={ccSaving} disabled={ccNeedTarget} onClick={saveCacheControl}>
          保存
        </Button>
      </Space>
    </SectionCard>
  );

  return (
    <PageContainer title={t('menu.cache')}>
      <Tabs
        defaultActiveKey="response-cache"
        items={[
          { key: 'response-cache', label: '响应缓存（response-cache）', children: responseCacheTab },
          { key: 'cache-control', label: '浏览器缓存控制（cache-control）', children: cacheControlTab },
        ]}
      />
    </PageContainer>
  );
};

export default Cache;
