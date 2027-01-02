/* eslint-disable */
// @ts-nocheck
import IconAction from '@/components/IconAction';
import SectionCard from '@/components/SectionCard';
import { DRAWER_W, FILTER_PAD, MODAL_W } from '@/components/tokens';
import FilterTable from '@/components/FilterTable';
import { DEFAULT_DOMAIN, Domain, DomainResponse, EnableHttpsValue, Protocol } from '@/interfaces/domain';
import {
  addGatewayDomain,
  deleteGatewayDomain,
  getGatewayDomains,
  updateGatewayDomain,
  getWasmPlugins,
  getDomainPluginInstances
} from '@/services';
import { DeleteOutlined, EditOutlined, ExclamationCircleOutlined, RedoOutlined, SearchOutlined, SettingOutlined } from '@ant-design/icons';
import { PageContainer } from '@ant-design/pro-components';
import { useRequest } from 'ahooks';
import { Button, Drawer, Empty, Input, message, Modal, Select, Space, Table, Tag, Typography } from 'antd';
import React, { useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation, Trans } from 'react-i18next';
import DomainForm from './components/DomainForm';
import { history } from 'ice';
import { getI18nValue } from "@/pages/plugin/utils";
import i18n from '@/i18n';
import { WasmPluginData } from "@/interfaces/wasm-plugin";

interface DomainFormProps {
  name: string;
  protocol?: string;
  listeners?: string[];
  certIdentifier?: string;
  mustHttps?: any[];
}

