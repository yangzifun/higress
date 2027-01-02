import FilterTable from '@/components/FilterTable';
import SectionCard from '@/components/SectionCard';
import { FILTER_PAD } from '@/components/tokens';
import { OptionItem } from '@/interfaces/common';
import { Service, serviceToString } from '@/interfaces/service';
import { getGatewayServices } from '@/services';
import { RedoOutlined, SearchOutlined } from '@ant-design/icons';
import { PageContainer } from '@ant-design/pro-components';
import { useRequest } from 'ahooks';
import { Button, Empty, Form, Input, Select, Space, Tag } from 'antd';
import React, { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';

const ServiceList: React.FC = () => {
  const { t } = useTranslation();

  const columns = [
    {
      title: t('service.columns.name'),
      dataIndex: 'name',
      key: 'name',
      width: 350,
      ellipsis: true,
      render: (value) => {
        return value || '-';
      },
    },
    {
      title: t('service.columns.port'),
      dataIndex: 'port',
      key: 'port',
      width: 100,
      render: (value) => {
        return value || '-';
      },
    },
    {
      title: t('service.columns.namespace'),
      dataIndex: 'namespace',
      key: 'namespace',
      width: 200,
      render: (value) => {
        return value ? <Tag>{value}</Tag> : '-';
      },
    },
    {
      title: t('service.columns.endpoints'),
      dataIndex: 'endpoints',
      key: 'endpoints',
      ellipsis: true,
      render: (value) => {
        return value && value.join(', ') || '-';
      },
    },
  ];

  const [dataSource, setDataSource] = useState<Service[]>([]);
  const [namespaces, setNamespaces] = useState<OptionItem[]>();
  const servicesRef = useRef<Service[] | null>();
  const [form] = Form.useForm();
  const [isLoading, setIsLoading] = useState<boolean>(false);

  const getServiceList = async (): Promise<Service[]> => (getGatewayServices());

  const { loading, run, refresh } = useRequest(getServiceList, {
    manual: true,
    onSuccess: (result, params) => {
      const _os = new Set();
      const _namespaces: OptionItem[] = [];
      result && result.forEach(service => {
        const { name, namespace } = service;
        service.key = serviceToString(service);
        if (!_os.has(namespace)) {
          _namespaces.push({
            label: namespace,
            value: namespace,
          });
          _os.add(namespace);
        }
      });
      servicesRef.current = result || [];
      setNamespaces(_namespaces);
      onSearch();
    },
  });

  useEffect(() => {
    run();
  }, []);

  const onSearch = () => {
    const values = form.getFieldsValue();
    setIsLoading(true);
    const factor = {};
    const { name, namespace } = values;
    let _dataSource: Service[] = servicesRef.current as Service[];
    if (name) {
      Object.assign(factor, { name });
      _dataSource = _dataSource && _dataSource.filter((service: Service) => {
        const { name: _name } = service;
        return _name.indexOf(name) > -1;
      });
    }
    if (namespace) {
      Object.assign(factor, { namespace });
      _dataSource = _dataSource && _dataSource.filter((service: Service) => {
        const { namespace: _namespace } = service;
        // eslint-disable-next-line eqeqeq
        return _namespace == namespace;
      })
    }
    setDataSource(_dataSource);
    setIsLoading(false);
  };

  const onReset = () => form.resetFields();

  return (
    <PageContainer>
      {/* 删除局部实色表头覆盖：表头半透明/行 hover 由全局主题 token 统一（峰巢对齐 §3.11） */}
        <SectionCard
          title={t('menu.serviceList')}
          extra={
            <Button
              shape="circle"
              icon={<RedoOutlined />}
              onClick={refresh}
              aria-label={t('misc.refresh', '刷新')}
              title={t('misc.refresh', '刷新')}
            />
          }
        >
          <FilterTable
            loading={loading || isLoading}
            dataSource={dataSource}
            columns={columns}
            size="middle"
            locale={{ emptyText: <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="暂无服务" className="hg-empty-list" /> }}
            filterBar={(
              // 筛选 Form 去 inline（继承全局 vertical，峰巢对齐 §3.11）；控件去 small 统一 34 高
              <Form form={form}>
                <Space wrap size={8} style={{ padding: `${FILTER_PAD}px 0` }}>
                  <Form.Item
                    label={t('service.name')}
                    name="name"
                    style={{ marginBottom: 0, marginInlineEnd: 0 }}
                  >
                    <Input
                      allowClear
                      prefix={<SearchOutlined />}
                      placeholder={t('service.namePlaceholder') || ''}
                      style={{ width: 200 }}
                    />
                  </Form.Item>
                  <Form.Item
                    label={t('service.columns.namespace')}
                    name="namespace"
                    style={{ marginBottom: 0, marginInlineEnd: 0 }}
                  >
                    <Select
                      showSearch
                      allowClear
                      placeholder={t('service.namespacePlaceholder')}
                      options={namespaces}
                      style={{ minWidth: 160 }}
                    />
                  </Form.Item>
                  <Button
                    type="primary"
                    onClick={onSearch}
                  >
                    {t('misc.search')}
                  </Button>
                  <Button onClick={onReset}>
                    {t('misc.reset')}
                  </Button>
                </Space>
              </Form>
            )}
            pagination={{
              defaultPageSize: 10,
              showSizeChanger: true,
              showTotal: (total) => `${t('misc.total')} ${total}`,
            }}
          />
        </SectionCard>
    </PageContainer>
  );
};

export default ServiceList;
