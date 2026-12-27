import React, { useCallback, useEffect, useRef, useState } from 'react';
import { Alert, Button, Card, Form, Input, InputNumber, message, Select, Space, Switch, Typography } from 'antd';
import { SecurityScope, getBotDetectInstance, putBotDetectInstance } from '@/services/security';
import { getGatewayDomains } from '@/services/domain';
import { getGatewayRoutes } from '@/services/route';

// Bot 防护页：基于 bot-detect 插件（授权阶段，优先级 310）。
// README 真实字段（examples/bot-detect/README.md，已与 config/bot_detect_config.go 核对）：
//   allow：array of string，匹配 User-Agent 的正则，命中则放行（可豁免默认爬虫规则）；
//   deny：array of string，匹配 User-Agent 的正则，命中则屏蔽（追加爬虫判断）；
//   blocked_code：number，屏蔽时返回的 HTTP 状态码，默认 403；
//   blocked_message：string，屏蔽时返回的 HTTP 应答 Body。
// allow/deny 均不配置时执行插件内置的默认爬虫判断正则集合。
// 作用域支持全局/域名/路由，按作用域读写对应 plugin-instances 端点（services/security.ts）。

const { Text } = Typography;

// 每行一条正则，去除空行与首尾空白。
const parseLines = (text?: string): string[] =>
  (text || '')
    .split(/\r?\n/)
    .map((s) => s.trim())
    .filter((s) => s.length > 0);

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

