/* eslint-disable */
// @ts-nocheck
import IconAction, { IconConfirmAction } from '@/components/IconAction';
import FilterTable from '@/components/FilterTable';
import SectionCard, { SubSection } from '@/components/SectionCard';
import { DRAWER_W, FILTER_PAD, GAP, GUTTER, MODAL_W } from '@/components/tokens';
import { Mode } from '@/interfaces/config';
import { ProxyServer, ProxyServerTypes, DEFAULT_CONNECT_TIMEOUT } from '@/interfaces/proxy-server';
import { getServiceSourceTypeConfig, ServiceProtocols, ServiceSource, ServiceSourceFormProps, ServiceSourceTypes  } from '@/interfaces/service-source';
import { addProxyServer, getProxyServers, deleteProxyServer as doDeleteProxyServer, updateProxyServer } from '@/services/proxy-server';
import { addServiceSource, deleteServiceSource, getServiceSources, updateServiceSource } from '@/services/service-source';
import store from '@/store';
import { isInternalResource } from '@/utils';
import { DeleteOutlined, EditOutlined, ExclamationCircleOutlined, PlusOutlined, RedoOutlined, SearchOutlined } from '@ant-design/icons';
import { PageContainer } from '@ant-design/pro-components';
import { useRequest } from 'ahooks';
import { Button, Col, Divider, Drawer, Empty, Form, Input, InputNumber, Modal, Row, Select, Space, Table, Tag, Typography } from 'antd';
import React, { useEffect, useRef, useState } from 'react';
import { Trans, useTranslation } from 'react-i18next';
import SourceForm from './components/SourceForm';

const { Option } = Select;
const { Text, Link } = Typography;

interface SourceFormRef {
  reset: () => void;
  handleSubmit: () => Promise<ServiceSourceFormProps>;
}

