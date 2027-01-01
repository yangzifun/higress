/* eslint-disable */
// @ts-nocheck
import CreatedSecretModal, { SecretEntry } from '@/components/CreatedSecretModal';
import IconAction from '@/components/IconAction';
import { Consumer, CredentialType, ServiceSourceFormProps as FormProps } from '@/interfaces/consumer';
import { addConsumer, deleteConsumer, getConsumers, updateConsumer } from '@/services/consumer';
import { redactForLog } from '@/utils/redact-secrets';
import { DeleteOutlined, EditOutlined, ExclamationCircleOutlined, RedoOutlined } from '@ant-design/icons';
import { PageContainer } from '@ant-design/pro-components';
import { useRequest } from 'ahooks';
import { Button, Card, ConfigProvider, Drawer, Empty, Form, Input, message, Modal, Space, Table, Tag } from 'antd';
import React, { useEffect, useRef, useState } from 'react';
import { Trans, useTranslation } from 'react-i18next';
import ConsumerForm from './components/ConsumerForm';

interface FormRef {
  reset: () => void;
  handleSubmit: () => Promise<FormProps>;
}

const CARD_SHADOW = '0 1px 2px rgba(0,0,0,.04), 0 4px 12px rgba(0,0,0,.06)';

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
                  || { key: type, displayName: type, displayColor: 'black' };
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

  const [form] = Form.useForm();
  const formRef = useRef<FormRef>(null);
  const [allConsumers, setAllConsumers] = useState<Consumer[]>([]);
  const [keyword, setKeyword] = useState('');
  const [keySearch, setKeySearch] = useState('');
  const [currentConsumer, setCurrentConsumer] = useState<Consumer>({} as Consumer);
  const [openDrawer, setOpenDrawer] = useState(false);
  const [openModal, setOpenModal] = useState(false);
  const [confirmLoading, setConfirmLoading] = useState(false);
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
    const values: FormProps = formRef.current ? await formRef.current.handleSubmit() : {} as FormProps;
    if (!values) {
      return;
    };

    try {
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
    form.resetFields();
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
      <Form
        form={form}
        style={{
          background: '#fff',
          borderRadius: 12,
          boxShadow: CARD_SHADOW,
          padding: 16,
          marginBottom: 16,
        }}
        layout="inline"
      >
        <Space wrap style={{ width: '100%', justifyContent: 'space-between' }}>
          <Space wrap size={24}>
            <Form.Item name="keyword" label={t('consumer.columns.name')} style={{ marginBottom: 0 }}>
              <Input
                placeholder={t('consumer.columns.name')}
                value={keyword}
                onChange={(e) => setKeyword(e.target.value)}
                allowClear
              />
            </Form.Item>
            <Form.Item name="keySearch" label={t('consumer.key')} style={{ marginBottom: 0 }}>
              <Input
                placeholder={t('consumer.key')}
                value={keySearch}
                onChange={(e) => setKeySearch(e.target.value)}
                allowClear
              />
            </Form.Item>
          </Space>
          <Space>
            <Button
              type="primary"
              onClick={onShowDrawer}
            >
              {t('consumer.create')}
            </Button>
            <Button onClick={handleReset}>{t('misc.reset')}</Button>
            <Button
              shape="circle"
              icon={<RedoOutlined />}
              onClick={refresh}
              aria-label={t('misc.refresh', '刷新')}
              title={t('misc.refresh', '刷新')}
            />
          </Space>
        </Space>
      </Form>
      <ConfigProvider theme={{ components: { Table: { headerBg: '#f5f7fa', rowHoverBg: '#e6f4ff' } } }}>
        <Card variant="borderless" style={{ borderRadius: 12, boxShadow: CARD_SHADOW }} styles={{ body: { padding: 16 } }}>
          <Table
            loading={loading}
            dataSource={dataSource}
            columns={columns}
            size="middle"
            locale={{
              emptyText: (
                <Empty description="暂无消费者">
                  <Button type="primary" onClick={onShowDrawer}>{t('consumer.create')}</Button>
                </Empty>
              ),
            }}
            pagination={{
              showSizeChanger: true,
              showTotal: (total) => `${t('misc.total')} ${total}`,
            }}
          />
        </Card>
      </ConfigProvider>
      <Drawer
        title={t(currentConsumer ? "consumer.edit" : "consumer.create")}
        placement="right"
        width={660}
        onClose={handleDrawerCancel}
        open={openDrawer}
        extra={
          <Space>
            <Button onClick={handleDrawerCancel}>{t('misc.cancel')}</Button>
            <Button type="primary" onClick={handleDrawerOK}>
              {t('misc.confirm')}
            </Button>
          </Space>
        }
      >
        <ConsumerForm ref={formRef} value={currentConsumer} />
      </Drawer>
      <Modal
        title={<div><ExclamationCircleOutlined style={{ color: '#ffde5c', marginRight: 8 }} />{t('misc.delete')}</div>}
        open={openModal}
        onOk={handleModalOk}
        confirmLoading={confirmLoading}
        onCancel={handleModalCancel}
        cancelText={t('misc.cancel')}
        okText={t('misc.confirm')}
      >
        <p>
          <Trans t={t} i18nKey="consumer.deleteConfirmation">
            确定删除 <span style={{ color: '#0070cc' }}>{{ currentConsumerName: (currentConsumer && currentConsumer.name) || '' }}</span> 吗？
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
