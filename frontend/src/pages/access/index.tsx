import React, { useCallback, useEffect, useState } from 'react';
import { Alert, Button, Divider, Form, Input, InputNumber, message, Select, Space, Switch, Typography } from 'antd';
import { PageContainer } from '@ant-design/pro-components';
import { useTranslation } from 'react-i18next';
import SectionCard from '@/components/SectionCard';
import { GAP } from '@/components/tokens';
import { getGlobalInstance, putGlobalInstance } from '@/services/alb';

// IP 访问控制页：基于 ip-restriction 插件（README 字段：ip_source_type / ip_header_name / allow / deny / status / message）。
// 作用域暂为全局，复用 /v1/global/plugin-instances/ip-restriction。
// Geo/IP 地理段：基于 geo-ip 插件（README 字段：ip_protocol / ip_source_type / ip_header_name），仅 enrich 地理信息，不做拦截。

const { Text } = Typography;

// 每行一条 IP/CIDR，去除空行与首尾空白。
const parseLines = (text?: string): string[] =>
  (text || '')
    .split(/\r?\n/)
    .map((s) => s.trim())
    .filter((s) => s.length > 0);

const isValidIPv4 = (ip: string): boolean => {
  const parts = ip.split('.');
  if (parts.length !== 4) return false;
  return parts.every((p) => /^\d{1,3}$/.test(p) && String(Number(p)) === p && Number(p) >= 0 && Number(p) <= 255);
};

// 常见 IPv6 文本形式（含 :: 压缩、IPv4 映射、fe80 zone）。
const IPV6_RE = /^(([0-9a-fA-F]{1,4}:){7}[0-9a-fA-F]{1,4}|([0-9a-fA-F]{1,4}:){1,7}:|([0-9a-fA-F]{1,4}:){1,6}:[0-9a-fA-F]{1,4}|([0-9a-fA-F]{1,4}:){1,5}(:[0-9a-fA-F]{1,4}){1,2}|([0-9a-fA-F]{1,4}:){1,4}(:[0-9a-fA-F]{1,4}){1,3}|([0-9a-fA-F]{1,4}:){1,3}(:[0-9a-fA-F]{1,4}){1,4}|([0-9a-fA-F]{1,4}:){1,2}(:[0-9a-fA-F]{1,4}){1,5}|[0-9a-fA-F]{1,4}:((:[0-9a-fA-F]{1,4}){1,6})|:((:[0-9a-fA-F]{1,4}){1,7}|:)|fe80:(:[0-9a-fA-F]{0,4}){0,4}%[0-9a-zA-Z]+|::(ffff(:0{1,4})?:)?((25[0-5]|(2[0-4]|1?[0-9])?[0-9])\.){3}(25[0-5]|(2[0-4]|1?[0-9])?[0-9])|([0-9a-fA-F]{1,4}:){1,4}:((25[0-5]|(2[0-4]|1?[0-9])?[0-9])\.){3}(25[0-5]|(2[0-4]|1?[0-9])?[0-9]))$/;

const isValidIpOrCidr = (value: string): boolean => {
  const idx = value.indexOf('/');
  if (idx === -1) {
    return isValidIPv4(value) || IPV6_RE.test(value);
  }
  const ip = value.slice(0, idx);
  const prefixStr = value.slice(idx + 1);
  if (!/^\d{1,3}$/.test(prefixStr)) return false;
  const prefix = Number(prefixStr);
  if (isValidIPv4(ip)) return prefix >= 0 && prefix <= 32;
  if (IPV6_RE.test(ip)) return prefix >= 0 && prefix <= 128;
  return false;
};

// 安全基线：一键启用 waf / bot-detect / ip-restriction / key-rate-limit。
// 各插件默认配置取自对应 README 的最小合法配置；若已有配置则保留（先 GET），仅置 enabled:true。
const BASELINE_PLUGINS: { name: string; label: string; fallback: Record<string, any> }[] = [
  // waf README：useCRS / secRules 均选填；无现有配置时开启 OWASP CRS 作为基础防护。
  { name: 'waf', label: 'WAF', fallback: { useCRS: true } },
  // bot-detect README：allow / deny 均选填，留空即执行默认爬虫拦截逻辑。
  { name: 'bot-detect', label: 'Bot 拦截', fallback: {} },
  // ip-restriction README：allow / deny 均选填，最小合法配置为空（放行，待页面补充名单）。
  { name: 'ip-restriction', label: 'IP 访问控制', fallback: {} },
  // key-rate-limit README：limit_by_header/param 二选一 + 非空 limit_keys 为必填；
  // 此处给出占位的高阈值规则以满足最小合法结构，可在“限流”页按需调整。
  {
    name: 'key-rate-limit',
    label: 'Key 限流',
    fallback: { limit_by_header: 'x-ca-key', limit_keys: [{ key: 'default', query_per_second: 1000 }] },
  },
];