const Bot: React.FC = () => {
  const [form] = Form.useForm();
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [scope, setScope] = useState<SecurityScope>('global');
  const [target, setTarget] = useState<string | null>(null);
  const [domainOptions, setDomainOptions] = useState<{ value: string; label: string }[]>([]);
  const [routeOptions, setRouteOptions] = useState<{ value: string; label: string }[]>([]);
  const loadSeq = useRef(0);

  const needTarget = scope !== 'global' && !target;

  const resetForm = useCallback(() => {
    form.setFieldsValue({ enabled: false, allow: '', deny: '', blocked_code: 403, blocked_message: '' });
  }, [form]);

  const load = useCallback(async () => {
    const seq = ++loadSeq.current;
    if (scope !== 'global' && !target) {
      // 尚未选择目标：不拉取配置并重置表单，避免展示/保存错误作用域的配置
      resetForm();
      setLoading(false);
      return;
    }
    setLoading(true);
    try {
      const inst = await getBotDetectInstance(scope, scope === 'global' ? null : target);
      if (seq !== loadSeq.current) return; // 作用域已切换，丢弃过期响应
      const cfg = (inst && inst.configurations) || {};
      form.setFieldsValue({
        enabled: !!(inst && inst.enabled),
        allow: Array.isArray(cfg.allow) ? cfg.allow.join('\n') : '',
        deny: Array.isArray(cfg.deny) ? cfg.deny.join('\n') : '',
        blocked_code: typeof cfg.blocked_code === 'number' ? cfg.blocked_code : 403,
        blocked_message: typeof cfg.blocked_message === 'string' ? cfg.blocked_message : '',
      });
    } catch (e) {
      // 错误已由 request 拦截器统一弹窗提示
    }
    if (seq === loadSeq.current) setLoading(false);
  }, [form, scope, target, resetForm]);

  useEffect(() => {
    load();
  }, [load]);

  // 域名/路由目标选项（复用 getGatewayDomains / getGatewayRoutes）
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

  const save = async () => {
    if (needTarget) {
      message.warning('请先选择作用域目标（域名/路由）');
      return;
    }
    const values = await form.validateFields();
    const allow = parseLines(values.allow);
    const deny = parseLines(values.deny);
    const badAllow = findInvalidRegex(allow);
    if (badAllow) {
      message.error(`放行名单（allow）中存在非法正则：${badAllow}`);
      return;
    }
    const badDeny = findInvalidRegex(deny);
    if (badDeny) {
      message.error(`屏蔽名单（deny）中存在非法正则：${badDeny}`);
      return;
    }
    const blockedCode = Number(values.blocked_code);
    if (!Number.isFinite(blockedCode) || blockedCode < 100 || blockedCode > 599) {
      message.error('屏蔽状态码（blocked_code）必须为 100-599 的 HTTP 状态码');
      return;
    }
    // 仅下发非空字段：allow/deny 留空即执行插件默认爬虫判断逻辑
    const configurations: Record<string, any> = { blocked_code: blockedCode };
    if (allow.length) configurations.allow = allow;
    if (deny.length) configurations.deny = deny;
    const blockedMessage = (values.blocked_message || '').trim();
    if (blockedMessage) configurations.blocked_message = blockedMessage;
    setSaving(true);
    try {
      await putBotDetectInstance(scope, scope === 'global' ? null : target, {
        enabled: !!values.enabled,
        configurations,
      });
      message.success('Bot 防护配置已保存');
      await load();
    } catch (e) {
      // 错误已由 request 拦截器统一弹窗提示
    }
    setSaving(false);
  };

  return (
    <div style={{ padding: 16 }}>
      <Card title="Bot 防护（bot-detect）" loading={loading}>
        <Alert
          type="info"
          showIcon
          style={{ marginBottom: 16 }}
          message="基于 bot-detect 插件识别并拦截互联网爬虫。allow/deny 均为匹配 User-Agent 请求头的正则表达式（每行一条）：allow 命中放行（可豁免默认爬虫规则），deny 命中屏蔽（追加爬虫判断）；两者均留空时执行插件内置的默认爬虫判断逻辑。支持全局/域名/路由作用域。"
        />
        <Space wrap style={{ marginBottom: 16 }}>
          <span>作用域</span>
          <Select
            value={scope}
            style={{ width: 160 }}
            onChange={(v) => {
              setScope(v as SecurityScope);
              setTarget(null);
            }}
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
                onChange={(v) => setTarget(v)}
                options={scope === 'domain' ? domainOptions : routeOptions}
              />
            </>
          )}
        </Space>
        {needTarget && (
          <Alert
            type="info"
            showIcon
            style={{ marginBottom: 16 }}
            message="请先选择目标域名/路由，选择后自动加载对应作用域的配置；未选择目标时禁止保存。"
          />
        )}
        <Form
          form={form}
          layout="vertical"
          initialValues={{ enabled: false, allow: '', deny: '', blocked_code: 403, blocked_message: '' }}
        >
          <Form.Item label="启用 Bot 防护" name="enabled" valuePropName="checked">
            <Switch />
          </Form.Item>
          <Form.Item
            label="放行名单（allow）"
            name="allow"
            tooltip="匹配 User-Agent 的正则表达式，每行一条；命中时允许访问。例如放行 Golang 网络库请求：.*Go-http-client.*"
          >
            <Input.TextArea rows={4} placeholder={'每行一条正则，例如：\n.*Go-http-client.*'} style={{ maxWidth: 640 }} />
          </Form.Item>
          <Form.Item
            label="屏蔽名单（deny）"
            name="deny"
            tooltip="匹配 User-Agent 的正则表达式，每行一条；命中时屏蔽请求。例如追加爬虫判断：spd-tools.*"
          >
            <Input.TextArea rows={4} placeholder={'每行一条正则，例如：\nspd-tools.*'} style={{ maxWidth: 640 }} />
          </Form.Item>
          <Space wrap align="start">
            <Form.Item
              label="屏蔽状态码（blocked_code）"
              name="blocked_code"
              tooltip="请求被屏蔽时返回的 HTTP 状态码，默认 403"
              rules={[{ required: true, message: '请输入屏蔽状态码' }]}
            >
              <InputNumber min={100} max={599} precision={0} style={{ width: 160 }} />
            </Form.Item>
            <Form.Item
              label="屏蔽应答 Body（blocked_message）"
              name="blocked_message"
              tooltip="请求被屏蔽时返回的 HTTP 应答 Body，选填"
            >
              <Input.TextArea rows={2} placeholder="选填，如：请求被识别为爬虫，已拒绝访问" style={{ width: 360 }} />
            </Form.Item>
          </Space>
          <Form.Item>
            <Space>
              <Button type="primary" loading={saving} disabled={needTarget} onClick={save}>
                保存
              </Button>
              <Button onClick={load}>重新加载</Button>
            </Space>
          </Form.Item>
        </Form>
        <Alert
          type="warning"
          showIcon
          message="schema 说明：bot-detect 仅含 allow / deny / blocked_code / blocked_message 四个字段，无独立的 Bot 规则开关；默认爬虫判断由插件内置正则集合完成。正则引擎为 RE2（不支持前后向断言等 PCRE 特性）。插件运行于授权阶段（优先级 310）。域名/路由作用域分别读写 /v1/domains/{域名}/plugin-instances 与 /v1/routes/{路由}/plugin-instances。"
        />
        <div style={{ marginTop: 12 }}>
          <Text type="secondary">
            提示：allow 与 deny 可同时配置；allow 用于放行原本命中默认爬虫规则的请求（如 Go-http-client），deny 用于增加额外的爬虫判断。
          </Text>
        </div>
      </Card>
    </div>
  );
};

export default Bot;
