/* eslint-disable */
// @ts-nocheck
import CreatedSecretModal, { SecretEntry } from '@/components/CreatedSecretModal';
import FilterTable from '@/components/FilterTable';
import IconAction from '@/components/IconAction';
import ListToolbar from '@/components/ListToolbar';
import SectionCard from '@/components/SectionCard';
import { DRAWER_W, MODAL_W } from '@/components/tokens';
import { Consumer, CredentialType, ServiceSourceFormProps as FormProps } from '@/interfaces/consumer';
import { addConsumer, deleteConsumer, getConsumers, updateConsumer } from '@/services/consumer';
import { redactForLog } from '@/utils/redact-secrets';
import { DeleteOutlined, EditOutlined, ExclamationCircleOutlined, RedoOutlined } from '@ant-design/icons';
import { PageContainer } from '@ant-design/pro-components';
import { useRequest } from 'ahooks';
import { Button, Drawer, Empty, Input, message, Modal, Space, Tag } from 'antd';
import React, { useEffect, useRef, useState } from 'react';
import { Trans, useTranslation } from 'react-i18next';
import ConsumerForm from './components/ConsumerForm';

interface FormRef {
  reset: () => void;
  handleSubmit: () => Promise<FormProps>;
}

const ConsumerList: React.FC = () => {
  const { t } = useTranslation();
  const columns = [
    {
      title: t('consumer.columns.name'),
      dataIndex: 'name',
      key: 'name',
      ellipsis: true,
    },
    {
      title: t('consumer.columns.authMethods'),
      dataIndex: 'credentials',
      key: 'credentials',
      render: (value) => {
        if (!Array.isArray(value) || !value.length) {
          return '-';
        }
        const supportedCredentialTypes = [];
        value.forEach(function (credential) {
          if (credential.type && supportedCredentialTypes.indexOf(credential.type) === -1) {
            supportedCredentialTypes.push(credential.type);
          }
        });
        if (supportedCredentialTypes.length === 0) {
          return '-';
        }
        supportedCredentialTypes.sort();
        return (
          <>
            {
              supportedCredentialTypes.map(function (type) {
                const credentialType = Object.values(CredentialType).find(t => t.enabled && t.key === type)
                  // 未知凭据类型回落 default 语义色（弃 'black' 字面量）
                  || { key: type, displayName: type, displayColor: 'default' };
                return (<Tag color={credentialType.displayColor} key={credentialType.key}>{credentialType.displayName}</Tag>);
              })
            }
          </>
        );
      },
    },
    {
      title: t('misc.actions'),
      dataIndex: 'action',
      key: 'action',
      width: 70,
      align: 'center',
      render: (_, record) => (
        <Space size={4}>
          <IconAction icon={<EditOutlined />} tip={t('misc.edit')} onClick={() => onEditDrawer(record)} />
          <IconAction icon={<DeleteOutlined />} tip={t('misc.delete')} danger onClick={() => onShowModal(record)} />
        </Space>
      ),
    },
  ];

  const formRef = useRef<FormRef>(null);
  const [allConsumers, setAllConsumers] = useState<Consumer[]>([]);
  const [keyword, setKeyword] = useState('');
  const [keySearch, setKeySearch] = useState('');
  const [currentConsumer, setCurrentConsumer] = useState<Consumer>({} as Consumer);
  const [openDrawer, setOpenDrawer] = useState(false);
  const [openModal, setOpenModal] = useState(false);
  const [confirmLoading, setConfirmLoading] = useState(false);
  // Drawer 保存 loading（峰巢对齐 §3.10：OK 补 loading）
  const [drawerSubmitting, setDrawerSubmitting] = useState(false);
  const [createdSecretVisible, setCreatedSecretVisible] = useState(false);
  const [createdSecrets, setCreatedSecrets] = useState<SecretEntry[]>([]);

  const { loading, run, refresh } = useRequest(getConsumers, {
    manual: true,
    onSuccess: (result) => {
      const consumers = (result || []) as Consumer[];
      consumers.sort((i1, i2) => {
        return i1.name.localeCompare(i2.name);
      })
      consumers.forEach(c => c.key = c.key || c.name);
      setAllConsumers(consumers);
    },
  });

  useEffect(() => {
    run({});
  }, []);

  const onEditDrawer = (consumer: Consumer) => {
    setCurrentConsumer(consumer);
    setOpenDrawer(true);
  };

  const onShowDrawer = () => {
    setOpenDrawer(true);
    setCurrentConsumer(null);
  };

  const collectConsumerSecrets = (created: Consumer): SecretEntry[] => {
    const secrets: SecretEntry[] = [];
    let index = 0;
    (created?.credentials || []).forEach((credential) => {
      (credential.values || []).forEach((value) => {
        if (typeof value === 'string' && value) {
          index += 1;
          secrets.push({ label: t('createdSecret.consumerCredential', { index }), value });
        }
      });
    });
    return secrets;
  };

  const handleDrawerOK = async () => {
    setDrawerSubmitting(true);
    // 校验与提交整体包在 try/finally：validateFields 拒绝时也能复位 loading，避免按钮卡死
    try {
      const values: FormProps = formRef.current ? await formRef.current.handleSubmit() : {} as FormProps;
      if (!values) {
        return;
      }

      if (currentConsumer) {
        await updateConsumer({ version: currentConsumer.version, ...values } as Consumer);
        setOpenDrawer(false);
        formRef.current && formRef.current.reset();
        refresh();
        return;
      }

      const created = await addConsumer({ ...values, version: 0 } as Consumer);
      const secrets = collectConsumerSecrets(created);
      refresh();
      if (secrets.length > 0) {
        setCreatedSecrets(secrets);
        setCreatedSecretVisible(true);
        return;
      }
      setOpenDrawer(false);
      formRef.current && formRef.current.reset();
    } catch (errInfo) {
      console.error('Save failed: ', redactForLog(errInfo));
    } finally {
      setDrawerSubmitting(false);
    }
  };

  const handleCreatedSecretConfirm = () => {
    setCreatedSecretVisible(false);
    setCreatedSecrets([]);
    setOpenDrawer(false);
    formRef.current && formRef.current.reset();
    setCurrentConsumer(null);
  };

  const handleDrawerCancel = () => {
    setOpenDrawer(false);
    formRef.current && formRef.current.reset();
    setCurrentConsumer(null);
  };

  const onShowModal = (consumer: Consumer) => {
    setCurrentConsumer(consumer);
    setOpenModal(true);
  };

  const handleModalOk = async () => {
    setConfirmLoading(true);
    try {
      await deleteConsumer(currentConsumer.name);
      message.success(t("consumer.deleteSuccess"));
    } catch (error) { }
    setConfirmLoading(false);
    setOpenModal(false);
    refresh();
  };

  const handleModalCancel = () => {
    setOpenModal(false);
    setCurrentConsumer(null);
  };

  const handleReset = () => {
    setKeyword('');
    setKeySearch('');
  };

  const dataSource = React.useMemo(() => {
    return allConsumers.filter((item) => {
      if (keyword && !item.name.toLowerCase().includes(keyword.toLowerCase())) {
        return false;
      }
      if (keySearch && !item.credentials?.some(c => JSON.stringify(c).toLowerCase().includes(keySearch.toLowerCase()))) {
        return false;
      }
      return true;
    });
  }, [allConsumers, keyword, keySearch]);

  return (
    <PageContainer>
      {/* 峰巢形态：全局关键字（名称）搜索左 / 重置+刷新右，置于列表卡之上 */}
      <ListToolbar
        search={(
          <Input.Search
            placeholder={t('consumer.columns.name')}
            aria-label={t('consumer.columns.name')}
            value={keyword}
            onChange={(e) => setKeyword(e.target.value)}
            onSearch={(value) => setKeyword(value)}
            allowClear
            style={{ width: 220 }}
          />
        )}
        extra={(
          <Space>
            <Button onClick={handleReset}>{t('misc.reset')}</Button>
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
      {/* 删除局部实色表头覆盖：表头半透明/行 hover 由全局主题 token 统一（峰巢对齐 §3.10） */}
        <SectionCard
          title={t('menu.consumerManagement')}
          extra={
            <Button
              type="primary"
              onClick={onShowDrawer}
            >
              {t('consumer.create')}
            </Button>
          }
        >
          <FilterTable
            loading={loading}
            dataSource={dataSource}
            columns={columns}
            size="middle"
            headerFilters={{
              // 密钥搜索 → credentials（认证方式）列
              credentials: (
                <Input.Search
                  placeholder={t('consumer.key')}
                  aria-label={t('consumer.key')}
                  value={keySearch}
                  onChange={(e) => setKeySearch(e.target.value)}
                  onSearch={(value) => setKeySearch(value)}
                  allowClear
                  style={{ width: 200 }}
                />
              ),
            }}
            locale={{
              emptyText: (
                <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="暂无消费者" className="hg-empty-list">
                  <Button type="primary" onClick={onShowDrawer}>{t('consumer.create')}</Button>
                </Empty>
              ),
            }}
            pagination={{
              showSizeChanger: true,
              showTotal: (total) => `${t('misc.total')} ${total}`,
            }}
          />
        </SectionCard>
      <Drawer
        title={t(currentConsumer ? "consumer.edit" : "consumer.create")}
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
        <ConsumerForm ref={formRef} value={currentConsumer} />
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
          <Trans t={t} i18nKey="consumer.deleteConfirmation">
            确定删除 <span style={{ color: 'var(--hg-info)' }}>{{ currentConsumerName: (currentConsumer && currentConsumer.name) || '' }}</span> 吗？
          </Trans>
        </p>
      </Modal>
      <CreatedSecretModal
        open={createdSecretVisible}
        entries={createdSecrets}
        onConfirm={handleCreatedSecretConfirm}
      />
    </PageContainer>
  );
};

export default ConsumerList;
