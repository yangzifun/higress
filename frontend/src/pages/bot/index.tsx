import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { Button, Drawer, Empty, Form, Input, InputNumber, Select, Space, Switch, Tag, Tooltip, message } from 'antd';
import { DeleteOutlined, EditOutlined, PlusOutlined, RedoOutlined, SearchOutlined } from '@ant-design/icons';
import { PageContainer } from '@ant-design/pro-components';
import FilterTable from '@/components/FilterTable';
import IconAction, { IconConfirmAction } from '@/components/IconAction';
import SectionCard from '@/components/SectionCard';
import { DESC_COLOR, DRAWER_W, FILTER_PAD, GAP } from '@/components/tokens';
import { BotDetectConfig, deleteSecurityInstance, getBotDetectInstance, putBotDetectInstance, BOT_DETECT_PLUGIN } from '@/services/security';
import { getGatewayDomains } from '@/services/domain';

// Bot 防护页：以「域名」为作用域的列表化配置（bot-detect 插件，授权阶段，优先级 310）。
// 每行一个已配置 bot-detect 的域名；新增/编辑通过抽屉表单下发到 /v1/domains/{域名}/plugin-instances/bot-detect。
// README 真实字段：allow / deny（匹配 User-Agent 的正则数组，选填）、blocked_code（默认 403）、blocked_message。
// allow/deny 均留空时执行插件内置默认爬虫判断逻辑。

interface BotRow {
  domain: string;
  enabled: boolean;
  allow: string[];
  deny: string[];
  blocked_code: number;
  blocked_message: string;
}

