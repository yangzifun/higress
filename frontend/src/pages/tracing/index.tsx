import { NodeIndexOutlined, PercentageOutlined, ReloadOutlined } from '@ant-design/icons';
import { Alert, Button, Col, Form, InputNumber, Row, Space, Spin, Switch, Typography, message } from 'antd';
import React, { useCallback, useEffect, useState } from 'react';
import { PageContainer } from '@ant-design/pro-components';
import { useTranslation } from 'react-i18next';
import SectionCard from '@/components/SectionCard';
import ListToolbar from '@/components/ListToolbar';
import StatCard from '@/components/StatCard';
import { DESC_COLOR, GAP, GUTTER } from '@/components/tokens';
import { getTracingConfig, putTracingConfig, TracingConfig } from '@/services/observability';

const clampSampling = (v: any): number => {
  const n = Number(v);
  if (!Number.isFinite(n)) return 100;
  return Math.min(100, Math.max(0, n));
};

const Tracing: React.FC = () => {
  const { t } = useTranslation();
  const [enabled, setEnabled] = useState(false);
  const [sampling, setSampling] = useState(100);
  const [writable, setWritable] = useState(true);
  const [backendMsg, setBackendMsg] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [loaded, setLoaded] = useState(false);
  const [saving, setSaving] = useState(false);

  const applyConfig = useCallback((c: TracingConfig | null | undefined) => {
    if (!c) return;
    setEnabled(!!c.enabled);
    setSampling(clampSampling(c.sampling));
    // 旧后端未返回 writable 时默认可写
    setWritable(c.writable !== false);
    setBackendMsg(c.message || null);
  }, []);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const c = await getTracingConfig();
      applyConfig(c);
      setLoaded(true);
    } catch (e) { /* interceptor shows error */ }
    setLoading(false);
  }, [applyConfig]);

  useEffect(() => { load(); }, [load]);

  const save = async () => {
    setSaving(true);
    try {
      const c = await putTracingConfig({ enabled, sampling });
      applyConfig(c);
      if (c && c.writable === false) {
        message.warning(c.message || '当前链路追踪配置为只读，修改未保存');
      } else {
        message.success('链路追踪配置已保存');
      }
    } catch (e) { /* interceptor shows error */ }
    setSaving(false);
  };

  const readonly = !writable;

  return (
    <PageContainer title={t('menu.tracing')}>
      {/* 页面描述迁移为内容顶部 12px 说明行（顶栏已有标题，§1.3.1 / §3.3） */}
      <div style={{ fontSize: 12, color: DESC_COLOR, marginBottom: GAP, lineHeight: 1.5 }}>
        启用网关链路追踪并设置采样率，保存后下发至网关。
      </div>
      <Row gutter={GUTTER}>
        <Col xs={12} sm={8} lg={6}>
          <StatCard icon={<NodeIndexOutlined />} tone={enabled ? 'green' : 'red'} title="追踪状态" value={enabled ? '开启' : '关闭'} subnote="网关链路追踪开关" />
        </Col>
        <Col xs={12} sm={8} lg={6}>
          <StatCard icon={<PercentageOutlined />} tone="blue" title="采样率" value={`${sampling}%`} subnote={readonly ? '只读' : '0~100 百分比'} />
        </Col>
      </Row>

      {/* 刷新移 ListToolbar extra 右（配置卡之上，峰巢形态）；其余保持 */}
      <ListToolbar
        style={{ marginTop: GAP }}
        extra={<Button icon={<ReloadOutlined />} loading={loading} onClick={load}>刷新</Button>}
      />
      <SectionCard
        title="链路追踪配置"
      >
        <Spin spinning={loading}>
          <Space direction="vertical" size={GAP} style={{ width: '100%' }}>
            {readonly && (
              <Alert
                type="warning"
                showIcon
                message="当前链路追踪配置为只读"
                description={backendMsg || '后端未开放写入权限，仅可查看当前配置，控件已禁用。'}
              />
            )}
            {!loaded && !loading && (
              <Alert
                type="error"
                showIcon
                message="配置加载失败"
                description="无法获取链路追踪配置，请重试。"
                action={<Button onClick={load}>重试</Button>}
              />
            )}
            {/* 手排 span+控件改 Form(vertical)+Form.Item（§3.3）；仍由 useState 受控，业务逻辑不变 */}
            <Form layout="vertical" component={false}>
              <Form.Item label="启用链路追踪">
                <Switch checked={enabled} disabled={readonly || loading} onChange={setEnabled} />
              </Form.Item>
              <Form.Item label="采样率" style={{ marginBottom: 0 }}>
                <Space>
                  <InputNumber
                    min={0}
                    max={100}
                    step={1}
                    value={sampling}
                    disabled={readonly || loading}
                    onChange={(v) => setSampling(typeof v === 'number' && Number.isFinite(v) ? v : 0)}
                    addonAfter="%"
                    style={{ width: 160 }}
                  />
                  <Typography.Text type="secondary" style={{ fontSize: 12 }}>0~100 的百分比</Typography.Text>
                </Space>
              </Form.Item>
            </Form>
            <Alert type="info" showIcon message="采样率表示被记录请求的百分比：100 为全量采样，0 为不采样；生产环境建议按流量规模适当降低采样率以控制开销。" />
          </Space>
        </Spin>
        {/* 保存栏统一 .hg-save-bar：底部右对齐 + 顶部虚线（§1.4 配置页豁免） */}
        <div className="hg-save-bar">
          <Button type="primary" loading={saving} disabled={readonly || loading || !loaded} onClick={save}>保存</Button>
        </div>
      </SectionCard>
    </PageContainer>
  );
};

export default Tracing;
