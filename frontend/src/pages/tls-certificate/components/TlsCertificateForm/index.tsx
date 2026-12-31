import { OptionItem } from '@/interfaces/common';
import { suggestCertName } from '@/services/tls-certificate';
import { Form, Input, Select, DatePicker } from 'antd';
import React, { forwardRef, useEffect, useImperativeHandle, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';

const TlsCertificateForm: React.FC = forwardRef((props, ref) => {
  const { t } = useTranslation();
  const { value } = props;
  const [form] = Form.useForm();
  // 名称自动生成：创建态预填 cert-<ts>；粘贴证书后按域名推导（用户手动改过名称则不再覆盖）。
  const nameTouched = useRef(false);
  const suggestTimer = useRef<any>(null);

  useEffect(() => {
    form.resetFields();
    nameTouched.current = false;
    if (value) {
      const { name, cert, key } = value;
      form.setFieldsValue({ name, cert, key });
    } else {
      form.setFieldsValue({ name: 'cert-' + Date.now().toString(36) });
    }
  }, [value]);

  const onCertChange = (e: any) => {
    const cert = e?.target?.value || '';
    if (value || nameTouched.current) return;
    if (suggestTimer.current) clearTimeout(suggestTimer.current);
    if (!/BEGIN CERTIFICATE/.test(cert)) return;
    suggestTimer.current = setTimeout(async () => {
      try {
        const res = await suggestCertName(cert);
        if (res?.name && !nameTouched.current) form.setFieldsValue({ name: res.name });
      } catch (err) { /* 推导失败保留预填名称 */ }
    }, 500);
  };

  useImperativeHandle(ref, () => ({
    reset: () => form.resetFields(),
    handleSubmit: () => (form.validateFields()),
  }));

  return (
    <Form
      form={form}
      layout="vertical"
    >
      <Form.Item
        label={t('tlsCertificate.tlsCertificateForm.name')}
        required
        name="name"
        tooltip={t('tlsCertificate.tlsCertificateForm.nameTooltip')}
        rules={[
          {
            required: true,
            message: t('tlsCertificate.tlsCertificateForm.nameRequired'),
          },
        ]}
      >
        <Input
          showCount
          allowClear
          disabled={value}
          maxLength={256}
          placeholder={t('tlsCertificate.tlsCertificateForm.namePlaceholder')}
          onChange={() => { nameTouched.current = true; }}
        />
      </Form.Item>
      {
        value &&
        <Form.Item>
          {t('tlsCertificate.tlsCertificateForm.infoSecNote')}
        </Form.Item>
      }
      <Form.Item
        label={t('tlsCertificate.tlsCertificateForm.cert')}
        required
        name="cert"
        rules={[
          {
            required: true,
            message: t('tlsCertificate.tlsCertificateForm.certRequired'),
          },
        ]}
      >
        <Input.TextArea
          rows={6}
          allowClear
          placeholder={t('tlsCertificate.tlsCertificateForm.certPlaceholder')}
          onChange={onCertChange}
        />
      </Form.Item>
      <Form.Item
        label={t('tlsCertificate.tlsCertificateForm.key')}
        required
        name="key"
        rules={[
          {
            required: true,
            message: t('tlsCertificate.tlsCertificateForm.keyRequired'),
          },
        ]}
      >
        <Input.TextArea
          rows={6}
          allowClear
          placeholder={t('tlsCertificate.tlsCertificateForm.keyPlaceholder')}
        />
      </Form.Item>
    </Form>
  );
});

export default TlsCertificateForm;
