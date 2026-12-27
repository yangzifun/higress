/* eslint-disable */
// @ts-nocheck
import { TlsCertificate, TlsCertificateResponse } from '@/interfaces/tls-certificate';
import { addTlsCertificate, deleteTlsCertificate, getTlsCertificates, updateTlsCertificate } from '@/services';
import { ExclamationCircleOutlined, RedoOutlined } from '@ant-design/icons';
import { PageContainer } from '@ant-design/pro-components';
import { useRequest } from 'ahooks';
import { Button, Card, ConfigProvider, Drawer, Form, Modal, Space, Table, Tag, Tooltip } from 'antd';
import dayjs from 'dayjs';
import React, { useEffect, useRef, useState } from 'react';
import { useTranslation, Trans } from 'react-i18next';
import TlsCertificateForm from './components/TlsCertificateForm';

const CARD_SHADOW = '0 1px 2px rgba(0,0,0,.04), 0 4px 12px rgba(0,0,0,.06)';

const DATE_TIME_FORMAT = 'YYYY-MM-DD HH:mm';

const formatDateTime = (value?: string) => {
  if (!value) {
    return '-';
  }
  const time = dayjs(value);
  return time.isValid() ? time.format(DATE_TIME_FORMAT) : value;
};

const getValidityStatus = (value?: string) => {
  if (!value) {
    return null;
  }
  const end = dayjs(value);
  if (!end.isValid()) {
    return null;
  }
  const now = dayjs();
  if (end.isBefore(now)) {
    return { color: 'red', label: '已过期' };
  }
  if (end.diff(now, 'day') <= 30) {
    return { color: 'orange', label: '临期' };
  }
  return { color: 'green', label: '正常' };
};

const TlsCertificateList: React.FC = () => {
  const { t } = useTranslation();

  const columns = [
    {
      title: t('tlsCertificate.columns.name'),
      dataIndex: 'name',
      key: 'name',
      ellipsis: true,
    },
    {
      title: t('tlsCertificate.columns.domains'),
      dataIndex: 'domains',
      key: 'domains',
      ellipsis: { showTitle: false },
      render: (value) => (value ? (
        <Tooltip placement="topLeft" title={value}>
          {value}
        </Tooltip>
      ) : '-'),
    },
    {
      title: t('tlsCertificate.columns.validityStart'),
      dataIndex: 'validityStart',
      key: 'validityStart',
      render: (value) => formatDateTime(value),
    },
    {
      title: t('tlsCertificate.columns.validityEnd'),
      dataIndex: 'validityEnd',
      key: 'validityEnd',
      render: (value) => {
        const status = getValidityStatus(value);
        return (
          <Space size={4}>
            <span>{formatDateTime(value)}</span>
            {status && <Tag color={status.color}>{status.label}</Tag>}
          </Space>
        );
      },
    },
    {
      title: t('tlsCertificate.columns.action'),
      dataIndex: 'action',
      key: 'action',
      width: 140,
      align: 'center',
      render: (_, record) => (
        <Space size="small">
          <a onClick={() => onEditDrawer(record)}>{t('misc.edit')}</a>
          <a onClick={() => onShowModal(record)}>{t('misc.delete')}</a>
        </Space>
      ),
    },
  ];

  const [form] = Form.useForm();
  const formRef = useRef(null);
  const [dataSource, setDataSource] = useState<TlsCertificate[]>([]);
  const [currentTlsCertificate, setCurrentTlsCertificate] = useState<TlsCertificate | null>();
  const [openDrawer, setOpenDrawer] = useState(false);
  const [openModal, setOpenModal] = useState(false);
  const [confirmLoading, setConfirmLoading] = useState(false);

  const getTlsCertificateList = async (): Promise<TlsCertificateResponse> => (getTlsCertificates());
  const { loading, run, refresh } = useRequest(getTlsCertificateList, {
    manual: true,
    onSuccess: (result: TlsCertificate[], params) => {
      const _dataSource = result || [];
      _dataSource.forEach(i => {
        i.domains && Array.isArray(i.domains) && i.domains.length > 0 && (i.domains = i.domains.join(', '))
      });
      setDataSource(_dataSource);
    },
  });

  useEffect(() => {
    run();
  }, []);

  const onEditDrawer = (tlsCertificate: TlsCertificate) => {
    setCurrentTlsCertificate(tlsCertificate);
    setOpenDrawer(true);
  };

  const onShowDrawer = () => {
    setOpenDrawer(true);
    setCurrentTlsCertificate(null);
  };

  const handleDrawerOK = async () => {
    try {
      const values: TlsCertificate = formRef.current && await formRef.current.handleSubmit();
      const { name, cert, key } = values;
      const data = { name, cert, key };
      if (currentTlsCertificate) {
        await updateTlsCertificate({ version: currentTlsCertificate.version, ...data } as TlsCertificate);
      } else {
        await addTlsCertificate(data as TlsCertificate);
      }
      setOpenDrawer(false);
      refresh();
    } catch (errInfo) {
      console.log('Save failed:', errInfo);
    }
  };

  const handleDrawerCancel = () => {
    setOpenDrawer(false);
    setCurrentTlsCertificate(null);
  };

  const onShowModal = (tlsCertificate: TlsCertificate) => {
    setCurrentTlsCertificate(tlsCertificate);
    setOpenModal(true);
  };

  const handleModalOk = async () => {
    if (!currentTlsCertificate) {
      return;
    }
    setConfirmLoading(true);
    await deleteTlsCertificate(currentTlsCertificate.name);
    setConfirmLoading(false);
    setOpenModal(false);
    refresh();
  };

  const handleModalCancel = () => {
    setOpenModal(false);
    setCurrentTlsCertificate(null);
  };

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
      >
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'flex-end', gap: 8, flexWrap: 'wrap' }}>
          <Button
            type="primary"
            onClick={onShowDrawer}
          >
            {t('tlsCertificate.createTlsCertificate')}
          </Button>
          <Button
            shape="circle"
            icon={<RedoOutlined />}
            onClick={refresh}
            aria-label={t('misc.refresh', '刷新')}
            title={t('misc.refresh', '刷新')}
          />
        </div>
      </Form>
      <ConfigProvider theme={{ components: { Table: { headerBg: '#f5f7fa', rowHoverBg: '#e6f4ff' } } }}>
        <Card variant="borderless" style={{ borderRadius: 12, boxShadow: CARD_SHADOW }} styles={{ body: { padding: 16 } }}>
          <Table
            loading={loading}
            dataSource={dataSource}
            columns={columns}
            pagination={false}
            rowKey="name"
            size="middle"
          />
        </Card>
      </ConfigProvider>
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
          <Trans t={t} i18nKey="tlsCertificate.deleteConfirmation">
            确定删除 <span style={{ color: '#0070cc' }}>{{ currentTlsCertificateName: (currentTlsCertificate && currentTlsCertificate.name) || '' }}</span> 吗？
          </Trans>
        </p>
      </Modal>
      <Drawer
        title={t(currentTlsCertificate ? 'tlsCertificate.editTlsCertificate' : 'tlsCertificate.createTlsCertificate')}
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
        <TlsCertificateForm ref={formRef} value={currentTlsCertificate} />
      </Drawer>
    </PageContainer>
  );
};

export default TlsCertificateList;
