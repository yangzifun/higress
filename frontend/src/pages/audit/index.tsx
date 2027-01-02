import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { Button, Empty, Select, Space, Tag, Typography } from 'antd';
import { ReloadOutlined } from '@ant-design/icons';
import { PageContainer } from '@ant-design/pro-components';
import dayjs from 'dayjs';
import { useTranslation } from 'react-i18next';
import FilterTable from '@/components/FilterTable';
import SectionCard from '@/components/SectionCard';
import { FILTER_PAD, GAP } from '@/components/tokens';
import { AuditRecord, getAuditLogs } from '@/services/ops';

// 操作审计页：GET /v1/observability/audit?limit=100 → Array<{time,user,method,path,status}>，
// 最新在前，仅记录 POST/PUT/DELETE；time 为 ISO-8601 带时区偏移字符串。契约见 services/ops.ts。

const { Text } = Typography;

const METHOD_COLORS: Record<string, string> = {
  POST: 'blue',
  PUT: 'orange',
  DELETE: 'red',
};

const formatTime = (time?: string): string => {
  if (!time) return '-';
  const d = dayjs(time);
  return d.isValid() ? d.format('YYYY-MM-DD HH:mm:ss') : time;
};

const Audit: React.FC = () => {
  const { t } = useTranslation();
  const [records, setRecords] = useState<AuditRecord[]>([]);
  const [loading, setLoading] = useState(false);
  const [methodFilter, setMethodFilter] = useState<string>();
  const [userFilter, setUserFilter] = useState<string>();

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const rows = await getAuditLogs(100);
      setRecords(Array.isArray(rows) ? rows : []);
    } catch (e) {
      // 错误已由 request 拦截器统一弹窗提示
    }
    setLoading(false);
  }, []);

  useEffect(() => {
    load();
  }, [load]);

  // 过滤选项取自当前数据：方法固定 POST/PUT/DELETE 三种写操作，并兼容数据中出现的其他值。
  const methodOptions = useMemo(() => {
    const set = new Set<string>(['POST', 'PUT', 'DELETE']);
    records.forEach((r) => {
      if (r.method) set.add(String(r.method).toUpperCase());
    });
    return Array.from(set).map((m) => ({ value: m, label: m }));
  }, [records]);

  const userOptions = useMemo(() => {
    const set = new Set<string>();
    records.forEach((r) => {
      if (r.user) set.add(r.user);
    });
    return Array.from(set).sort().map((u) => ({ value: u, label: u }));
  }, [records]);

  const filtered = useMemo(
    () =>
      records.filter((r) => {
        if (methodFilter && String(r.method || '').toUpperCase() !== methodFilter) return false;
        if (userFilter && r.user !== userFilter) return false;
        return true;
      }),
    [records, methodFilter, userFilter],
  );

  const columns = [
    {
      title: t('audit.colTime'),
      dataIndex: 'time',
      key: 'time',
      width: 190,
      render: (v: string) => formatTime(v),
    },
    {
      title: t('audit.colUser'),
      dataIndex: 'user',
      key: 'user',
      width: 150,
      render: (v: string) => v || '-',
    },
    {
      title: t('audit.colMethod'),
      dataIndex: 'method',
      key: 'method',
      width: 110,
      render: (v: string) => (v ? <Tag color={METHOD_COLORS[String(v).toUpperCase()] || 'default'}>{v}</Tag> : '-'),
    },
    {
      title: t('audit.colPath'),
      dataIndex: 'path',
      key: 'path',
      render: (v: string) => <Text code>{v || '-'}</Text>,
    },
    {
      title: t('audit.colStatus'),
      dataIndex: 'status',
      key: 'status',
      width: 100,
      render: (v: number) => {
        if (v === undefined || v === null) return '-';
        const color = v < 300 ? 'green' : v < 400 ? 'cyan' : v < 500 ? 'orange' : 'red';
        return <Tag color={color}>{v}</Tag>;
      },
    },
  ];

  return (
    // 描述迁移 + 补卡标题「操作审计」（峰巢对齐 §3.22）
    <PageContainer>
      <SectionCard
        title={t('audit.title')}
        description={t('audit.description')}
        style={{ marginBottom: GAP }}
        extra={
          <Button icon={<ReloadOutlined />} loading={loading} onClick={load}>
            {t('audit.refresh')}
          </Button>
        }
      >
        <FilterTable
          rowKey={(r, idx) => [r.time, r.user, r.method, r.path, idx].join('|')}
          loading={loading}
          columns={columns}
          dataSource={filtered}
          size="middle"
          filterBar={(
            <Space wrap size={8} style={{ padding: `${FILTER_PAD}px 0` }}>
              <Text>{t('audit.methodFilter')}</Text>
              <Select
                allowClear
                style={{ width: 140 }}
                placeholder={t('audit.allMethods')}
                options={methodOptions}
                value={methodFilter}
                onChange={(v) => setMethodFilter(v)}
              />
              <Text>{t('audit.userFilter')}</Text>
              <Select
                allowClear
                showSearch
                style={{ width: 180 }}
                placeholder={t('audit.allUsers')}
                options={userOptions}
                value={userFilter}
                onChange={(v) => setUserFilter(v)}
              />
            </Space>
          )}
          scroll={{ x: 760 }}
          locale={{
            emptyText: (
              <Empty
                image={Empty.PRESENTED_IMAGE_SIMPLE}
                description={records.length === 0 ? t('audit.empty') : t('audit.emptyFiltered')}
                className="hg-empty-list"
              />
            ),
          }}
          pagination={{
            pageSize: 20,
            showSizeChanger: true,
            showTotal: (total) => t('audit.total', { num: total }),
          }}
        />
      </SectionCard>
    </PageContainer>
  );
};

export default Audit;