const DomainList: React.FC = () => {
  const { t } = useTranslation();

  const columns = [
    {
      title: t('domain.columns.name'),
      dataIndex: 'name',
      key: 'name',
      ellipsis: true,
      render: (_, record) => {
        return record.name === DEFAULT_DOMAIN ? t('domain.defaultDomain') : record.name;
      },
    },
    {
      title: t('domain.columns.protocol'),
      dataIndex: 'protocol',
      key: 'protocol',
      width: 100,
      render: (value) => (value ? (
        <Tag color={value === Protocol.https ? 'green' : 'default'}>{value}</Tag>
      ) : '-'),
    },
    {
      title: t('domain.columns.certificate'),
      dataIndex: 'certIdentifier',
      key: 'certIdentifier',
      width: 280,
      render: (value) => (value ? (
        <Typography.Text ellipsis={{ tooltip: value }} copyable={{ text: value }}>
          {value}
        </Typography.Text>
      ) : '-'),
    },
    {
      title: t('misc.actions'),
      dataIndex: 'action',
      key: 'action',
      width: 100,
      align: 'center',
      render: (_, record) => {
        const isDefaultDomain = record.name === DEFAULT_DOMAIN;
        return (
          <Space size={4}>
            {isDefaultDomain || (<IconAction icon={<SettingOutlined />} tip={t('misc.strategy')} onClick={() => onEditConfig(record)} />)}
            <IconAction icon={<EditOutlined />} tip={t('misc.edit')} onClick={() => onEditDrawer(record)} />
            {isDefaultDomain || (<IconAction icon={<DeleteOutlined />} tip={t('misc.delete')} danger onClick={() => onShowModal(record)} />)}
          </Space>
        )
      },
    },
  ];

  const formRef = useRef(null);
  const [dataSource, setDataSource] = useState<Domain[]>([]);
  // 列表筛选：仅影响表格展示行，原始 dataSource 与默认域名/展开/编辑/删除/策略逻辑保持不变。
  const [keyword, setKeyword] = useState('');
  const [protocolFilter, setProtocolFilter] = useState('');
  const [currentDomain, setCurrentDomain] = useState<Domain | null>();
  const [openDrawer, setOpenDrawer] = useState(false);
  const [openModal, setOpenModal] = useState(false);
  const [confirmLoading, setConfirmLoading] = useState(false);
  // Drawer 保存 loading（峰巢对齐 §3.8：OK 补 loading）
  const [drawerSubmitting, setDrawerSubmitting] = useState(false);
  const [pluginData, setPluginsData] = useState<Record<string, WasmPluginData[]>>({});
  const [expandedKeys, setExpandedKeys] = useState<string[]>([]);
  const [pluginInfoList, setPluginInfoList] = useState<WasmPluginData[]>([]);
  const { loading: wasmLoading, run: loadWasmPlugins } = useRequest(() => {
    return getWasmPlugins(i18n.language)
  }, {
    manual: true,
    onSuccess: (result = []) => {
      let plugins = result || [];
      setPluginInfoList(plugins);
    },
  });

  const getDomainList = async (factor): Promise<DomainResponse> => getGatewayDomains(factor);
  const { loading, run, refresh } = useRequest(getDomainList, {
    manual: true,
    onSuccess: (result: Domain[], params) => {
      const _dataSource = result || [];

      const defaultDomain: Domain = {
        id: DEFAULT_DOMAIN,
        name: DEFAULT_DOMAIN,
        enableHttps: EnableHttpsValue.off,
      };
      for (let i = 0; i < _dataSource.length; ++i) {
        if (_dataSource[i].name === DEFAULT_DOMAIN) {
          Object.assign(defaultDomain, _dataSource[i]);
          _dataSource.splice(i, 1);
          break;
        }
      }
      _dataSource.splice(0, 0, defaultDomain);

      _dataSource.forEach((i) => {
        i.key || (i.key = i.id || i.name);
        i.mustHttps = [];
        i.listeners = i.enableHttps === EnableHttpsValue.off ? [Protocol.http]
          : i.enableHttps === EnableHttpsValue.force ? [Protocol.https]
          : [Protocol.http, Protocol.https];
        switch (i.enableHttps) {
          case EnableHttpsValue.off:
            i.protocol = Protocol.http;
            break;
          case EnableHttpsValue.on:
            i.protocol = Protocol.https;
            break;
          case EnableHttpsValue.force:
            i.protocol = Protocol.https;
            i.mustHttps = [true];
            break;
        }
      });
      setDataSource(_dataSource);
    },
  });

  useEffect(() => {
    run({});
    loadWasmPlugins();
  }, []);

  // 关键字匹配域名 name / 证书 certIdentifier；协议 Select 的值为 http/https，record.protocol 为大写 HTTP/HTTPS，统一小写比较。
  const filteredDataSource = useMemo(() => {
    const kw = keyword.trim().toLowerCase();
    return dataSource.filter((record) => {
      if (protocolFilter && String(record.protocol || '').toLowerCase() !== protocolFilter) {
        return false;
      }
      if (!kw) {
        return true;
      }
      const name = String(record.name || '').toLowerCase();
      const certIdentifier = String(record.certIdentifier || '').toLowerCase();
      return name.includes(kw) || certIdentifier.includes(kw);
    });
  }, [dataSource, keyword, protocolFilter]);

  i18n.on('languageChanged', () => {
    loadWasmPlugins();
  });

  const onEditConfig = (domain) => {
    history?.push(`/domain/config?name=${domain.name}&type=domain`);
  };

  const onEditDrawer = (domain: Domain) => {
    setCurrentDomain(domain);
    setOpenDrawer(true);
  };

  const onShowDrawer = () => {
    setOpenDrawer(true);
    setCurrentDomain(null);
  };

  const onShowStrategyList = async (record: Domain, expanded: boolean) => {
    if (expanded) {
      try {
        const plugins = await getDomainPluginInstances(record.name);
        const pluginInfos = plugins.map((plugin: { pluginName: string; description: string; }) => {
          const isMatchingInfo = (info: WasmPluginData) => info.name === plugin.pluginName;
          const pluginInfo = pluginInfoList.find(isMatchingInfo);
          const title = pluginInfo?.title ?? plugin.pluginName ?? '';
          const description = pluginInfo?.description ?? plugin.description ?? '';
          return {
            ...plugin,
            title,
            description,
          };
        })
        setPluginsData((prev) => ({
          ...prev,
          [record.name]: pluginInfos,
        }));
        if (plugins.some((plugin: { enabled: boolean; }) => plugin.enabled)) {
          setExpandedKeys((prev) => [...prev, record.name]);
        }
      } catch (error) {
        message.error('Failed to fetch strategies, error:', error);
        setExpandedKeys((prev) => prev.filter((key) => key !== record.name));
      }
    } else {
      setExpandedKeys((prev) =>
        prev.filter((key) => key !== record.name));
    }
  };

  const handleDrawerOK = async () => {
    setDrawerSubmitting(true);
    try {
      const values: DomainFormProps = formRef.current && (await formRef.current.handleSubmit());
      const { name, certIdentifier } = values;
      const data = { name: name || currentDomain?.name };
      let enableHttps = EnableHttpsValue.off;
      const ls: string[] = values.listeners || [];
      const hasHttps = ls.includes(Protocol.https);
      const hasHttp = ls.includes(Protocol.http);
      if (hasHttps) {
        if (values.certIdentifier) {
          Object.assign(data, { certIdentifier });
        }
        enableHttps = hasHttp ? EnableHttpsValue.on : EnableHttpsValue.force;
      }
      Object.assign(data, { enableHttps });
      if (currentDomain?.version) {
        await updateGatewayDomain({ version: currentDomain.version, ...data } as Domain);
      } else {
        await addGatewayDomain(data as Domain);
      }
      setOpenDrawer(false);
      refresh();
    } catch (errInfo) {
      console.log('Save failed:', errInfo);
    } finally {
      setDrawerSubmitting(false);
    }
  };

  const handleDrawerCancel = () => {
    setOpenDrawer(false);
    setCurrentDomain(null);
  };

  const onShowModal = (domain: Domain) => {
    setCurrentDomain(domain);
    setOpenModal(true);
  };

  const handleModalOk = async () => {
    if (!currentDomain) {
      return;
    }
    setConfirmLoading(true);
    await deleteGatewayDomain(currentDomain.name);
    setConfirmLoading(false);
    setOpenModal(false);
    refresh();
  };

  const handleModalCancel = () => {
    setOpenModal(false);
    setCurrentDomain(null);
  };

  return (
    <PageContainer>
      {/* 删除局部实色表头覆盖：表头半透明/行 hover 由全局主题 token 统一（峰巢对齐 §3.8） */}
        <SectionCard
          title={t('menu.domainManagement')}
          extra={
            <Space>
              <Button type="primary" onClick={onShowDrawer}>
                {t('domain.createDomain')}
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
            pagination={false}
            size="middle"
            locale={{ emptyText: <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="暂无域名" className="hg-empty-list" /> }}
            filterBar={(
              <Space wrap size={8} style={{ padding: `${FILTER_PAD}px 0` }}>
                <Input
                  allowClear
                  prefix={<SearchOutlined />}
                  placeholder="搜索域名 / 证书"
                  aria-label="搜索域名 / 证书"
                  value={keyword}
                  onChange={(e) => setKeyword(e.target.value)}
                  style={{ width: 220 }}
                />
                <Space size={6}>
                  <Typography.Text type="secondary" style={{ fontSize: 13 }}>协议</Typography.Text>
                  <Select
                    aria-label="协议筛选"
                    value={protocolFilter}
                    onChange={(value) => setProtocolFilter(value || '')}
                    options={[
                      { value: '', label: '全部' },
                      { value: 'http', label: 'HTTP' },
                      { value: 'https', label: 'HTTPS' },
                    ]}
                    style={{ width: 110 }}
                  />
                </Space>
              </Space>
            )}
            expandable={{
              expandedRowKeys: expandedKeys,
              onExpand: async (expanded, record) => {
                if (expanded) {
                  setExpandedKeys([...expandedKeys, record.name]);
                } else {
                  setExpandedKeys(expandedKeys.filter(key => key !== record.name));
                }
                await onShowStrategyList(record, expanded);
              },
              rowExpandable: (record) => {
                return record.name !== DEFAULT_DOMAIN;
              },
              expandedRowRender: (record) => {
                const plugins = (pluginData[record.name] || []).filter(plugin => plugin.enabled);
                return (
                  <Table
                    dataSource={plugins}
                    size="middle"
                    columns={[
                      {
                        title: t('plugins.title'),
                        render: (_, plugin) => {
                          return getI18nValue(plugin, 'title');
                        },
                        key: 'title'
                      },
                      {
                        title: t('plugins.description'),
                        render: (_, plugin) => {
                          return getI18nValue(plugin, 'description');
                        },
                        key: 'description'
                      },
                    ]}
                    pagination={false}
                    rowKey={(plugin) => `${plugin.name}`}
                    locale={{ emptyText: <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="暂无策略" className="hg-empty-list" /> }}
                  />
                );
              },
            }}
          />
        </SectionCard>
      <Modal
        title={
          <div>
            {/* 删除确认图标/名称色走语义变量（峰巢对齐 §3.8） */}
            <ExclamationCircleOutlined style={{ color: 'var(--hg-warning)', marginRight: 8 }} />
            {t('misc.delete')}
          </div>
        }
        open={openModal}
        onOk={handleModalOk}
        confirmLoading={confirmLoading}
        onCancel={handleModalCancel}
        width={MODAL_W.form}
        cancelText={t('misc.cancel')}
        okText={t('misc.confirm')}
      >
        <p>
          <Trans t={t} i18nKey="domain.deleteConfirmation">
            确定删除
            <span style={{ color: 'var(--hg-info)' }}>
              {{ currentDomainName: (currentDomain && currentDomain.name) || '' }}
            </span>
            吗？
          </Trans>
        </p>
      </Modal>
      <Drawer
        title={t(currentDomain ? 'domain.editDomain' : 'domain.createDomain')}
        placement="right"
        width={DRAWER_W.form}
        onClose={handleDrawerCancel}
        open={openDrawer}
        destroyOnHidden={true}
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
        <DomainForm ref={formRef} value={currentDomain} />
      </Drawer>
    </PageContainer>
  );
};

export default DomainList;