const Access: React.FC = () => {
  const { t } = useTranslation();
  const [form] = Form.useForm();
  const [geoForm] = Form.useForm();
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [baselineLoading, setBaselineLoading] = useState(false);
  const [geoLoading, setGeoLoading] = useState(false);
  const [geoSaving, setGeoSaving] = useState(false);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const inst = await getGlobalInstance('ip-restriction');
      const cfg: Record<string, any> = (inst && inst.configurations) || {};
      form.setFieldsValue({
        enabled: !!(inst && inst.enabled),
        ip_source_type: cfg.ip_source_type || 'origin-source',
        ip_header_name: cfg.ip_header_name || 'x-forwarded-for',
        allow: Array.isArray(cfg.allow) ? cfg.allow.join('\n') : '',
        deny: Array.isArray(cfg.deny) ? cfg.deny.join('\n') : '',
        status: typeof cfg.status === 'number' ? cfg.status : 403,
        message: cfg.message || '',
      });
    } catch (e) {
      // 错误已由 request 拦截器统一弹窗提示
    }
    setLoading(false);
  }, [form]);

  useEffect(() => {
    load();
  }, [load]);

  // geo-ip 回填：字段与 README 对齐（ip_protocol / ip_source_type / ip_header_name），实例不存在时使用默认值。
  const loadGeo = useCallback(async () => {
    setGeoLoading(true);
    try {
      const inst = await getGlobalInstance('geo-ip');
      const cfg: Record<string, any> = (inst && inst.configurations) || {};
      geoForm.setFieldsValue({
        enabled: !!(inst && inst.enabled),
        ip_protocol: cfg.ip_protocol || 'ipv4',
        ip_source_type: cfg.ip_source_type || 'origin-source',
        ip_header_name: cfg.ip_header_name || 'x-forwarded-for',
      });
    } catch (e) {
      // 错误已由 request 拦截器统一弹窗提示
    }
    setGeoLoading(false);
  }, [geoForm]);

  useEffect(() => {
    loadGeo();
  }, [loadGeo]);

  const save = async () => {
    const values = await form.validateFields();
    const allow = parseLines(values.allow);
    const deny = parseLines(values.deny);
    for (const item of [...allow, ...deny]) {
      if (!isValidIpOrCidr(item)) {
        message.error(`非法 IP/CIDR：${item}`);
        return;
      }
    }
    const configurations: Record<string, any> = {
      ip_source_type: values.ip_source_type || 'origin-source',
      allow,
      deny,
      status: typeof values.status === 'number' ? values.status : 403,
    };
    if (values.ip_source_type === 'header') {
      configurations.ip_header_name = (values.ip_header_name || 'x-forwarded-for').trim();
    }
    if (values.message && values.message.trim()) {
      configurations.message = values.message.trim();
    }
    setSaving(true);
    try {
      await putGlobalInstance('ip-restriction', { enabled: !!values.enabled, configurations });
      message.success('IP 访问控制配置已保存');
      await load();
    } catch (e) {
      // 错误已由 request 拦截器统一弹窗提示
    }
    setSaving(false);
  };

  // geo-ip 保存：仅下发 README 真实字段；ip_header_name 仅在 header 来源时下发（插件默认 x-forwarded-for）。
  const saveGeo = async () => {
    const values = await geoForm.validateFields();
    const configurations: Record<string, any> = {
      ip_protocol: values.ip_protocol || 'ipv4',
      ip_source_type: values.ip_source_type || 'origin-source',
    };
    if (values.ip_source_type === 'header') {
      configurations.ip_header_name = (values.ip_header_name || 'x-forwarded-for').trim();
    }
    setGeoSaving(true);
    try {
      await putGlobalInstance('geo-ip', { enabled: !!values.enabled, configurations });
      message.success('Geo/IP 地理配置已保存');
      await loadGeo();
    } catch (e) {
      // 错误已由 request 拦截器统一弹窗提示
    }
    setGeoSaving(false);
  };

  const applyBaseline = async () => {
    setBaselineLoading(true);
    const results = await Promise.all(
      BASELINE_PLUGINS.map(async (p) => {
        try {
          let configurations = p.fallback;
          try {
            const existing = await getGlobalInstance(p.name);
            if (existing && existing.configurations && Object.keys(existing.configurations).length > 0) {
              configurations = existing.configurations; // 保留现有配置，仅启用
            }
          } catch (e) {
            // 无现有实例时使用最小合法默认配置
          }
          await putGlobalInstance(p.name, { enabled: true, configurations });
          return { name: p.name, label: p.label, ok: true };
        } catch (e) {
          return { name: p.name, label: p.label, ok: false };
        }
      }),
    );
    const okList = results.filter((r) => r.ok);
    const failList = results.filter((r) => !r.ok);
    if (failList.length === 0) {
      message.success(`安全基线已下发：${okList.map((r) => r.label).join('、')} 均已启用`);
    } else {
      message.warning(
        `安全基线部分完成：成功 ${okList.length}/${results.length}` +
          `${okList.length ? `（${okList.map((r) => r.label).join('、')}）` : ''}；失败：${failList.map((r) => r.label).join('、')}`,
      );
    }
    setBaselineLoading(false);
    await load();
  };

  return (
    <PageContainer title={t('menu.access')}>
      <SectionCard
        title="IP 访问控制（ip-restriction）"
        loading={loading}
        style={{ marginBottom: GAP }}
        extra={
          <Button onClick={applyBaseline} loading={baselineLoading}>
            一键安全基线
          </Button>
        }
      >
        <Alert
          type="info"
          showIcon
          style={{ marginBottom: 16 }}
          message="基于 ip-restriction 插件，按 IP/CIDR 配置黑白名单，作用域为全局。每行一条 IP 或 CIDR；白名单优先放行，命中黑名单拒绝访问。"
        />
        <Form
          form={form}
          layout="vertical"
          initialValues={{
            enabled: false,
            ip_source_type: 'origin-source',
            ip_header_name: 'x-forwarded-for',
            allow: '',
            deny: '',
            status: 403,
            message: '',
          }}
        >
          <Form.Item label="启用 IP 访问控制" name="enabled" valuePropName="checked">
            <Switch />
          </Form.Item>
          <Form.Item
            label="IP 来源"
            name="ip_source_type"
            tooltip="对端 socket IP，或从请求头获取（ALB/代理场景常用 x-forwarded-for）"
          >
            <Select
              style={{ width: 280 }}
              options={[
                { value: 'origin-source', label: '对端 IP（origin-source）' },
                { value: 'header', label: '请求头（header）' },
              ]}
            />
          </Form.Item>
          <Form.Item noStyle shouldUpdate={(prev, cur) => prev.ip_source_type !== cur.ip_source_type}>
            {({ getFieldValue }) =>
              getFieldValue('ip_source_type') === 'header' ? (
                <Form.Item label="IP 来源请求头" name="ip_header_name">
                  <Input placeholder="x-forwarded-for" style={{ width: 280 }} />
                </Form.Item>
              ) : null
            }
          </Form.Item>
          <Form.Item label="白名单（allow）" name="allow" tooltip="每行一条 IP 或 CIDR，如 10.0.0.1 或 192.168.0.0/16">
            <Input.TextArea rows={5} placeholder={'10.0.0.1\n192.168.0.0/16'} />
          </Form.Item>
          <Form.Item label="黑名单（deny）" name="deny" tooltip="每行一条 IP 或 CIDR">
            <Input.TextArea rows={5} placeholder={'10.0.0.1\n192.169.0.0/16'} />
          </Form.Item>
          <Form.Item label="拒绝状态码（status）" name="status">
            <InputNumber min={100} max={599} precision={0} style={{ width: 160 }} />
          </Form.Item>
          <Form.Item label="拒绝返回信息（message）" name="message" tooltip="留空则使用插件默认返回信息">
            <Input placeholder="Your IP address is blocked." style={{ width: 360 }} />
          </Form.Item>
        </Form>
        <Space style={{ display: 'flex', width: '100%', justifyContent: 'flex-end', marginTop: GAP }}>
          <Button onClick={load}>重新加载</Button>
          <Button type="primary" loading={saving} onClick={save}>
            保存
          </Button>
        </Space>
      </SectionCard>

      <SectionCard title="Geo/IP 地理（geo-ip）" loading={geoLoading} style={{ marginBottom: GAP }}>
        <Alert
          type="info"
          showIcon
          style={{ marginBottom: 16 }}
          message="geo-ip 仅用于 enrich 地理信息（认证阶段执行，优先级 440），本身不做拦截；地域拦截需配合 ip-restriction（IP/CIDR 黑白名单）或 request-block（block_urls / block_headers / block_bodies 等规则）。"
          description={
            <Space direction="vertical" size={4} style={{ width: '100%' }}>
              <Text>
                · 数据源：插件内置 geoCidr.txt（由 ip2region 项目的 ip.merge.txt 经 generateCidr/ipRange2Cidr.go 转换生成），启动读配置时加载进内存 radixtree；内网 IP 统一标记为“内网IP”。
              </Text>
              <Text>
                · 输出：请求属性 geo-country / geo-province / geo-city / geo-isp，并追加请求头 X-Higress-Geo-Country / X-Higress-Geo-Province / X-Higress-Geo-City / X-Higress-Geo-Isp（值为 URL 编码）。
              </Text>
              <Text>
                · 地域拦截组合：request-block 的 block_headers 对请求头键值做包含式字符串匹配（case_sensitive 控制大小写，blocked_code 默认 403），可匹配 X-Higress-Geo-* 头的值实现按地域屏蔽；注意头值为 URL 编码，匹配串需按编码后的内容填写。
              </Text>
              <Text>· ip_protocol 选 ipv6 时暂未实现，请求会跳过本插件交由后续插件处理。</Text>
            </Space>
          }
        />
        <Form
          form={geoForm}
          layout="vertical"
          initialValues={{
            enabled: false,
            ip_protocol: 'ipv4',
            ip_source_type: 'origin-source',
            ip_header_name: 'x-forwarded-for',
          }}
        >
          <Form.Item label="启用 Geo/IP 地理" name="enabled" valuePropName="checked">
            <Switch />
          </Form.Item>
          <Form.Item
            label="IP 协议（ip_protocol）"
            name="ip_protocol"
            tooltip="ipv4：仅对 IPv4 用户请求查询地理信息；ipv6：暂未实现，请求将跳过本插件"
          >
            <Select
              style={{ width: 280 }}
              options={[
                { value: 'ipv4', label: 'IPv4（ipv4）' },
                { value: 'ipv6', label: 'IPv6（ipv6，暂未实现）' },
              ]}
            />
          </Form.Item>
          <Form.Item
            label="IP 来源（ip_source_type）"
            name="ip_source_type"
            tooltip="对端 socket IP，或从请求头获取（ALB/代理场景常用 x-forwarded-for）"
          >
            <Select
              style={{ width: 280 }}
              options={[
                { value: 'origin-source', label: '对端 IP（origin-source）' },
                { value: 'header', label: '请求头（header）' },
              ]}
            />
          </Form.Item>
          <Form.Item noStyle shouldUpdate={(prev, cur) => prev.ip_source_type !== cur.ip_source_type}>
            {({ getFieldValue }) =>
              getFieldValue('ip_source_type') === 'header' ? (
                <Form.Item label="IP 来源请求头（ip_header_name）" name="ip_header_name">
                  <Input placeholder="x-forwarded-for" style={{ width: 280 }} />
                </Form.Item>
              ) : null
            }
          </Form.Item>
        </Form>
        <Space style={{ display: 'flex', width: '100%', justifyContent: 'flex-end', marginTop: GAP }}>
          <Button onClick={loadGeo}>重新加载</Button>
          <Button type="primary" loading={geoSaving} onClick={saveGeo}>
            保存
          </Button>
        </Space>
      </SectionCard>

      <SectionCard title="安全基线说明">
        <Space direction="vertical" size={8} style={{ width: '100%' }}>
          <Text>
            点击“一键安全基线”将全局启用以下插件（已有配置会被保留，仅置为启用；无配置时下发各 README 的最小合法默认配置）：
          </Text>
          <Text>· WAF（waf）：无现有配置时开启 OWASP CRS（useCRS:true）。</Text>
          <Text>· Bot 拦截（bot-detect）：留空 allow/deny，执行默认爬虫拦截逻辑。</Text>
          <Text>· IP 访问控制（ip-restriction）：启用插件，黑白名单可在上方继续补充。</Text>
          <Text>· Key 限流（key-rate-limit）：下发占位高阈值规则（x-ca-key=default，1000 QPS），可在“限流”页调整。</Text>
          <Divider style={{ margin: '8px 0' }} />
          <Text type="secondary">
            说明：ip-restriction 插件仅支持 IP/CIDR 黑白名单，不含 Geo 字段；地理信息 enrich 请使用上方“Geo/IP 地理（geo-ip）”段（不在一键基线内，可单独启用），地域拦截需再配合 request-block 等规则。
          </Text>
        </Space>
      </SectionCard>
    </PageContainer>
  );
};

export default Access;
