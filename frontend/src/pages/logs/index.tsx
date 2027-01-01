import { DownloadOutlined, ReloadOutlined, SearchOutlined } from '@ant-design/icons';
import { PageContainer } from '@ant-design/pro-components';
import { Button, Empty, Form, Input, InputNumber, Space, Table, Tag } from 'antd';
import dayjs from 'dayjs';
import React, { useCallback, useEffect, useState } from 'react';
import SectionCard from '@/components/SectionCard';
import { GAP } from '@/components/tokens';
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

  const load = useCallback(async () => {
    const v = form.getFieldsValue();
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
    <PageContainer
      title="访问日志"
      content="网关访问日志明细（最新在前），支持按 Host / 路径 / 状态码 / 路由过滤；下载为当前查询结果的客户端导出。"
    >
      <SectionCard
        style={{ marginBottom: GAP }}
        extra={
          <Space>
            <Button icon={<ReloadOutlined />} loading={loading} onClick={load}>刷新</Button>
            <Button icon={<DownloadOutlined />} disabled={logs.length === 0} onClick={downloadJson}>下载 JSON</Button>
            <Button icon={<DownloadOutlined />} disabled={logs.length === 0} onClick={downloadCsv}>下载 CSV</Button>
          </Space>
        }
      >
        <Table<AccessLogEntry>
          title={() => (
            <Form
              form={form}
              layout="inline"
              initialValues={{ limit: 100 }}
              onFinish={() => load()}
            >
              <Space wrap size={8} style={{ padding: '8px 0' }}>
                <Form.Item name="host" label="Host" style={{ marginBottom: 0, marginInlineEnd: 0 }}>
                  <Input size="small" placeholder="如 www.example.com" allowClear style={{ width: 160 }} />
                </Form.Item>
                <Form.Item name="path" label="路径" style={{ marginBottom: 0, marginInlineEnd: 0 }}>
                  <Input size="small" placeholder="如 /api" allowClear style={{ width: 140 }} />
                </Form.Item>
                <Form.Item name="status" label="状态码" style={{ marginBottom: 0, marginInlineEnd: 0 }}>
                  <InputNumber size="small" placeholder="如 403" min={100} max={599} precision={0} style={{ width: 100 }} />
                </Form.Item>
                <Form.Item name="route" label="路由" style={{ marginBottom: 0, marginInlineEnd: 0 }}>
                  <Input size="small" placeholder="路由名称" allowClear style={{ width: 130 }} />
                </Form.Item>
                <Form.Item name="limit" label="条数" style={{ marginBottom: 0, marginInlineEnd: 0 }}>
                  <InputNumber size="small" min={1} max={1000} precision={0} style={{ width: 90 }} />
                </Form.Item>
                <Button size="small" type="primary" htmlType="submit" icon={<SearchOutlined />} loading={loading}>查询</Button>
                <Button size="small" onClick={() => { form.resetFields(); load(); }}>重置</Button>
              </Space>
            </Form>
          )}
          rowKey={(r, i) => `${r.time || ''}-${r.path || ''}-${i}`}
          size="middle"
          loading={loading}
          dataSource={logs}
          pagination={{ pageSize: 20, showSizeChanger: true, showTotal: (t) => `共 ${t} 条` }}
          scroll={{ x: 1200 }}
          locale={{ emptyText: <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="暂无访问日志" /> }}
          columns={[
            { title: '时间', dataIndex: 'time', key: 'time', width: 170, render: (v: string) => <span title={v || undefined}>{fmtTime(v)}</span> },
            { title: 'Host', dataIndex: 'host', key: 'host', width: 180, ellipsis: true, render: (v: string) => v || '-' },
            { title: '路径', dataIndex: 'path', key: 'path', ellipsis: true, render: (v: string) => v || '-' },
            { title: '路由', dataIndex: 'route', key: 'route', width: 140, ellipsis: true, render: (v: string) => v || '-' },
            { title: '方法', dataIndex: 'method', key: 'method', width: 80, render: (v: string) => v || '-' },
            { title: '状态', dataIndex: 'status', key: 'status', width: 80, render: (v: number) => statusTag(v) },
            { title: '上游', dataIndex: 'upstream', key: 'upstream', width: 160, ellipsis: true, render: (v: string) => v || '-' },
            { title: '耗时(ms)', dataIndex: 'duration', key: 'duration', width: 90, render: (v: number | undefined) => (v === undefined || v === null ? '-' : v) },
            { title: '标志', dataIndex: 'flags', key: 'flags', width: 90, render: (v: string) => v || '-' },
          ]}
        />
      </SectionCard>
    </PageContainer>
  );
};

export default Logs;
