import { OptionItem } from '@/interfaces/common';
import { DEFAULT_DOMAIN, EnableHttpsValue, Protocol } from '@/interfaces/domain';
import { TlsCertificate } from '@/interfaces/tls-certificate';
import { getTlsCertificates } from '@/services';
import { useRequest } from 'ahooks';
import { Form, Input, Select } from 'antd';
import React, { forwardRef, useEffect, useImperativeHandle, useState } from 'react';
import { useTranslation } from 'react-i18next';

const { Option } = Select;

const DomainForm: React.FC = forwardRef((props, ref) => {
  const { t } = useTranslation();

  const { value } = props;
  const [form] = Form.useForm();
  const [listeners, setListeners] = useState<string[]>([Protocol.http]);
  const [certificateOptions, setCertificateOptions] = useState<OptionItem[]>([]);
  const { data: _certificates = [] } = useRequest(getTlsCertificates);

  useEffect(() => {
    form.resetFields();
    setListeners([Protocol.http]);

    const _certificateOptions: OptionItem[] = [];
    const certificates = _certificates as TlsCertificate[];
    certificates && certificates.forEach(domain => {
      const { name } = domain;
      _certificateOptions.push({ label: name, value: name });
    });
    setCertificateOptions(_certificateOptions);

    if (value) {
      const { name, enableHttps } = value;
      const ls = enableHttps === EnableHttpsValue.off ? [Protocol.http]
        : enableHttps === EnableHttpsValue.force ? [Protocol.https]
        : [Protocol.http, Protocol.https];
      setListeners(ls);
      const values = { name, listeners: ls };
      if (value.certIdentifier) {
        Object.assign(values, { certIdentifier: value.certIdentifier });
      }
      form.setFieldsValue(values);
    }
  }, [value, _certificates]);

  useImperativeHandle(ref, () => ({
    reset: () => form.resetFields(),
    handleSubmit: () => (form.validateFields()),
  }));

  return (
    <Form
      form={form}
      layout="vertical"
    >
      {
        value?.name === DEFAULT_DOMAIN && (
          <Form.Item
            required
            label={t('domain.domainForm.name')}
          >
            <Input
              disabled={value}
              value={t('domain.defaultDomain') as string}
            />
          </Form.Item>
        ) || (
          <Form.Item
            label={t('domain.domainForm.name')}
            required
            name="name"
            tooltip={t('domain.domainForm.nameTooltip')}
            rules={[
              {
                required: true,
                pattern: /^(\*\.)?(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/,
                message: t('domain.domainForm.nameRequired'),
              },
            ]}
          >
            <Input
              showCount
              allowClear
              disabled={value}
              maxLength={63}
            />
          </Form.Item>
        )
      }
      <Form.Item
        label={t('domain.domainForm.listener')}
        required
        name="listeners"
        tooltip={t('domain.domainForm.listenerTooltip')}
        rules={[
          {
            required: true,
            message: t('domain.domainForm.listenerRequired'),
          },
        ]}
      >
        <Select
          mode="multiple"
          allowClear
          placeholder={t('domain.domainForm.listenerPlaceholder')}
          onChange={(v) => setListeners(v || [])}
        >
          <Option value={Protocol.http}>HTTP :80</Option>
          <Option value={Protocol.https}>HTTPS :443</Option>
        </Select>
      </Form.Item>
      {
        listeners.includes(Protocol.https) ? (
          <div>
            <Form.Item
              label={t('domain.domainForm.certificate')}
              required
              name="certIdentifier"
              tooltip={t('domain.domainForm.certificateTooltip')}
              rules={[
                {
                  required: true,
                  message: t('domain.domainForm.certificateRequired'),
                },
              ]}
            >
              <Select
                showSearch
                allowClear
                placeholder={t('domain.domainForm.certificatePlaceholder')}
                options={certificateOptions}
              />
            </Form.Item>
          </div>
        ) : null
      }
    </Form >
  );
});

export default DomainForm;
