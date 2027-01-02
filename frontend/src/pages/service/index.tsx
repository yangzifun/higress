import FilterTable from '@/components/FilterTable';
import ListToolbar from '@/components/ListToolbar';
import SectionCard from '@/components/SectionCard';
import { OptionItem } from '@/interfaces/common';
import { Service, serviceToString } from '@/interfaces/service';
import { getGatewayServices } from '@/services';
import { RedoOutlined } from '@ant-design/icons';
import { PageContainer } from '@ant-design/pro-components';
import { useRequest } from 'ahooks';
import { Button, Empty, Input, Select, Space, Tag } from 'antd';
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
  // 列表筛选（峰巢形态）：名称关键字 → toolbar 全局搜索；命名空间 → namespace 列头漏斗下拉。
  const [nameKeyword, setNameKeyword] = useState('');
  const [namespaceFilter, setNamespaceFilter] = useState<string>();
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

  const onSearch = (name = nameKeyword, namespace = namespaceFilter) => {
    setIsLoading(true);
    const factor = {};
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

  const onReset = () => {
    setNameKeyword('');
    setNamespaceFilter(undefined);
    onSearch('', undefined);
  };

  return (
    <PageContainer>
      {/* 峰巢形态：全局关键字搜索左 / 重置+刷新右，置于列表卡之上 */}
      <ListToolbar
        search={(
          <Input.Search
            allowClear
            placeholder={t('service.namePlaceholder') || ''}
            aria-label={t('service.name')}
            value={nameKeyword}
            onChange={(e) => {
              setNameKeyword(e.target.value);
              onSearch(e.target.value, namespaceFilter);
            }}
            onSearch={(value) => onSearch(value, namespaceFilter)}
            style={{ width: 240 }}
          />
        )}
        extra={(
          <Space>
            <Button onClick={onReset}>{t('misc.reset')}</Button>
            <Button
              shape="circle"
              icon={<RedoOutlined />}
              onClick={refresh}
              aria-label={t('misc.refresh', '刷新')}
              title={t('misc.refresh', '刷新')}
            />
          </Space>
        )}
      />
      {/* 删除局部实色表头覆盖：表头半透明/行 hover 由全局主题 token 统一（峰巢对齐 §3.11） */}
        <SectionCard
          title={t('menu.serviceList')}
        >
          <FilterTable
            loading={loading || isLoading}
            dataSource={dataSource}
            columns={columns}
            size="middle"
            locale={{ emptyText: <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="暂无服务" className="hg-empty-list" /> }}
            headerFilters={{
              // 命名空间 → namespace 列
              namespace: (
                <Select
                  showSearch
                  allowClear
                  placeholder={t('service.namespacePlaceholder')}
                  value={namespaceFilter}
                  onChange={(value) => {
                    setNamespaceFilter(value);
                    onSearch(nameKeyword, value);
                  }}
                  options={namespaces}
                  style={{ minWidth: 160 }}
                />
              ),
            }}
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