const SourceList: React.FC = () => {
  const { t } = useTranslation();
  const columns = [
    {
      title: t('serviceSource.columns.type'),
      dataIndex: 'type',
      key: 'type',
      render: (value) => {
        const type = ServiceSourceTypes[value];
        return (
          <Tag>{type ? (type.i18n ? t(type.name) : type.name) : value}</Tag>
        );
      },
    },
    {
      title: t('serviceSource.columns.name'),
      dataIndex: 'name',
      key: 'name',
      ellipsis: true,
    },
    {
      title: t('serviceSource.columns.domain'),
      dataIndex: 'domain',
      key: 'domain',
      render: (value) => {
        return value != null ? value : '-';
      },
    },
    {
      title: t('serviceSource.columns.port'),
      dataIndex: 'port',
      key: 'port',
      render: (value, record) => {
        return value != null ? value : '-';
      },
    },
    {
      title: t('serviceSource.columns.protocol'),
      dataIndex: 'protocol',
      key: 'protocol',
      render: (value, record) => {
        if (!value) {
          return '-';
        }
        const protocol = ServiceProtocols[value];
        return protocol ? protocol.name : value;
      },
    },
    {
      title: t('serviceSource.columns.proxyName'),
      dataIndex: 'proxyName',
      key: 'proxyName',
      render: (value, record) => {
        return value || <Text type="secondary">—</Text>;
      },
    },
    {
      title: t('serviceSource.columns.action'),
      dataIndex: 'action',
      key: 'action',
      width: 70,
      align: 'center',
      render: (_, record) => record.internal || record.builtIn ? null : (
        <Space size={4}>
          <IconAction icon={<EditOutlined />} tip={t('misc.edit')} onClick={() => onEditDrawer(record)} />
          <IconAction icon={<DeleteOutlined />} tip={t('misc.delete')} danger onClick={() => onShowModal(record)} />
        </Space>
      ),
    },
  ];

  const proxyServerColumns = [
    {
      title: t('serviceSource.proxyServerModal.name'),
      dataIndex: 'name',
      key: 'name',
      ellipsis: true,
    },
    {
      title: t('serviceSource.proxyServerModal.server'),
      key: 'server',
      render: (_, record) => `${record.serverAddress}:${record.serverPort}`,
    },
    {
      title: t('serviceSource.columns.action'),
      dataIndex: 'action',
      key: 'action',
      width: 70,
      align: 'center',
      render: (_, record) => record.internal || record.builtIn ? null : (
        <Space size={4}>
          <IconAction icon={<EditOutlined />} tip={t('misc.edit')} onClick={() => editProxyServer(record)} />
          <IconConfirmAction
            icon={<DeleteOutlined />}
            tip={t('misc.delete')}
            confirmTitle={t('serviceSource.proxyServerModal.deleteConfirmation')}
            onConfirm={() => {
              deleteProxyServer(record.name);
            }}
          />
        </Space>
      ),
    },
  ];

  // 页面级 vport（自定义端口映射）编辑：defaultValue + vportServices name/value 增删。
  // SourceForm 内部已有一套 vport 编辑（提交 servicesVport），此处编辑被触碰后优先生效，
  // 未触碰时沿用 SourceForm 输出并规范化为 interfaces 的 vportServices 结构。
  const [vportForm] = Form.useForm();
  const [vportTouched, setVportTouched] = useState(false);
  const formRef = useRef<SourceFormRef>(null);
  const [dataSource, setDataSource] = useState<ServiceSource[]>([]);
  const [keyword, setKeyword] = useState('');
  const [currentServiceSource, setCurrentServiceSource] = useState<ServiceSource>({} as ServiceSource);
  const [openDrawer, setOpenDrawer] = useState(false);
  const [openModal, setOpenModal] = useState(false);
  const [confirmLoading, setConfirmLoading] = useState(false);
  // Drawer 保存 loading（与 domain/tls/consumer 各页一致）
  const [drawerSubmitting, setDrawerSubmitting] = useState(false);
  const [mode, setMode] = useState<string>(Mode.K8S);

  const [proxyServers, setProxyServers] = useState<ProxyServer[]>([]);
  const [changesMadeInProxyServerModal, setChangesMadeInProxyServerModal] = useState(false);
  const [proxyServerModalVisible, setProxyServerModalVisible] = useState(false);
  const [currentProxyServer, setCurrentProxyServer] = useState<ProxyServer | null>(null);
  const [savingProxyServer, setSavingProxyServer] = useState(false);
  const [proxyServerForm] = Form.useForm();

  const { loading, run, refresh } = useRequest(getServiceSources, {
    manual: true,
    onSuccess: (result, params) => {
      const sources = (result || []) as ServiceSource[];
      if (mode === Mode.K8S) {
        sources.push({
          name: 'default',
          type: 'Kubernetes',
          builtIn: true,
        });
      }
      sources.forEach(i => {
        i.key || (i.key = i.name + '_' + i.type);
        i.internal = isInternalResource(i.name);
      });
      sources.sort((i1, i2) => {
        if (i1.internal !== i2.internal) {
          return i1.internal ? 1 : -1
        }
        return i1.name.localeCompare(i2.name);
      })
      setDataSource(sources);
    },
  });
  const { loading: loadingProxyServers, refresh: reloadProxyServers, refreshAsync: reloadProxyServersAsync } = useRequest(getProxyServers, {
    manual: true,
    onSuccess: (result, params) => {
      const servers = (result || []) as ProxyServer[];
      servers.forEach(i => i.key || (i.key = i.name));
      servers.sort((i1, i2) => {
        return i1.name.localeCompare(i2.name);
      });
      setProxyServers(servers);
    },
  });

  const [configModel] = store.useModel('config');
  useEffect(() => {
    const properties = configModel ? configModel.properties : {};
    setMode(properties.mode || Mode.K8S);
    run({});
  }, [configModel]);

  // 规范化 vport 列表：兼容 interfaces vportServices、后端 REST servicesVport 与历史 services（单键对象数组）
  const normalizeVportRows = (vport: any): Array<{ name: string; value: number }> => {
    if (!vport) {
      return [];
    }
    const raw = vport.vportServices || vport.servicesVport || vport.services || [];
    if (!Array.isArray(raw)) {
      return [];
    }
    return raw
      .map((item) => {
        if (item && typeof item === 'object' && 'name' in item && 'value' in item) {
          return { name: String(item.name), value: Number(item.value) };
        }
        if (item && typeof item === 'object' && Object.keys(item).length === 1) {
          const [name, port] = Object.entries(item)[0];
          return { name, value: Number(port) };
        }
        return null;
      })
      .filter((item) => item && item.name && Number.isFinite(item.value));
  };

  const initVportForm = (source: ServiceSource | null) => {
    vportForm.resetFields();
    setVportTouched(false);
    const vport = (source && source.vport) || {};
    const defaultValue = vport.defaultValue != null ? vport.defaultValue : vport.default;
    vportForm.setFieldsValue({
      defaultValue: defaultValue != null ? Number(defaultValue) : undefined,
      vportServices: normalizeVportRows(vport),
    });
  };

  // Drawer 内容挂载后再初始化/回填 vport 表单，避免操作未连接的 form 实例
  useEffect(() => {
    if (openDrawer) {
      initVportForm(currentServiceSource);
    }
  }, [openDrawer, currentServiceSource]);

  const onEditDrawer = (domain: ServiceSource) => {
    // 编辑回填：static/dns 的 protocol 为空时按 http 兜底（与创建默认一致）；
    // 用浅拷贝承载归一化结果，避免 SourceForm 内部 resetFields 回写污染列表记录。
    const protocolApplicable = domain.type === ServiceSourceTypes.static.key || domain.type === ServiceSourceTypes.dns.key;
    const source = protocolApplicable && !domain.protocol
      ? { ...domain, protocol: ServiceProtocols.http.key }
      : domain;
    setCurrentServiceSource(source);
    setOpenDrawer(true);
  };

  const onShowDrawer = () => {
    setOpenDrawer(true);
    setCurrentServiceSource(null);
  };

  const handleDrawerOK = async () => {
    setDrawerSubmitting(true);
    try {
      const values: ServiceSourceFormProps = formRef.current ? await formRef.current.handleSubmit() : {} as ServiceSourceFormProps;

      // vport 提交：按 interfaces 结构 { defaultValue, vportServices: [{ name, value }] } 组装；
      // 后端 SDK VPort 经 Jackson 实际绑定 servicesVport（@SerializedName 仅作用于 CRD YAML），
      // 故同时携带 servicesVport 兼容键，保证服务级映射真实生效。
      const vportTypeConfig = getServiceSourceTypeConfig(values.type);
      if (vportTypeConfig && vportTypeConfig.customVportSupported) {
        let vportPayload: { defaultValue?: number; vportServices?: Array<{ name: string; value: number }> } | null = null;
        if (vportTouched) {
          // 页面级编辑被触碰：以页面级表单为准
          const vportValues = await vportForm.validateFields();
          const rows = (vportValues.vportServices || [])
            .filter((r) => r && r.name && r.value != null)
            .map((r) => ({ name: String(r.name).trim(), value: Number(r.value) }));
          const dv = vportValues.defaultValue != null ? Number(vportValues.defaultValue) : null;
          if (dv != null || rows.length > 0) {
            vportPayload = {};
            if (dv != null) {
              vportPayload.defaultValue = dv;
            }
            if (rows.length > 0) {
              vportPayload.vportServices = rows;
            }
          }
        } else if (values.vport) {
          // 未触碰页面级编辑：沿用 SourceForm 输出并规范化
          const rows = normalizeVportRows(values.vport);
          const dv = values.vport.defaultValue != null ? Number(values.vport.defaultValue) : null;
          if (dv != null || rows.length > 0) {
            vportPayload = {};
            if (dv != null) {
              vportPayload.defaultValue = dv;
            }
            if (rows.length > 0) {
              vportPayload.vportServices = rows;
            }
          }
        }
        if (vportPayload) {
          values.vport = {
            ...vportPayload,
            ...(vportPayload.vportServices ? { servicesVport: vportPayload.vportServices } : {}),
          } as ServiceSourceFormProps['vport'];
        } else if (vportTouched) {
          // 用户在页面级编辑中清空了全部映射
          delete values.vport;
        }
      } else {
        // 不支持自定义端口映射的类型不下发 vport
        delete values.vport;
      }

      // 回源协议兜底：static/dns 未指定（空）时按 http 下发，保证 protocol 恒为具体值随 values 传给后端
      if (values.type === ServiceSourceTypes.static.key || values.type === ServiceSourceTypes.dns.key) {
        if (!values.protocol) {
          values.protocol = ServiceProtocols.http.key;
        }
      }

      if (currentServiceSource) {
        await updateServiceSource({ version: currentServiceSource.version, ...values } as ServiceSource);
      } else {
        await addServiceSource(values as ServiceSource);
      }

      setOpenDrawer(false);
      formRef.current && formRef.current.reset();
      refresh();
    } catch (errInfo) {
      console.log('Save failed: ', errInfo);
    } finally {
      setDrawerSubmitting(false);
    }
  };

  const handleDrawerCancel = () => {
    setOpenDrawer(false);
    formRef.current && formRef.current.reset();
    setCurrentServiceSource(null);
    initVportForm(null);
  };

  const onShowModal = (domain: ServiceSource) => {
    setCurrentServiceSource(domain);
    setOpenModal(true);
  };

  const handleModalOk = async () => {
    setConfirmLoading(true);
    await deleteServiceSource(currentServiceSource.name);
    setConfirmLoading(false);
    setOpenModal(false);
    setCurrentServiceSource(null);
    // 重新刷新
    refresh();
  };

  const handleModalCancel = () => {
    setOpenModal(false);
    setCurrentServiceSource(null);
  };

  const openProxyServerModal = () => {
    setCurrentProxyServer(null);
    setChangesMadeInProxyServerModal(false);
    reloadProxyServersAsync().then(() => {
      setProxyServerModalVisible(true);
    });
  };

  const closeProxyServerModal = () => {
    setCurrentProxyServer(null);
    setProxyServerModalVisible(false);
    if (changesMadeInProxyServerModal) {
      refresh();
      setChangesMadeInProxyServerModal(false);
    }
  };

  const createProxyServer = () => {
    initProxyServerForm(null);
  };

  const editProxyServer = (proxyServer: ProxyServer) => {
    initProxyServerForm(proxyServer);
  };

  const deleteProxyServer = (name: string) => {
    if (!name) {
      return;
    }
    doDeleteProxyServer(name).then(() => {
      reloadProxyServers();
      setChangesMadeInProxyServerModal(true);
    });
  };

  const initProxyServerForm = (proxyServer: ProxyServer) => {
    if (!proxyServer) {
      proxyServer = {} as ProxyServer;
      proxyServer.new = true;
    }
    setCurrentProxyServer(proxyServer);
    proxyServerForm.resetFields();
    const values = { ...proxyServer };
    values.type = values.type || ProxyServerTypes.http.key;
    values.connectTimeout = values.connectTimeout || DEFAULT_CONNECT_TIMEOUT;
    proxyServerForm.setFieldsValue(values);
  };

  const saveProxyServer = async () => {
    const values = await proxyServerForm.validateFields();
    setSavingProxyServer(true);
    try {
      if (currentProxyServer && currentProxyServer.new) {
        await addProxyServer(values as ProxyServer);
      } else {
        await updateProxyServer({ version: currentProxyServer.version, ...values } as ProxyServer);
      }
      setChangesMadeInProxyServerModal(true)
      reloadProxyServers();
      finishProxyServerEditing();
    } finally {
      setSavingProxyServer(false);
    }
  };

  const finishProxyServerEditing = () => {
    setCurrentProxyServer(null);
    setChangesMadeInProxyServerModal(true);
  };

  const filteredDataSource = React.useMemo(() => {
    return dataSource.filter((item) => {
      if (keyword && !(item.name || '').toLowerCase().includes(keyword.toLowerCase())) {
        return false;
      }
      return true;
    });
  }, [dataSource, keyword]);

  return (
    <PageContainer>
      {/* 删除局部实色表头覆盖：表头半透明/行 hover 由全局主题 token 统一（峰巢对齐 §3.12） */}
        <SectionCard
          title={t('menu.serviceSources')}
          extra={
            <Space wrap size={8}>
              <Button
                type="primary"
                onClick={onShowDrawer}
              >
                {t('serviceSource.createServiceSource')}
              </Button>
              <Button
                onClick={openProxyServerModal}
                disabled={loadingProxyServers}
              >
                {t('serviceSource.manageProxyServers')}
              </Button>
              <Button
                shape="circle"
                icon={<RedoOutlined />}
                onClick={refresh}
                aria-label={t('misc.refresh', '刷新')}
                title={t('misc.refresh', '刷新')}
              />
            </Space>
          }
        >
          <FilterTable
            loading={loading}
            dataSource={filteredDataSource}
            columns={columns}
            size="middle"
            pagination={false}
            locale={{ emptyText: <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="暂无服务来源" className="hg-empty-list" /> }}
            filterBar={(
              <Space wrap size={8} style={{ padding: `${FILTER_PAD}px 0` }}>
                <Input
                  placeholder={t('serviceSource.columns.name')}
                  aria-label={t('serviceSource.columns.name')}
                  value={keyword}
                  onChange={(e) => setKeyword(e.target.value)}
                  allowClear
                  prefix={<SearchOutlined />}
                  style={{ width: 240 }}
                />
              </Space>
            )}
          />
        </SectionCard>
      <Drawer
        title={t(currentServiceSource ? "serviceSource.editServiceSource" : "serviceSource.createServiceSource")}
        placement="right"
        width={DRAWER_W.complex}
        onClose={handleDrawerCancel}
        open={openDrawer}
        footer={
          <div style={{ display: 'flex', justifyContent: 'flex-end' }}>
            <Space>
              <Button onClick={handleDrawerCancel}>{t('misc.cancel')}</Button>
              <Button type="primary" loading={drawerSubmitting} onClick={handleDrawerOK}>
                {t('misc.confirm')}
              </Button>
            </Space>
          </div>
        }
      >
        <SourceForm ref={formRef} value={currentServiceSource} />
        {(!currentServiceSource || (getServiceSourceTypeConfig(currentServiceSource.type) || {}).customVportSupported) && (
          <>
            {/* 卡内/抽屉内分区一律虚线（契约 §1.3.5） */}
            <Divider dashed style={{ margin: '8px 0 12px' }} />
            <div style={{ marginBottom: 4 }}>
              <Text strong>自定义端口映射（vport）</Text>
            </div>
            <div style={{ marginBottom: 12 }}>
              {/* 描述统一 12px（契约 §1.2） */}
              <Text type="secondary" style={{ fontSize: 12 }}>
                默认端口（defaultValue）+ 按服务名的端口映射（vportServices），仅 Nacos 1.x/2.x/3.x 与 Eureka 类型生效；此处的修改在保存时优先于上方表单中的端口映射配置。
              </Text>
            </div>
            <Form form={vportForm} layout="vertical" onValuesChange={() => setVportTouched(true)}>
              <Form.Item
                label="默认端口（defaultValue）"
                name="defaultValue"
                tooltip="服务未单独配置映射端口时使用的默认端口，1-65535，选填"
              >
                <InputNumber min={1} max={65535} precision={0} placeholder="选填，如 8080" style={{ width: 200 }} />
              </Form.Item>
              <Form.List name="vportServices">
                {(fields, { add, remove }) => (
                  <>
                    {fields.map(({ key, name, ...restField }) => (
                      <Space key={key} align="baseline" style={{ display: 'flex', marginBottom: 8 }}>
                        <Form.Item
                          {...restField}
                          name={[name, 'name']}
                          rules={[
                            { required: true, message: '请输入服务名' },
                            {
                              validator: (_, val) => {
                                if (!val) {
                                  return Promise.resolve();
                                }
                                const rows = vportForm.getFieldValue('vportServices') || [];
                                const dup = rows.some((r, idx) => r && r.name === val && idx !== name);
                                return dup ? Promise.reject(new Error('服务名不能重复')) : Promise.resolve();
                              },
                            },
                          ]}
                          style={{ marginBottom: 0 }}
                        >
                          <Input placeholder="服务名" style={{ width: 260 }} />
                        </Form.Item>
                        <Form.Item
                          {...restField}
                          name={[name, 'value']}
                          rules={[{ required: true, message: '请输入端口（1-65535）' }]}
                          style={{ marginBottom: 0 }}
                        >
                          <InputNumber min={1} max={65535} precision={0} placeholder="端口" style={{ width: 140 }} />
                        </Form.Item>
                        {/* 表单行删除统一 IconAction（Tooltip + aria 内置，契约 §1.3.4） */}
                        <IconAction icon={<DeleteOutlined />} tip="删除端口映射" danger onClick={() => remove(name)} />
                      </Space>
                    ))}
                    <Form.Item>
                      <Button type="dashed" onClick={() => add()} block icon={<PlusOutlined />}>
                        添加端口映射
                      </Button>
                    </Form.Item>
                  </>
                )}
              </Form.List>
            </Form>
          </>
        )}
      </Drawer>
      <Modal
        title={<div><ExclamationCircleOutlined style={{ color: 'var(--hg-warning)', marginRight: 8 }} />{t('misc.delete')}</div>}
        open={openModal}
        onOk={handleModalOk}
        confirmLoading={confirmLoading}
        onCancel={handleModalCancel}
        width={MODAL_W.form}
        cancelText={t('misc.cancel')}
        okText={t('misc.confirm')}
      >
        <p>
          <Trans t={t} i18nKey="serviceSource.deleteConfirmation">
            确定删除 <span style={{ color: 'var(--hg-info)' }}>{{ currentServiceSourceName: (currentServiceSource && currentServiceSource.name) || '' }}</span> 吗？
          </Trans>
        </p>
      </Modal>
      <Modal
        title={t("serviceSource.manageProxyServers")}
        open={proxyServerModalVisible}
        onOk={closeProxyServerModal}
        onCancel={closeProxyServerModal}
        width={MODAL_W.complex}
        footer={null}
      >
        <div
          style={{
            // 浮层表面色走主题变量（弃 #fff，深色适配）
            background: 'var(--hg-card-bg)',
            marginBottom: GAP,
          }}
        >
          {/* Row gutter 统一 GUTTER；Col 补响应式断点（契约 §1.3.11） */}
          <Row gutter={GUTTER}>
            <Col xs={24} md={12}>
              <Button
                type="primary"
                onClick={createProxyServer}
              >
                {t('serviceSource.proxyServerModal.createProxyServer')}
              </Button>
            </Col>
          </Row>
        </div>
        <Table
          dataSource={proxyServers}
          columns={proxyServerColumns}
          size="middle"
          locale={{ emptyText: <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="暂无代理服务器" className="hg-empty-list" /> }}
          pagination={true}
        />
        {
          currentProxyServer && (
            // 单 tab Tabs 改 SubSection 透明节区（峰巢对齐 §3.12，禁止无意义单页签）
            <SubSection
              title={t(currentProxyServer.new ? 'serviceSource.proxyServerModal.createProxyServer' : 'serviceSource.proxyServerModal.editProxyServer')}
            >
                    <Form
                      form={proxyServerForm}
                      layout="vertical"
                    >
                      <Form.Item
                        label={t('serviceSource.proxyServerModal.name')}
                        name="name"
                        rules={[
                          {
                            required: true,
                            pattern: /^[a-z][a-z0-9-_\.]{0,62}$/,
                            message: t('serviceSource.proxyServerModal.nameRequired') || '',
                          },
                        ]}
                      >
                        <Input
                          allowClear={true}
                          disabled={!currentProxyServer.new}
                          maxLength={63}
                          placeholder={t('serviceSource.proxyServerModal.namePlaceholder') || ''}
                        />
                      </Form.Item>
                      <Form.Item
                        label={t('serviceSource.proxyServerModal.type')}
                        required
                        name="type"
                      >
                        <Select
                          allowClear
                        >
                          {
                            // eslint-disable-next-line @iceworks/best-practices/recommend-polyfill
                            Object.entries(ProxyServerTypes).map(([k, v]) =>
                              v.enabled && (<Option key={v.key} value={v.key}>{v.i18n ? t(v.name) : v.name}</Option>))
                          }
                        </Select>
                      </Form.Item>
                      <Form.Item
                        label={t('serviceSource.proxyServerModal.serverAddress')}
                        required
                        name="serverAddress"
                        rules={[
                          {
                            required: true,
                            pattern: /^(?:(?:[a-zA-Z0-9-]+\.)+[a-zA-Z]{2,}|(?:\d{1,3}\.){3}\d{1,3})$/,
                            message: t('serviceSource.proxyServerModal.serverAddressRequired') || '',
                          },
                        ]}
                      >
                        <Input
                          allowClear
                          maxLength="256"
                        />
                      </Form.Item>
                      <Form.Item
                        label={t('serviceSource.proxyServerModal.serverPort')}
                        name="serverPort"
                        rules={[
                          {
                            required: true,
                            message: t('serviceSource.proxyServerModal.serverPortRequired') || '',
                          },
                        ]}
                      >
                        <InputNumber min={1} max={65535} />
                      </Form.Item>
                      <Form.Item
                        label={t('serviceSource.proxyServerModal.connectTimeout')}
                        name="connectTimeout"
                        rules={[
                          {
                            required: true,
                            message: t('serviceSource.proxyServerModal.connectTimeoutRequired') || '',
                          },
                        ]}
                      >
                        <InputNumber min={1} max={65535} addonAfter="ms" defaultValue={5000} />
                      </Form.Item>
                      <Form.Item>
                        <Space>
                          {/* 保存补 loading（savingProxyServer 已有状态，此前未接按钮） */}
                          <Button type="primary" loading={savingProxyServer} onClick={() => saveProxyServer()}>{t('misc.save')}</Button>
                          <Button onClick={() => finishProxyServerEditing()}>{t('misc.cancel')}</Button>
                        </Space>
                      </Form.Item>
                    </Form>
            </SubSection>
          )
        }
      </Modal>
    </PageContainer>
  );
};

export default SourceList;
