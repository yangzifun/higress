import React, { useMemo, useState } from 'react';
import { Alert, Button, Empty, Input, Space, Tag, Typography, Upload, message } from 'antd';
import { DownloadOutlined, UploadOutlined } from '@ant-design/icons';
import { PageContainer } from '@ant-design/pro-components';
import dayjs from 'dayjs';
import { useTranslation } from 'react-i18next';
import FilterTable from '@/components/FilterTable';
import ListToolbar from '@/components/ListToolbar';
import SectionCard from '@/components/SectionCard';
import { DESC_COLOR, GAP } from '@/components/tokens';
import { exportOpsBundle, importOpsBundle, OpsImportFailure, OpsImportResult } from '@/services/ops';

// IaC 导入导出页（契约与后端 backend-complete 确认，见 services/ops.ts）：
// - 导出 GET /v1/ops/export → YAML 多文档字符串，前端生成 .yaml 文件下载；
// - 导入 POST /v1/ops/import {bundle} → {total, success(条数), failed:[{kind,name,reason}]}，
//   部分失败时 HTTP 仍 200，按响应展示成功/失败明细；空 bundle/不支持 kind → 400（全局弹窗）。

const { Text } = Typography;

const Iac: React.FC = () => {
  const { t } = useTranslation();
  const [exporting, setExporting] = useState(false);
  const [importing, setImporting] = useState(false);
  const [bundle, setBundle] = useState('');
  const [result, setResult] = useState<OpsImportResult | null>(null);
  const [failedKeyword, setFailedKeyword] = useState('');

  const doExport = async () => {
    setExporting(true);
    try {
      const yaml = await exportOpsBundle();
      if (!yaml || !yaml.trim()) {
        message.warning(t('iac.exportEmpty'));
      } else {
        const blob = new Blob([yaml], { type: 'application/yaml;charset=utf-8' });
        const url = URL.createObjectURL(blob);
        const link = document.createElement('a');
        link.href = url;
        link.download = `higress-config-${dayjs().format('YYYYMMDD-HHmmss')}.yaml`;
        document.body.appendChild(link);
        link.click();
        document.body.removeChild(link);
        URL.revokeObjectURL(url);
        message.success(t('iac.exportSuccess'));
      }
    } catch (e) {
      // 错误已由 request 拦截器统一弹窗提示
    }
    setExporting(false);
  };

  // 读取上传文件为文本并填入 TextArea；return false 阻止 Upload 自身发起请求。
  const beforeUpload = (file: File) => {
    const reader = new FileReader();
    reader.onload = () => {
      setBundle(typeof reader.result === 'string' ? reader.result : '');
      setResult(null);
      setFailedKeyword('');
    };
    reader.onerror = () => message.error(t('iac.readFileError'));
    reader.readAsText(file);
    return false;
  };

  const doImport = async () => {
    if (!bundle.trim()) {
      message.warning(t('iac.emptyBundle'));
      return;
    }
    setImporting(true);
    try {
      const res = await importOpsBundle(bundle);
      const data: OpsImportResult = res || {};
      setResult(data);
      setFailedKeyword('');
      const failedCount = Array.isArray(data.failed) ? data.failed.length : 0;
      const successCount = typeof data.success === 'number' ? data.success : 0;
      const totalCount = typeof data.total === 'number' ? data.total : successCount + failedCount;
      if (failedCount === 0) {
        message.success(t('iac.importSuccess', { success: successCount, total: totalCount }));
      } else {
        message.warning(t('iac.importPartial', { success: successCount, total: totalCount, failed: failedCount }));
      }
    } catch (e) {
      // 错误已由 request 拦截器统一弹窗提示（如空 bundle/不支持 kind 的 400）
    }
    setImporting(false);
  };

  const failedList: OpsImportFailure[] = result && Array.isArray(result.failed) ? result.failed : [];
  const filteredFailedList = useMemo(() => {
    const kw = failedKeyword.trim().toLowerCase();
    if (!kw) return failedList;
    return failedList.filter((item) =>
      [item.kind, item.name, item.reason]
        .filter((v) => typeof v === 'string')
        .join(' ')
        .toLowerCase()
        .includes(kw),
    );
  }, [failedList, failedKeyword]);
  const successCount = result && typeof result.success === 'number' ? result.success : 0;
  const totalCount = result
    ? (typeof result.total === 'number' ? result.total : successCount + failedList.length)
    : 0;

  const failedColumns = [
    {
      title: t('iac.colKind'),
      dataIndex: 'kind',
      key: 'kind',
      width: 140,
      render: (v: string) => (v ? <Tag>{v}</Tag> : '-'),
    },
    {
      title: t('iac.colName'),
      dataIndex: 'name',
      key: 'name',
      width: 240,
      render: (v: string) => v || '-',
    },
    {
      title: t('iac.colReason'),
      dataIndex: 'reason',
      key: 'reason',
      render: (v: string) => v || '-',
    },
  ];

  return (
    <PageContainer>
      {/* 描述迁移：PageContainer content 被壳层隐藏，改内容顶部 12px 说明行（契约 §1.3.1） */}
      <div style={{ fontSize: 12, color: DESC_COLOR, lineHeight: 1.5, marginBottom: GAP }}>
        {t('iac.description')}
      </div>
      <Space direction="vertical" size={GAP} style={{ width: '100%' }}>
        <SectionCard title={t('iac.exportCard')}>
          <Alert type="info" showIcon style={{ marginBottom: GAP }} message={t('iac.exportDesc')} />
          {/* 导出/导入按钮统一右对齐保存栏（.hg-save-bar：顶部虚线 + 右对齐，§1.4） */}
          <div className="hg-save-bar">
            <Button type="primary" icon={<DownloadOutlined />} loading={exporting} onClick={doExport}>
              {t('iac.export')}
            </Button>
          </div>
        </SectionCard>

        <SectionCard title={t('iac.importCard')}>
          <Alert type="info" showIcon style={{ marginBottom: GAP }} message={t('iac.importDesc')} />
          {/* 区块间距统一 GAP（峰巢对齐 §3.21） */}
          <Space direction="vertical" size={GAP} style={{ width: '100%' }}>
            <Space wrap>
              <Upload accept=".yaml,.yml" maxCount={1} showUploadList={false} beforeUpload={beforeUpload}>
                <Button icon={<UploadOutlined />}>{t('iac.upload')}</Button>
              </Upload>
              <Text type="secondary">{t('iac.uploadHint')}</Text>
            </Space>
            <Input.TextArea
              rows={12}
              value={bundle}
              onChange={(e) => {
                setBundle(e.target.value);
                setResult(null);
                setFailedKeyword('');
              }}
              placeholder={t('iac.importPlaceholder')}
              style={{ fontFamily: 'monospace' }}
            />
            {/* 导入钮右对齐保存栏（.hg-save-bar：顶部虚线 + 右对齐，§1.4 配置页豁免） */}
            <div className="hg-save-bar">
              <Button type="primary" loading={importing} disabled={!bundle.trim()} onClick={doImport}>
                {t('iac.import')}
              </Button>
            </div>
          </Space>

          {result && (
            <div style={{ marginTop: GAP }}>
              <Alert
                type={failedList.length === 0 ? 'success' : 'warning'}
                showIcon
                message={
                  failedList.length === 0
                    ? t('iac.importSuccess', { success: successCount, total: totalCount })
                    : t('iac.importPartial', { success: successCount, total: totalCount, failed: failedList.length })
                }
              />
              {failedList.length > 0 && (
                <div style={{ marginTop: 12 }}>
                  <Text strong>{t('iac.failedTitle')}</Text>
                  {/* 峰巢形态：仅失败列表存在时渲染工具条，关键字搜索在左 */}
                  <ListToolbar
                    style={{ marginTop: 8 }}
                    search={(
                      <>
                        <Input
                          allowClear
                          aria-label="搜索失败明细"
                          placeholder="搜索类型 / 名称 / 原因"
                          value={failedKeyword}
                          onChange={(e) => setFailedKeyword(e.target.value)}
                          style={{ width: 240 }}
                        />
                        {failedKeyword.trim() ? (
                          <Text type="secondary">
                            匹配 {filteredFailedList.length} / {failedList.length} 条
                          </Text>
                        ) : null}
                      </>
                    )}
                  />
                  <FilterTable
                    size="middle"
                    rowKey={(r, idx) => `${r.kind || ''}-${r.name || ''}-${idx}`}
                    columns={failedColumns}
                    dataSource={filteredFailedList}
                    pagination={false}
                    locale={failedKeyword.trim() ? { emptyText: <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="没有匹配的失败明细" className="hg-empty-list" /> } : undefined}
                  />
                </div>
              )}
            </div>
          )}
        </SectionCard>

        <SectionCard title={t('iac.noteTitle')}>
          {/* 间距走刻度 4（弃 size=6 字面量，§1.2） */}
          <Space direction="vertical" size={4} style={{ width: '100%' }}>
            <Text>· {t('iac.note1')}</Text>
            <Text>· {t('iac.note2')}</Text>
            <Text>· {t('iac.note3')}</Text>
            <Text>· {t('iac.note4')}</Text>
          </Space>
        </SectionCard>
      </Space>
    </PageContainer>
  );
};

export default Iac;
