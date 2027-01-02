import { DownloadOutlined, ReloadOutlined, SearchOutlined } from '@ant-design/icons';
import { PageContainer } from '@ant-design/pro-components';
import { useRequest } from 'ahooks';
import { Button, Empty, Form, Input, InputNumber, Select, Space, Tabs, Tag } from 'antd';
import dayjs from 'dayjs';
import React, { useCallback, useEffect, useState } from 'react';
import FilterTable from '@/components/FilterTable';
import ListToolbar from '@/components/ListToolbar';
import SectionCard from '@/components/SectionCard';
import { DESC_COLOR, GAP } from '@/components/tokens';
import { ConnectionEvent, getMonitorConnections } from '@/services/monitor';
import { AccessLogEntry, getObservabilityLogs } from '@/services/observability';

// ISO-8601（带时区偏移）→ 本地时间展示；解析失败时原样展示
const fmtTime = (v: string): string => {
  if (!v) return '-';
  const d = dayjs(v);
  return d.isValid() ? d.format('YYYY-MM-DD HH:mm:ss') : v;
};

// 403 与 5xx 红色 Tag，其余默认
const statusTag = (v: number) => {
  const n = Number(v);
  if (!Number.isFinite(n)) return <Tag>{v ?? '-'}</Tag>;
  if (n === 403 || (n >= 500 && n < 600)) return <Tag color="red">{n}</Tag>;
  return <Tag>{n}</Tag>;
};

// 连接事件 Tag：open 绿 / close 灰 / fail 红 / tls_fail 橙，未知事件默认灰
const EVENT_TAG_COLORS: Record<string, string> = { open: 'green', close: 'default', fail: 'red', tls_fail: 'orange' };
const eventTag = (v?: string) => {
  if (!v) return <Tag>-</Tag>;
  return <Tag color={EVENT_TAG_COLORS[v] || 'default'}>{v}</Tag>;
};

// 连接事件时间：优先 time（ISO-8601）；否则 ts epoch（>1e12 视为毫秒，否则秒）；缺失展示 '-'
const fmtConnTime = (r: ConnectionEvent): string => {
  if (r.time) return fmtTime(r.time);
  const ts = Number(r.ts);
  if (!Number.isFinite(ts) || ts <= 0) return '-';
  const d = dayjs(ts > 1e12 ? ts : ts * 1000);
  return d.isValid() ? d.format('YYYY-MM-DD HH:mm:ss') : '-';
};

const stamp = (): string => {
  const d = new Date();
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
};

// 客户端生成下载文件（Blob + 临时链接），不依赖后端导出接口
const download = (content: string, filename: string, mime: string) => {
  const blob = new Blob([content], { type: mime });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  URL.revokeObjectURL(url);
};

const CSV_HEADERS = ['time', 'host', 'path', 'route', 'method', 'status', 'upstream', 'flags', 'duration'];