const parseLines = (text?: string): string[] =>
  (text || '')
    .split(/\r?\n/)
    .map((s) => s.trim())
    .filter((s) => s.length > 0);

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
  const [rows, setRows] = useState<BotRow[]>([]);
  const [allDomains, setAllDomains] = useState<string[]>([]);
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [editingDomain, setEditingDomain] = useState<string | null>(null); // null = 新增
  // 列表筛选：关键字（匹配域名）与启用状态（全部/启用/停用）
  const [keyword, setKeyword] = useState('');
  const [statusFilter, setStatusFilter] = useState('all');

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const domains = await getGatewayDomains();
      const names = (domains || []).map((d) => d.name);
      setAllDomains(names);
      const results = await Promise.allSettled(names.map((n) => getBotDetectInstance('domain', n)));
      const list: BotRow[] = [];
      results.forEach((r, i) => {
        if (r.status !== 'fulfilled') return;
        const inst = r.value;
        const cfg = (inst && inst.configurations) || null;
        if (!inst || cfg === null || cfg === undefined) return; // 未配置该域名：不展示
        list.push({
          domain: names[i],
          enabled: !!inst.enabled,
          allow: Array.isArray(cfg.allow) ? cfg.allow : [],
          deny: Array.isArray(cfg.deny) ? cfg.deny : [],
          blocked_code: typeof cfg.blocked_code === 'number' ? cfg.blocked_code : 403,
          blocked_message: typeof cfg.blocked_message === 'string' ? cfg.blocked_message : '',
        });
      });
      setRows(list);
    } catch (e) {
      // 错误已由 request 拦截器统一弹窗提示
    }
    setLoading(false);
  }, []);

  useEffect(() => {
    load();
  }, [load]);

  const openCreate = () => {
    setEditingDomain(null);
    form.setFieldsValue({ domain: undefined, enabled: true, allow: '', deny: '', blocked_code: 403, blocked_message: '' });
    setDrawerOpen(true);
  };

  const openEdit = (row: BotRow) => {
    setEditingDomain(row.domain);
    form.setFieldsValue({
      domain: row.domain,
      enabled: row.enabled,
      allow: row.allow.join('\n'),
      deny: row.deny.join('\n'),
      blocked_code: row.blocked_code,
      blocked_message: row.blocked_message,
    });
    setDrawerOpen(true);
  };

  const save = async () => {
    const values = await form.validateFields();
    const domain = editingDomain || values.domain;
    if (!domain) {
      message.warning('请选择域名');
      return;
    }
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
    const configurations: BotDetectConfig = { blocked_code: blockedCode };
    if (allow.length) configurations.allow = allow;
    if (deny.length) configurations.deny = deny;
    const blockedMessage = (values.blocked_message || '').trim();
    if (blockedMessage) configurations.blocked_message = blockedMessage;
    setSaving(true);
    try {
      await putBotDetectInstance('domain', domain, { enabled: !!values.enabled, configurations });
      message.success(`域名 ${domain} 的 Bot 防护配置已保存`);
      setDrawerOpen(false);
      await load();
    } catch (e) {
      // 错误已由 request 拦截器统一弹窗提示
    }
    setSaving(false);
  };

  const toggleEnabled = async (row: BotRow, enabled: boolean) => {
    const configurations: BotDetectConfig = { blocked_code: row.blocked_code };
    if (row.allow.length) configurations.allow = row.allow;
    if (row.deny.length) configurations.deny = row.deny;
    if (row.blocked_message) configurations.blocked_message = row.blocked_message;
    try {
      await putBotDetectInstance('domain', row.domain, { enabled, configurations });
      message.success(`域名 ${row.domain} Bot 防护已${enabled ? '启用' : '停用'}`);
      await load();
    } catch (e) {
      // 错误已由 request 拦截器统一弹窗提示
    }
  };

  const remove = async (row: BotRow) => {
    try {
      await deleteSecurityInstance(BOT_DETECT_PLUGIN, 'domain', row.domain);
      message.success(`已移除域名 ${row.domain} 的 Bot 防护配置`);
      await load();
    } catch (e) {
      // 错误已由 request 拦截器统一弹窗提示
    }
  };

  const configuredDomains = rows.map((r) => r.domain);
  const createOptions = allDomains
    .filter((d) => configuredDomains.indexOf(d) === -1)
    .map((d) => ({ value: d, label: d }));

  // 列表筛选：关键字匹配域名，状态匹配 row.enabled；新增域名候选仍基于全量 rows
  const filteredRows = useMemo(() => {
    const kw = keyword.trim().toLowerCase();
    return rows.filter((r) => {
      if (kw && !r.domain.toLowerCase().includes(kw)) return false;
      if (statusFilter === 'enabled') return r.enabled;
      if (statusFilter === 'disabled') return !r.enabled;
      return true;
    });
  }, [rows, keyword, statusFilter]);
  const hasRowFilter = keyword.trim() !== '' || statusFilter !== 'all';

  const columns = [
    { title: '域名', dataIndex: 'domain', key: 'domain', render: (v: string) => <strong>{v}</strong> },
    {
      title: '启用', key: 'enabled', width: 80,
      render: (_: any, r: BotRow) => <Switch checked={r.enabled} onChange={(c) => toggleEnabled(r, c)} />,
    },
    {
      title: '放行名单（allow）', key: 'allow', width: 160,
      render: (_: any, r: BotRow) => (r.allow.length
        ? <Tooltip title={r.allow.join('\n')}><Tag color="green">{r.allow.length} 条</Tag></Tooltip>
        : <Tag>默认</Tag>),
    },
    {
      title: '屏蔽名单（deny）', key: 'deny', width: 160,
      render: (_: any, r: BotRow) => (r.deny.length
        ? <Tooltip title={r.deny.join('\n')}><Tag color="red">{r.deny.length} 条</Tag></Tooltip>
        : <Tag>默认</Tag>),
    },
    { title: '屏蔽状态码', dataIndex: 'blocked_code', key: 'blocked_code', width: 100 },
    {
      title: '操作', key: 'action', width: 90, align: 'center' as const,
      render: (_: any, r: BotRow) => (
        <Space size={4}>
          <IconAction icon={<EditOutlined />} tip="配置" onClick={() => openEdit(r)} />
          <IconConfirmAction
            icon={<DeleteOutlined />}
            tip="删除"
            confirmTitle={`确定移除域名 ${r.domain} 的 Bot 防护配置？`}
            onConfirm={() => remove(r)}
          />
        </Space>
      ),
    },
  ];

  return (
    <PageContainer>
      {/* 描述迁移：PageContainer content 被壳层隐藏，改内容顶部 12px 说明行（契约 §1.3.1） */}
      <div style={{ fontSize: 12, color: DESC_COLOR, lineHeight: 1.5, marginBottom: GAP }}>
        以域名为作用域配置 bot-detect 插件：allow/deny 均为匹配 User-Agent 的正则（每行一条），allow 命中放行、deny 命中屏蔽，均留空时执行插件内置默认爬虫判断；blocked_code/blocked_message 控制屏蔽应答。列表仅展示已配置的域名。
      </div>
      <SectionCard
        style={{ marginBottom: GAP }}
        extra={(
          <Space>
            <Button type="primary" icon={<PlusOutlined />} onClick={openCreate}>新增域名配置</Button>
            <Button icon={<RedoOutlined />} onClick={load}>刷新</Button>
          </Space>
        )}
      >
        <FilterTable
          rowKey="domain"
          loading={loading}
          columns={columns}
          dataSource={filteredRows}
          size="middle"
          pagination={false}
          filterBar={(
            <Space wrap size={8} style={{ padding: `${FILTER_PAD}px 0` }}>
              <Input
                allowClear
                prefix={<SearchOutlined />}
                placeholder="搜索域名"
                aria-label="搜索域名"
                value={keyword}
                onChange={(e) => setKeyword(e.target.value)}
                style={{ width: 200 }}
              />
              <span>状态</span>
              <Select
                value={statusFilter}
                onChange={(v) => setStatusFilter(v)}
                style={{ width: 120 }}
                options={[
                  { value: 'all', label: '全部' },
                  { value: 'enabled', label: '启用' },
                  { value: 'disabled', label: '停用' },
                ]}
              />
            </Space>
          )}
          locale={{ emptyText: <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description={hasRowFilter ? '无匹配的域名配置' : '暂无域名配置，点击「新增域名配置」开始'} className="hg-empty-list" /> }}
        />
      </SectionCard>
      <Drawer
        title={editingDomain ? `配置 Bot 防护：${editingDomain}` : '新增域名 Bot 防护'}
        width={DRAWER_W.form}
        open={drawerOpen}
        onClose={() => setDrawerOpen(false)}
        footer={(
          <Space style={{ display: 'flex', justifyContent: 'flex-end' }}>
            <Button onClick={() => setDrawerOpen(false)}>取消</Button>
            <Button type="primary" loading={saving} onClick={save}>保存</Button>
          </Space>
        )}
      >
        <Form form={form} layout="vertical">
          <Form.Item
            label="域名"
            name="domain"
            rules={[{ required: true, message: '请选择域名' }]}
          >
            <Select
              disabled={!!editingDomain}
              showSearch
              optionFilterProp="label"
              placeholder="请选择域名"
              options={editingDomain ? [{ value: editingDomain, label: editingDomain }] : createOptions}
            />
          </Form.Item>
          <Form.Item label="启用 Bot 防护" name="enabled" valuePropName="checked">
            <Switch />
          </Form.Item>
          <Form.Item
            label="放行名单（allow）"
            name="allow"
            tooltip="匹配 User-Agent 的正则，每行一条；命中时放行（可豁免默认爬虫规则）。例如：.*Go-http-client.*"
          >
            <Input.TextArea rows={4} placeholder={'每行一条正则，例如：\n.*Go-http-client.*'} />
          </Form.Item>
          <Form.Item
            label="屏蔽名单（deny）"
            name="deny"
            tooltip="匹配 User-Agent 的正则，每行一条；命中时屏蔽（追加爬虫判断）。例如：spd-tools.*"
          >
            <Input.TextArea rows={4} placeholder={'每行一条正则，例如：\nspd-tools.*'} />
          </Form.Item>
          <Form.Item
            label="屏蔽状态码（blocked_code）"
            name="blocked_code"
            rules={[{ required: true, message: '请输入屏蔽状态码' }]}
          >
            <InputNumber min={100} max={599} precision={0} style={{ width: 160 }} />
          </Form.Item>
          <Form.Item label="屏蔽应答 Body（blocked_message）" name="blocked_message">
            <Input.TextArea rows={2} placeholder="选填，如：请求被识别为爬虫，已拒绝访问" />
          </Form.Item>
        </Form>
      </Drawer>
    </PageContainer>
  );
};

export default Bot;
