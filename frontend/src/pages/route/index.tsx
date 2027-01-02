import IconAction from '@/components/IconAction';
import SectionCard from '@/components/SectionCard';
import { DRAWER_W, FILTER_PAD, GAP, MODAL_W } from '@/components/tokens';
import i18n from "@/i18n";
import {
  fetchPluginsByRoute,
  getRouteAction,
  KeyedRoutePredicate,
  MockConfig,
  RedirectConfig,
  RewriteConfig,
  Route,
  RoutePredicate,
  RouteResponse,
  UpstreamService,
  upstreamServiceToString,
} from '@/interfaces/route';
import { WasmPluginData } from '@/interfaces/wasm-plugin';
import { getI18nValue } from "@/pages/plugin/utils";
import { addGatewayRoute, deleteGatewayRoute, getGatewayRoutes, getWasmPlugins, updateGatewayRoute } from '@/services';
import store from '@/store';
import switches from '@/switches';
import { isInternalResource } from '@/utils';
import { DeleteOutlined, EditOutlined, ExclamationCircleOutlined, RedoOutlined, SettingOutlined } from '@ant-design/icons';
import { PageContainer } from '@ant-design/pro-components';
import FilterTable from '@/components/FilterTable';
import { useRequest } from 'ahooks';
import { Alert, Button, Drawer, Empty, Form, message, Modal, Select, Space, Table, Tag, Tooltip, Typography } from 'antd';
import { history } from 'ice';
import React, { useEffect, useRef, useState } from 'react';
import { Trans, useTranslation } from 'react-i18next';
import ConsumerList from './components/ConsumerList';
import RouteForm from './components/RouteForm';

const { Text } = Typography;
const { Option } = Select;

// 回源协议注解 key：透传到 Ingress annotations，决定网关回源协议
const BACKEND_PROTOCOL_ANNOTATION = 'higress.io/backend-protocol';
// 回源协议可选项；空值表示默认（不写注解，回源 HTTP/1.1）
const UPSTREAM_PROTOCOL_OPTIONS = [
  { label: '默认(HTTP/1.1)', value: '' },
  { label: 'HTTP', value: 'HTTP' },
  { label: 'HTTPS', value: 'HTTPS' },
  { label: 'HTTP2', value: 'HTTP2' },
  { label: 'GRPC', value: 'GRPC' },
];
const UPSTREAM_PROTOCOL_TOOLTIP = 'HTTP2/GRPC 启用 H2 回源，HTTPS 启用 TLS 回源；GRPC 叠加来源协议 https/grpcs 时经 ALPN 协商 h2（TLS+H2）。默认不写注解，回源 HTTP/1.1。';

interface RouteFormProps {
  name: string;
  domains: string[];
  headers: KeyedRoutePredicate[];
  methods: string[];
  path: RoutePredicate;
  urlParams: KeyedRoutePredicate[];
  services: UpstreamService[];
  customConfigs: {
    [key: string]: string;
  };
  authConfig?: {
    enabled: boolean;
    allowedConsumers?: string[];
  };
  redirect?: RedirectConfig;
  mock?: MockConfig;
  rewrite?: RewriteConfig;
}