const csvCell = (v: any): string => {
  const s = v === undefined || v === null ? '' : String(v);
  return /[",\r\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
};

const Logs: React.FC = () => {
  const [form] = Form.useForm();
  const [logs, setLogs] = useState<AccessLogEntry[]>([]);
  const [loading, setLoading] = useState(false);
  const [activeTab, setActiveTab] = useState('access');

  const load = useCallback(async () => {
    // getFieldsValue(true)：状态码控件在列头下拉内，收起后可能卸载，需读 store 全量值（preserve 保留）
    const v = form.getFieldsValue(true);
    setLoading(true);
    try {
      const res = await getObservabilityLogs({
        limit: typeof v.limit === 'number' ? v.limit : 100,
        host: (v.host || '').trim() || undefined,
        path: (v.path || '').trim() || undefined,
        status: typeof v.status === 'number' ? v.status : undefined,
        route: (v.route || '').trim() || undefined,
      });
      setLogs(Array.isArray(res) ? res : []);
    } catch (e) { /* interceptor shows error */ }
    setLoading(false);
  }, [form]);

  useEffect(() => { load(); }, [load]);

  // ---- 连接日志（/v1/monitor/connections）：30s 轮询 ----
  // 出错即停（pollingErrorRetryCount=0），避免拦截器每 30s 重复弹窗，手动刷新可恢复（同证书签发任务轮询策略）。
  const [connForm] = Form.useForm();
  const [connPaused, setConnPaused] = useState(false);
  const {
    data: connData,
    loading: connLoading,
    run: runConnections,
    refresh: refreshConnections,
    cancel: cancelConnections,
  } = useRequest(getMonitorConnections, {
    manual: true,
    pollingInterval: 30000,
    pollingWhenHidden: false,
    pollingErrorRetryCount: 0,
    onSuccess: () => setConnPaused(false),
    onError: () => setConnPaused(true), // 错误已由 request 拦截器统一弹窗提示
  });
  const connections: ConnectionEvent[] = Array.isArray(connData) ? connData : [];

  const loadConnections = useCallback(() => {
    // 同 load：事件控件在列头下拉内，读 store 全量值避免收起卸载丢值
    const v = connForm.getFieldsValue(true);
    runConnections({
      limit: typeof v.limit === 'number' ? v.limit : 100,
      event: v.event || undefined,
    });
  }, [connForm, runConnections]);

  // 仅连接日志 Tab 激活时加载并轮询；切走/卸载即停止轮询
  useEffect(() => {
    if (activeTab === 'connection') {
      loadConnections();
    } else {
      cancelConnections();
    }
    return () => cancelConnections();
  }, [activeTab, loadConnections, cancelConnections]);

  const downloadJson = () => {
    download(JSON.stringify(logs, null, 2), `access-logs-${stamp()}.json`, 'application/json;charset=utf-8');
  };

  const downloadCsv = () => {
    const lines = [CSV_HEADERS.join(',')];
    logs.forEach((r) => lines.push(CSV_HEADERS.map((k) => csvCell(r[k])).join(',')));
    // BOM 头保证 Excel 打开中文不乱码
    download('\uFEFF' + lines.join('\r\n'), `access-logs-${stamp()}.csv`, 'text/csv;charset=utf-8');
  };

  return (
    <PageContainer>
      {/* 描述迁移：PageContainer content 被壳层隐藏，改内容顶部 12px 说明行（契约 §1.3.1） */}
      <div style={{ fontSize: 12, color: DESC_COLOR, lineHeight: 1.5, marginBottom: GAP }}>
        网关访问日志与连接事件明细（最新在前）。访问日志支持按 Host / 路径 / 状态码 / 路由过滤，下载为当前查询结果的客户端导出；连接日志每 30s 自动刷新。
      </div>
      <Tabs
        activeKey={activeTab}
        onChange={setActiveTab}
        items={[
          {
            key: 'access',
            label: '访问日志',
            children: (
              // 峰巢形态：Form 包住工具条与表格，状态码控件经 headerFilters 注入列头仍走同一 form store，
              // 查询（submit）/重置触发逻辑与原 filterBar 一致。
              <Form form={form} initialValues={{ limit: 100 }} onFinish={() => load()}>
                <ListToolbar
                  search={(
                    <>
                      <Form.Item name="host" noStyle>
                        <Input placeholder="Host，如 www.example.com" aria-label="Host" allowClear style={{ width: 180 }} />
                      </Form.Item>
                      <Form.Item name="path" noStyle>
                        <Input placeholder="路径，如 /api" aria-label="路径" allowClear style={{ width: 150 }} />
                      </Form.Item>
                      <Form.Item name="route" noStyle>
                        <Input placeholder="路由名称" aria-label="路由" allowClear style={{ width: 140 }} />
                      </Form.Item>
                      <Space size={4}>
                        <span>条数</span>
                        <Form.Item name="limit" noStyle>
                          <InputNumber min={1} max={1000} precision={0} aria-label="条数" style={{ width: 90 }} />
                        </Form.Item>
                      </Space>
                    </>
                  )}
                  extra={(
                    <Space wrap>
                      <Button type="primary" htmlType="submit" icon={<SearchOutlined />} loading={loading}>查询</Button>
                      <Button onClick={() => { form.resetFields(); load(); }}>重置</Button>
                      <Button icon={<ReloadOutlined />} loading={loading} onClick={load}>刷新</Button>
                      <Button icon={<DownloadOutlined />} disabled={logs.length === 0} onClick={downloadJson}>下载 JSON</Button>
                      <Button icon={<DownloadOutlined />} disabled={logs.length === 0} onClick={downloadCsv}>下载 CSV</Button>
                    </Space>
                  )}
                />
                <SectionCard title="访问日志" style={{ marginBottom: GAP }}>
                  <FilterTable
                    headerFilters={{
                      status: (
                        <>
                          <Form.Item name="status" noStyle>
                            <InputNumber placeholder="如 403" min={100} max={599} precision={0} aria-label="状态码" style={{ width: '100%' }} />
                          </Form.Item>
                          <div style={{ fontSize: 12, color: DESC_COLOR, marginTop: 4 }}>点击工具条「查询」生效</div>
                        </>
                      ),
                    }}
                    rowKey={(r, i) => `${r.time || ''}-${r.path || ''}-${i}`}
                    size="middle"
                    loading={loading}
                    dataSource={logs}
                    pagination={{ pageSize: 20, showSizeChanger: true, showTotal: (t) => `共 ${t} 条` }}
                    scroll={{ x: 1200 }}
                    locale={{ emptyText: <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="暂无访问日志" className="hg-empty-list" /> }}
                    columns={[
                      { title: '时间', dataIndex: 'time', key: 'time', width: 170, render: (v: string) => <span title={v || undefined}>{fmtTime(v)}</span> },
                      { title: 'Host', dataIndex: 'host', key: 'host', width: 180, ellipsis: true, render: (v: string) => v || '-' },
                      { title: '路径', dataIndex: 'path', key: 'path', ellipsis: true, render: (v: string) => v || '-' },
                      { title: '路由', dataIndex: 'route', key: 'route', width: 140, ellipsis: true, render: (v: string) => v || '-' },
                      { title: '方法', dataIndex: 'method', key: 'method', width: 80, render: (v: string) => v || '-' },
                      { title: '状态', dataIndex: 'status', key: 'status', width: 80, render: (v: number) => statusTag(v) },
                      { title: '上游', dataIndex: 'upstream', key: 'upstream', width: 160, ellipsis: true, render: (v: string) => v || '-' },
                      // 数字列 tabular-nums 等宽数字（契约 §1.3.8）
                      { title: '耗时(ms)', dataIndex: 'duration', key: 'duration', width: 90, render: (v: number | undefined) => (v === undefined || v === null ? '-' : <span style={{ fontVariantNumeric: 'tabular-nums' }}>{v}</span>) },
                      { title: '标志', dataIndex: 'flags', key: 'flags', width: 90, render: (v: string) => v || '-' },
                    ]}
                  />
                </SectionCard>
              </Form>
            ),
          },
          {
            key: 'connection',
            label: '连接日志',
            children: (
              <Form form={connForm} initialValues={{ limit: 100, event: '' }} onFinish={() => loadConnections()}>
                <ListToolbar
                  search={(
                    <Space size={4}>
                      <span>条数</span>
                      <Form.Item name="limit" noStyle>
                        <InputNumber min={1} max={500} precision={0} aria-label="条数" style={{ width: 90 }} />
                      </Form.Item>
                    </Space>
                  )}
                  extra={(
                    <Space wrap>
                      <Button type="primary" htmlType="submit" icon={<SearchOutlined />} loading={connLoading}>查询</Button>
                      <Button onClick={() => { connForm.resetFields(); loadConnections(); }}>重置</Button>
                      <Button icon={<ReloadOutlined />} loading={connLoading} onClick={refreshConnections}>刷新</Button>
                      {connPaused
                        ? <Tag color="warning">自动刷新已暂停，点击刷新重试</Tag>
                        : <Tag color="success">30s 自动刷新</Tag>}
                    </Space>
                  )}
                />
                <SectionCard
                  title="连接日志"
                  description="网关连接事件明细（最新在前）：open 建立 / close 关闭 / fail 失败 / tls_fail TLS 失败；原因取自 response_flags / termination_details 等字段。"
                  style={{ marginBottom: GAP }}
                >
                  <FilterTable
                    headerFilters={{
                      event: (
                        <Form.Item name="event" noStyle>
                          <Select
                            style={{ width: 160 }}
                            options={[
                              { value: '', label: '全部' },
                              { value: 'open', label: 'open（建立）' },
                              { value: 'close', label: 'close（关闭）' },
                              { value: 'fail', label: 'fail（失败）' },
                              { value: 'tls_fail', label: 'tls_fail（TLS 失败）' },
                            ]}
                          />
                        </Form.Item>
                      ),
                    }}
                    rowKey={(r, i) => `${r.connection_id || ''}-${r.ts ?? r.time ?? ''}-${i}`}
                    size="middle"
                    loading={connLoading}
                    dataSource={connections}
                    pagination={{ pageSize: 20, showSizeChanger: true, showTotal: (t) => `共 ${t} 条` }}
                    scroll={{ x: 1100 }}
                    locale={{ emptyText: <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="暂无连接日志" className="hg-empty-list" /> }}
                    columns={[
                      {
                        title: '时间',
                        key: 'time',
                        width: 170,
                        render: (_: any, r: ConnectionEvent) => (
                          <span title={r.time || (r.ts ? String(r.ts) : undefined)}>{fmtConnTime(r)}</span>
                        ),
                      },
                      { title: '连接 ID', dataIndex: 'connection_id', key: 'connection_id', width: 110, ellipsis: true, render: (v: string) => v || '-' },
                      { title: '下游地址', dataIndex: 'downstream_remote', key: 'downstream_remote', width: 180, ellipsis: true, render: (v: string) => v || '-' },
                      { title: 'SNI', dataIndex: 'sni', key: 'sni', width: 180, ellipsis: true, render: (v: string) => v || '-' },
                      { title: '协议', dataIndex: 'protocol', key: 'protocol', width: 100, render: (v: string) => v || '-' },
                      { title: '事件', dataIndex: 'event', key: 'event', width: 100, render: (v: string) => eventTag(v) },
                      { title: '原因', dataIndex: 'reason', key: 'reason', ellipsis: true, render: (v: string) => v || '-' },
                    ]}
                  />
                </SectionCard>
              </Form>
            ),
          },
        ]}
      />
    </PageContainer>
  );
};

export default Logs;
