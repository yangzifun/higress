import { Checkbox, Form, Row, Col, Switch, Radio, InputNumber, Input } from 'antd';
import { useEffect, forwardRef, useImperativeHandle } from 'react';
import { useTranslation } from 'react-i18next';
import { GUTTER } from '@/components/tokens';
// 缺失的 ./index.module.css 导入已删除（文件不存在且 styles 零引用，§3.19）

const { TextArea } = Input;

const defaultCorsData = {
  enabled: false,
  maxAge: 86400,
  allowMethods: ['GET', 'PUT', 'POST', 'HEAD', 'DELETE', 'PATCH', 'OPTIONS'],
  exposeHeaders: ['*'],
  allowCredentials: 'true',
  allowOrigins: ['*'],
  allowHeaders: ['*'],
};

const Cors = forwardRef((props, ref) => {
  const { t } = useTranslation();
  const data = props?.data || {};
  const [form] = Form.useForm();

  const list = ['GET', 'POST', 'PUT', 'DELETE', 'HEAD', 'OPTIONS', 'PATCH'];

  useEffect(() => {
    let initData = defaultCorsData;

    if (data?.cors?.enabled != null) {
      initData = data?.cors;
    }

    const { enabled, maxAge, allowMethods, exposeHeaders, allowCredentials, allowOrigins, allowHeaders } = initData;

    form.setFieldsValue({
      allowOrigins: allowOrigins?.join(';') || '',
      allowHeaders: allowHeaders?.join(';') || '',
      allowMethods,
      exposeHeaders: exposeHeaders?.join(';') || '',
      allowCredentials,
      maxAge,
      enabled,
    });
  }, []);

  const onSubmit = async () => {
    await form.validateFields();
    const formData = form.getFieldsValue();

    return {
      cors: {
        enabled: !!formData.enabled,
        // Radio 值为字符串 'true'/'false'，按语义转布尔（'false' 不再被 !! 误判为 true）
        allowCredentials: formData.allowCredentials === true || formData.allowCredentials === 'true',
        allowHeaders: formData.allowHeaders ? formData.allowHeaders?.split(';') : null,
        allowMethods: formData.allowMethods?.length ? formData.allowMethods : null,
        allowOrigins: formData.allowOrigins?.length ? formData.allowOrigins?.split(';') : null,
        exposeHeaders: formData.exposeHeaders?.length ? formData.exposeHeaders?.split(';') : null,
        maxAge: formData?.maxAge || null,
      },
    };
  };

  useImperativeHandle(ref, () => ({
    submit: onSubmit,
  }));

  return (
    <div>
      {/* Form horizontal→vertical（继承全局 optional，§3.19）；labelCol/wrapperCol 横向占位一并移除 */}
      <Form name="basic" form={form} autoComplete="off" layout="vertical">
        <Form.Item label={t('plugins.configForm.enableStatus')} name="enabled" valuePropName="checked">
          <Switch />
        </Form.Item>
        <Form.Item
          label={t('plugins.builtIns.cors.allowOrigins')}
          name="allowOrigins"
          rules={[{ required: true, message: t('plugins.builtIns.cors.allowOriginsRequired') || '' }]}
        >
          <TextArea />
        </Form.Item>
        <Form.Item
          label={t('plugins.builtIns.cors.allowMethods')}
          name="allowMethods"
          rules={[{ required: true, message: t('plugins.builtIns.cors.allowMethodsRequired') || '' }]}
        >
          <Checkbox.Group>
            <Row gutter={GUTTER}>
              {list.map((item) => {
                return (
                  <Col xs={12} sm={8} key={item}>
                    {/* 行高对齐控件高 34（§1.2） */}
                    <Checkbox value={item} style={{ lineHeight: '34px' }}>
                      {item}
                    </Checkbox>
                  </Col>
                );
              })}
            </Row>
          </Checkbox.Group>
        </Form.Item>

        <Form.Item
          label={t('plugins.builtIns.cors.allowHeaders')}
          name="allowHeaders"
          rules={[{ required: true, message: t('plugins.builtIns.cors.allowHeadersRequired') || '' }]}
        >
          <TextArea />
        </Form.Item>
        <Form.Item
          label={t('plugins.builtIns.cors.exposeHeaders')}
          name="exposeHeaders"
          rules={[{ required: true, message: t('plugins.builtIns.cors.exposeHeadersRequired') || '' }]}
        >
          <TextArea />
        </Form.Item>
        <Form.Item
          label={t('plugins.builtIns.cors.allowCredentials')}
          name="allowCredentials"
          initialValue="true"
        >
          {/* Radio.Group 由 Form 受控（initialValue 替代 defaultValue）；valuePropName 用默认 value */}
          <Radio.Group>
            <Radio value="true">{t('plugins.builtIns.cors.allow')}</Radio>
            <Radio value="false">{t('plugins.builtIns.cors.disallow')}</Radio>
          </Radio.Group>
        </Form.Item>
        <Form.Item
          label={t('plugins.builtIns.cors.maxAge')}
          name="maxAge"
          rules={[{ required: true, message: t('plugins.builtIns.cors.maxAgeRequired') || '' }]}
        >
          <InputNumber addonAfter={t('misc.seconds')} />
        </Form.Item>
      </Form>
    </div>
  );
});

export default Cors;