const RouteList: React.FC = () => {
  const { t } = useTranslation();

  const [systemState] = store.useModel('system');
  const routeManagementSupported = !(systemState && systemState.capabilities && systemState.capabilities.indexOf('config.ingress.v1') === -1);

  const columns = [
    {
      title: t('route.columns.name'),
      dataIndex: 'name',
      key: 'name',
      ellipsis: true,
    },
    {
      title: t('route.columns.domains'),
      dataIndex: 'domains',
      key: 'domains',
      ellipsis: true,
      render: (value) => {
        if (!Array.isArray(value) || !value.length) {
          return '-';
        }
        const text = value.join(', ');
        return <Tooltip title={text}>{text}</Tooltip>;
      },
    },
    {
      title: t('route.columns.routePredicates'),
      dataIndex: 'path',
      key: 'path',
      render: (value: RoutePredicate) => {
        return <div>{`${t(`route.matchTypes.${value.matchType}`)}｜${value.matchValue}`}</div>;
      },
    },
    {
      title: t('route.columns.services'),
      dataIndex: 'services',
      key: 'services',
      ellipsis: true,
      render: (value: UpstreamService[], record: Route) => {
        // 非 forward 动作显示动作 Tag，而非目标服务
        const action = getRouteAction(record);
        if (action !== 'forward') {
          const actionLabels: Record<string, string> = { redirect: '重定向', mock: '固定响应', rewrite: '重写' };
          const actionColors: Record<string, string> = { redirect: 'orange', mock: 'green', rewrite: 'blue' };
          let detail = '';
          if (action === 'redirect') {
            detail = `${record.redirect?.status ?? 307} → ${record.redirect?.url || ''}`;
          } else if (action === 'mock') {
            detail = `${record.mock?.status ?? 200}`;
          } else {
            detail = [record.rewrite?.path, record.rewrite?.host].filter(Boolean).join(' / ');
          }
          return (
            <Tooltip title={detail}>
              <Tag color={actionColors[action]}>{actionLabels[action]}</Tag>
            </Tooltip>
          );
        }
        return (
          value &&
          value.map((service: UpstreamService, index: number) => {
            const name = upstreamServiceToString(service);
            const weight = service.weight ?? 0;
            return (
              <span key={service.name} title={`${name} (${Math.max(0, weight)}%)`}>
                {index !== 0 && (<br />)}
                {/* 零权重警示色走语义变量（峰巢对齐 §3.6） */}
                {name} {weight > 0 ? `(${weight}%)` : <span style={{ color: 'var(--hg-warning)' }}>(0%)</span>}
              </span>
            );
          })
        );
      },
    },
    {
      title: '回源',
      dataIndex: 'customConfigs',
      key: 'upstreamProtocol',
      width: 90,
      render: (customConfigs: Record<string, string> | undefined) => {
        const protocol = customConfigs?.[BACKEND_PROTOCOL_ANNOTATION] || 'H1';
        const color = protocol === 'HTTPS' ? 'green'
          : (protocol === 'HTTP2' || protocol === 'GRPC') ? 'blue'
            : 'default';
        return <Tag color={color}>{protocol}</Tag>;
      },
    },
    {
      title: t('aiRoute.columns.auth'),
      dataIndex: ['authConfig', 'allowedConsumers'],
      key: 'authConfig.allowedConsumers',
      width: 300,
      render: (value, record) => {
        const { authConfig } = record;
        if (!authConfig || !authConfig.enabled) {
          return t('aiRoute.authNotEnabled')
        }
        if (!Array.isArray(value) || !value.length) {
          return t('aiRoute.authEnabledWithoutConsumer')
        }
        return <ConsumerList consumers={value} />;
      },
    },
    {
      title: t('route.columns.action'),
      dataIndex: 'action',
      key: 'action',
      width: 100,
      align: 'center',
      render: (_, record) => {
        return !record.internal && routeManagementSupported && (
          <Space size={4}>
            <IconAction icon={<SettingOutlined />} tip={t('misc.strategy')} onClick={() => onEditConfig(record)} />
            <IconAction icon={<EditOutlined />} tip={t('misc.edit')} onClick={() => onEditDrawer(record)} />
            <IconAction icon={<DeleteOutlined />} tip={t('misc.delete')} danger onClick={() => onShowModal(record)} />
          </Space>
        ) || (<></>)
      },
    },
  ];

  const [dataSource, setDataSource] = useState<Route[]>([]);
  const [originalDataSource, setOriginalDataSource] = useState<Route[]>([]);
  const [form] = Form.useForm();
  const [openModal, setOpenModal] = useState(false);
  const [confirmLoading, setConfirmLoading] = useState(false);
  const [currentRoute, setCurrentRoute] = useState<Route | null>();
  // 回源协议（受控）：提交时合并进 customConfigs，Select 优先
  const [upstreamProtocol, setUpstreamProtocol] = useState<string>('');
  const [openDrawer, setOpenDrawer] = useState(false);
  const formRef = useRef(null);
  const [isLoading, setIsLoading] = useState<boolean>(false);
  const [searchValue, setSearchValue] = useState('');
  const [expandedKeys, setExpandedKeys] = useState<string[]>([]);
  const [pluginData, setPluginsData] = useState<Record<string, WasmPluginData[]>>({});

  // 存储选中的state
  const [selectedNames, setSelectedNames] = useState<string[]>([]);
  const [domainSelectedNames, setDomainSelectedNames] = useState<string[]>([]);
  const [selectedPathMatchTypes, setSelectedPathMatchTypes] = useState<string[]>([]);
  const [selectedServices, setSelectedServices] = useState<string[]>([]);
  const [selectedAllowedConsumers, setSelectedAllowedConsumers] = useState<string[]>([]);

  // 使用useRef保持最新状态以便在事件处理器外访问
  const selectedNamesRef = useRef(selectedNames);
  const domainSelectNamesRef = useRef(domainSelectedNames);
  const selectedPathMatchTypesRef = useRef(selectedPathMatchTypes);
  const selectedServicesRef = useRef(selectedServices);
  const selectedAllowedConsumersRef = useRef(selectedAllowedConsumers);


  const getRouteList = async (factor): Promise<RouteResponse> => getGatewayRoutes(factor);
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

  const { loading, run, refresh } = useRequest(getRouteList, {
    manual: true,
    onSuccess: (result: Route[], params) => {
      result = result || [];
      result.forEach((i) => {
        i.key || (i.key = i.id ? `${i.id}` : i.name);
        i.internal = isInternalResource(i.name);
      });
      if (!switches.SHOW_INTERNAL_ROUTES) {
        result = result.filter(r => !r.internal);
      }
      result.sort((i1, i2) => {
        if (i1.internal !== i2.internal) {
          return i1.internal ? 1 : -1
        }
        return i1.name.localeCompare(i2.name);
      })
      // 清空筛选选框中的内容
      form.setFieldsValue({
        name: [],
        domains: [],
        routePredicates: [],
        services: [],
        auth: [],
      });
      setOriginalDataSource(result);
      handleSearch(searchValue, result);
    },
  });

  useEffect(() => {
    run({});
    loadWasmPlugins();

    const handleLanguageChange = () => loadWasmPlugins();
    i18n.on('languageChanged', handleLanguageChange);

    return () => {
      i18n.off('languageChanged', handleLanguageChange);
    };
  }, []);

  const onEditDrawer = (route: Route) => {
    setCurrentRoute(route);
    setUpstreamProtocol(route.customConfigs?.[BACKEND_PROTOCOL_ANNOTATION] || '');
    setOpenDrawer(true);
  };

  const onEditConfig = (route: Route) => {
    history?.push(`/route/config?name=${route.name}&type=route`);
  };

  const onShowDrawer = () => {
    setOpenDrawer(true);
    setCurrentRoute(null);
    setUpstreamProtocol('');
  };

  const normalizeRoutePredicate = (predicate: RoutePredicate) => {
    predicate.caseSensitive = !predicate.ignoreCase || !predicate.ignoreCase.length;
  };

  const handleDrawerOK = async () => {
    try {
      const values: RouteFormProps = formRef.current && (await formRef.current.handleSubmit());
      const { name, domains, headers, methods, urlParams, path, services, customConfigs, authConfig, redirect, mock, rewrite } = values;
      path && normalizeRoutePredicate(path);
      headers && headers.forEach((h) => normalizeRoutePredicate(h));
      urlParams && urlParams.forEach((h) => normalizeRoutePredicate(h));

      const action = getRouteAction(values);
      // Validate weights before submitting (仅 forward 动作需要校验权重和为100)
      if (action === 'forward') {
        const weightSum = services.reduce((acc, s) => acc + (s.weight || 0), 0);
        if (weightSum !== 100) {
          message.error(t('route.weightTable.invalidSum', { sum: weightSum }));
          return;
        }
      }

      // 回源协议：Select 优先，合并进 customConfigs；非空写入注解，空值删除该 key，其余键保留
      const mergedCustomConfigs: Record<string, string> = { ...(customConfigs || {}) };
      if (upstreamProtocol) {
        mergedCustomConfigs[BACKEND_PROTOCOL_ANNOTATION] = upstreamProtocol;
      } else {
        delete mergedCustomConfigs[BACKEND_PROTOCOL_ANNOTATION];
      }

      const route: Route = {
        name,
        domains,
        headers,
        methods,
        path,
        urlParams,
        customConfigs: mergedCustomConfigs,
        authConfig,
        services: services.map((service) => ({
          name: service.name,
          port: service.port,
          weight: service.weight,
        })),
        // 显式携带三个动作配置字段（可能为 undefined），
        // 编辑合并 {...currentRoute, ...route} 时可清除切换动作后残留的旧配置
        redirect,
        mock,
        rewrite,
      };
      if (currentRoute) {
        route.version = currentRoute.version;
        await updateGatewayRoute({
          ...currentRoute,
          ...route,
        });
      } else {
        await addGatewayRoute(route);
      }
      setOpenDrawer(false);
      refresh();
      setUpstreamProtocol('');
      currentRoute ? setCurrentRoute(null) : formRef.current.reset();
    } catch (errInfo) {
      // eslint-disable-next-line no-console
      console.log('Save failed:', errInfo);
    }
  };

  const handleDrawerCancel = () => {
    setOpenDrawer(false);
    setCurrentRoute(null);
    setUpstreamProtocol('');
  };

  const onShowModal = (route: Route) => {
    setCurrentRoute(route);
    setOpenModal(true);
  };

  const handleModalOk = async () => {
    if (!currentRoute) {
      return;
    }
    setConfirmLoading(true);
    await deleteGatewayRoute(currentRoute.name);
    setConfirmLoading(false);
    setOpenModal(false);
    // 重新刷新
    refresh();
  };

  const handleModalCancel = () => {
    setOpenModal(false);
    setCurrentRoute(null);
  };

  const onShowStrategyList = async (record: Route, expanded: boolean) => {
    if (expanded) {
      try {
        const plugins = await fetchPluginsByRoute(record);
        const mergedPlugins = plugins.map((plugin) => {
          const pluginInfo = pluginInfoList.find(
            info => info.name === plugin.name && !plugin.internal,
          );
          return {
            ...plugin,
            title: pluginInfo?.title || plugin.title || '',
            description: pluginInfo?.description || plugin.description || '',
          };
        })
        setPluginsData((prev) => ({
          ...prev,
          [record.name]: mergedPlugins,
        }));
      } catch (error) {
        message.error('Failed to fetch strategies, error:', error);
        setExpandedKeys((prev) => prev.filter((key) => key !== record.name));
      }
    } else {
      setExpandedKeys((prev) =>
        prev.filter((key) => key !== record.name));
    }
  };

  const handleSearch = (value: string | null, result: Route[] | null) => {
    value = value != null ? value : searchValue;
    result = result != null ? result : originalDataSource;
    if (!value) {
      setDataSource(result);
      return;
    }
    setIsLoading(true);
    const filteredData = result.filter((item) => {
      const nameMatch = item.name?.includes(value);
      const domainsMatch = item.domains?.some(domain => domain.includes(value));
      const pathMatch = item.path?.matchValue?.includes(value);
      const servicesMatch = item.services?.some(service => service.name?.includes(value));
      return nameMatch || domainsMatch || pathMatch || servicesMatch;
    });
    setDataSource(filteredData);
    setIsLoading(false);
  };

  const onSearchChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    const { value } = e.target;
    setSearchValue(value);
    handleSearch(value, originalDataSource);
  };

  const applyFilters = () => {
    let results = [...originalDataSource];
    if (selectedNamesRef.current.length > 0) {
      results = results.filter((item) => selectedNamesRef.current!.includes(item.name));
    }

    // 应用域名筛选?
    if (domainSelectNamesRef.current.length > 0) {
      results = results.filter(item =>
        item.domains?.some(domain => domainSelectNamesRef.current!.includes(domain)));
    }
    // 应用路径匹配类型筛选?
    if (selectedPathMatchTypesRef.current.length > 0) {
      results = results.filter(item =>
        selectedPathMatchTypesRef.current.includes(item.path?.matchType));
    }

    // 应用目标服务筛选?
    if (selectedServicesRef.current.length > 0) {
      results = results.filter(item =>
        item.services?.some(service => selectedServicesRef.current.includes(service.name)));
    }

    // 应用请求授权筛选?
    if (selectedAllowedConsumersRef.current.length > 0) {
      results = results.filter(item => {
        // 处理“未开启认证”的情况
        if (selectedAllowedConsumersRef.current.includes("__auth_disabled__")) {
          if (!item.authConfig || !item.authConfig.enabled) {
            return true;
          }
        }

        // 处理“未授权任何人访问”的情况
        if (selectedAllowedConsumersRef.current.includes("__no_consumers__")) {
          if (item.authConfig?.enabled && (!item.authConfig.allowedConsumers || item.authConfig.allowedConsumers.length === 0)) {
            return true;
          }
        }

        // 处理普通消费者的匹配
        return item.authConfig?.enabled &&
          item.authConfig.allowedConsumers?.some(consumer =>
            selectedAllowedConsumersRef.current.includes(consumer));
      });
    }

    setDataSource(results);
  };
  // @ts-ignore
  return (
    <PageContainer>
      {
        routeManagementSupported || (
          <Alert
            description={t('route.unsupported')}
            type="error"
            showIcon
            style={{
              marginBottom: 16,
            }}
          />
        )
      }
      {/* 动作按钮统一在 SectionCard extra；筛选保持在 Table title */}
      <SectionCard
        style={{ marginBottom: GAP }}
        extra={
          <Space>
            <Button
              type="primary"
              onClick={onShowDrawer}
              disabled={!routeManagementSupported}
            >
              {t('route.createRoute')}
            </Button>
            {/* 刷新钮补 Tooltip + aria（契约 §1.3.4） */}
            <Tooltip title={t('misc.refresh', '刷新')}>
              <Button icon={<RedoOutlined />} onClick={refresh} aria-label={t('misc.refresh', '刷新')} />
            </Tooltip>
          </Space>
        }
      >
      <FilterTable
        loading={loading || isLoading}
        dataSource={dataSource}
        columns={columns}
        size="middle"
        locale={{ emptyText: <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="暂无数据" className="hg-empty-list" /> }}
        pagination={false}
        filterBar={(
          // 筛选行渲染进表格头部 <thead>；保留 Form/Form.Item 绑定，刷新时 form.setFieldsValue 清空筛选仍生效
          <Form form={form}>
            <Space wrap size={8} style={{ padding: `${FILTER_PAD}px 0` }}>
              {/* 路由名称 */}
              <Form.Item label={t('route.columns.name')} name="name" style={{ marginBottom: 0 }}>
                <Select
                  mode="multiple"
                  allowClear
                  maxTagCount="responsive"
                  placeholder={t('route.search.name') || ''}
                  value={selectedNames}
                  onChange={(values) => {
                    setSelectedNames(values as string[]);
                    selectedNamesRef.current = values;
                    applyFilters();
                  }}
                  style={{ width: 180 }}
                >
                  {[...new Set(originalDataSource.map(item => item.name))].map(name => (<Option key={name} value={name}>{name}</Option>))}
                </Select>
              </Form.Item>
              {/* 域名 */}
              <Form.Item label={t('route.columns.domains')} name="domains" style={{ marginBottom: 0 }}>
                <Select
                  mode="multiple"
                  allowClear
                  maxTagCount="responsive"
                  placeholder={t('route.search.domain') || ''}
                  value={domainSelectedNames}
                  onChange={(values) => {
                    setDomainSelectedNames(values as string[]);
                    domainSelectNamesRef.current = values;
                    applyFilters();
                  }}
                  style={{ width: 180 }}
                >
                  {[...new Set(originalDataSource.flatMap(item => item.domains || []))].map(name => (
                    <Option key={name} value={name}>
                      {name}
                    </Option>
                  ))}
                </Select>
              </Form.Item>
              {/* 匹配类型 */}
              <Form.Item label={t('route.columns.routePredicates')} name="routePredicates" style={{ marginBottom: 0 }}>
                <Select
                  mode="multiple"
                  allowClear
                  maxTagCount="responsive"
                  placeholder={t('route.search.routePredicates') || ''}
                  value={selectedPathMatchTypes}
                  onChange={(values) => {
                    setSelectedPathMatchTypes(values as string[]);
                    selectedPathMatchTypesRef.current = values;
                    applyFilters();
                  }}
                  style={{ width: 150 }}
                >
                  <Option value="PRE">{t('route.matchTypes.PRE')}</Option>
                  <Option value="EQUAL">{t('route.matchTypes.EQUAL')}</Option>
                  <Option value="REGULAR">{t('route.matchTypes.REGULAR')}</Option>
                </Select>
              </Form.Item>
              {/* 目标服务 */}
              <Form.Item label={t('route.columns.services')} name="services" style={{ marginBottom: 0 }}>
                <Select
                  mode="multiple"
                  allowClear
                  maxTagCount="responsive"
                  placeholder={t('route.search.services') || ''}
                  value={selectedServices}
                  onChange={(values) => {
                    setSelectedServices(values as string[]);
                    selectedServicesRef.current = values;
                    applyFilters();
                  }}
                  style={{ width: 180 }}
                >
                  {/* 动态生成所有可用的服务名称作为选项 */}
                  {[...new Set(originalDataSource.flatMap(item => item.services?.map(svc => svc.name) || []))].map(serviceName => (
                    <Option key={serviceName} value={serviceName}>
                      {serviceName}
                    </Option>
                  ))}
                </Select>
              </Form.Item>
              {/* 请求授权 */}
              <Form.Item label={t('aiRoute.columns.auth')} name="auth" style={{ marginBottom: 0 }}>
                <Select
                  mode="multiple"
                  allowClear
                  maxTagCount="responsive"
                  placeholder={t('route.search.auth') || ''}
                  value={selectedAllowedConsumers}
                  onChange={(values) => {
                    setSelectedAllowedConsumers(values as string[]);
                    selectedAllowedConsumersRef.current = values;
                    applyFilters();
                  }}
                  style={{ width: 200 }}
                >
                  {/* 手动添加特殊选项 */}
                  <Option key="__no_consumers__" value="__no_consumers__">
                    {t('aiRoute.authNotEnabled')}
                  </Option>
                  <Option key="__auth_disabled__" value="__auth_disabled__">
                    {t('aiRoute.authEnabledWithoutConsumer')}
                  </Option>

                  {/* 提取所有的唯一allowedConsumers?*/}
                  {
                    [...new Set(originalDataSource.flatMap(item => item.authConfig?.allowedConsumers || []))]
                      .map(consumer => (<Option key={consumer} value={consumer}>{consumer}</Option>))
                  }
                </Select>
              </Form.Item>
            </Space>
          </Form>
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
          expandedRowRender: (record) => {
            const plugins = (pluginData[record.name] || []).filter(plugin => plugin.enabled);
            return (
              <Table
                dataSource={plugins}
                columns={[
                  {
                    title: t('plugins.title'),
                    render: (_, plugin) => {
                      return getI18nValue(plugin, 'title');
                    },
                    key: 'title',
                  },
                  {
                    title: t('plugins.description'),
                    render: (_, plugin) => {
                      return getI18nValue(plugin, 'description');
                    },
                    key: 'description',
                  },
                ]}
                size="middle"
                pagination={false}
                rowKey={(plugin) => `${plugin.name}-${plugin.internal}`}
                locale={{ emptyText: <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="暂无策略" className="hg-empty-list" /> }}
              />
            );
          },
        }}
      />
      {!loading && (
        // 底部提示间距走 GAP token（弃 rem 字面量）
        <Space direction="horizontal" style={{ width: '100%', justifyContent: 'center', marginTop: GAP }}>
          <Text>{t('route.noCustomIngresses')}</Text>
        </Space>
      )}
      </SectionCard>
      <Modal
        title={
          <div>
            {/* 删除确认图标/名称色走语义变量（峰巢对齐 §3.6） */}
            <ExclamationCircleOutlined style={{ color: 'var(--hg-warning)', marginRight: 8 }} />
            {t('misc.delete')}
          </div>
        }
        open={openModal}
        width={MODAL_W.form}
        onOk={handleModalOk}
        confirmLoading={confirmLoading}
        onCancel={handleModalCancel}
      >
        <p>
          <Trans t={t} i18nKey="route.deleteConfirmation">
            确定删除
            <span style={{ color: 'var(--hg-info)' }}>{{ currentRouteName: (currentRoute && currentRoute.name) || '' }}</span>
            吗？
          </Trans>
        </p>
      </Modal>
      <Drawer
        title={t(currentRoute ? 'route.editRoute' : 'route.createRoute')}
        placement="right"
        width={DRAWER_W.complex}
        onClose={handleDrawerCancel}
        open={openDrawer}
        footer={
          <Space style={{ display: 'flex', justifyContent: 'flex-end' }}>
            <Button onClick={handleDrawerCancel}>{t('misc.cancel')}</Button>
            <Button type="primary" onClick={handleDrawerOK}>
              {t('misc.confirm')}
            </Button>
          </Space>
        }
      >
        <RouteForm ref={formRef} value={currentRoute} />
        {/* 回源协议：受控 Select，独立于 RouteForm 表单，提交时合并进 customConfigs（Select 优先） */}
        <Form layout="vertical" component={false}>
          <Form.Item
            label="回源协议"
            tooltip={UPSTREAM_PROTOCOL_TOOLTIP}
          >
            <Select
              allowClear
              placeholder="默认(HTTP/1.1)"
              value={upstreamProtocol}
              onChange={(v) => setUpstreamProtocol(v ?? '')}
              options={UPSTREAM_PROTOCOL_OPTIONS}
              style={{ width: '100%' }}
            />
          </Form.Item>
        </Form>
      </Drawer>
    </PageContainer>
  );
};

export default RouteList;
