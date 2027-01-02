import SectionCard from '@/components/SectionCard';
import { MODAL_W } from '@/components/tokens';
import { ChangePasswordParams } from '@/interfaces/user';
import { changePassword } from '@/services';
import store from '@/store';
import { clearConfigDraft } from '@/utils/configDraft';
import { PageContainer } from '@ant-design/pro-components';
import { Button, Form, Input, Modal } from 'antd';
import { history } from 'ice';
import React, { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';

interface ChangePasswordFormProps {
  oldPassword: string;
  newPassword: string;
  confirmPassword: string;
}

const ChangePasswordForm: React.FC = () => {
  const [userState, userDispatcher] = store.useModel('user');
  const { t } = useTranslation();
  const [form] = Form.useForm();
  const [showSuccessModal, setShowSuccessModal] = useState(false);
  // 提交中：按钮 loading + SectionCard Spin 双重加载反馈，避免重复提交
  const [submitting, setSubmitting] = useState(false);

  const handleSubmit = async () => {
    setSubmitting(true);
    try {
      const values = (await form.validateFields()) as ChangePasswordFormProps;
      const { oldPassword, newPassword } = values;
      const data = { oldPassword, newPassword };
      await changePassword(data as ChangePasswordParams);
      setShowSuccessModal(true);
    } catch (errInfo) {
      // 校验失败或接口错误：停留在表单，错误由表项/请求层提示
      // eslint-disable-next-line no-console
      console.log('Change password failed.', errInfo);
    } finally {
      setSubmitting(false);
    }
  };

  const relogin = () => {
    clearConfigDraft(userState.currentUser.name);
    userDispatcher.updateCurrentUser({});
    history?.push(`/login`);
  };

  useEffect(() => {
    form.resetFields();
  }, [form]);

  return (
    <PageContainer>
      {/* 白底 div → SectionCard：玻璃材质/圆角/阴影/body20 走统一原语；loading 统一 Spin（§1.4） */}
      <SectionCard loading={submitting}>
        {/* horizontal → vertical（契约 §1.3 / §5.4）；单控件宽 ≤360（§1.2） */}
        <Form
          form={form}
          layout="vertical"
          style={{
            width: '100%',
            maxWidth: 360,
          }}
        >
          <Form.Item
            label={t('user.changePassword.username')}
          >
            {userState.currentUser.name}
          </Form.Item>
          <Form.Item
            label={t('user.changePassword.oldPassword')}
            required
            name="oldPassword"
            rules={[
              {
                required: true,
                message: t('user.changePassword.oldPasswordRequired'),
              },
            ]}
          >
            <Input.Password allowClear maxLength={256} />
          </Form.Item>
          <Form.Item
            label={t('user.changePassword.newPassword')}
            required
            name="newPassword"
            rules={[
              {
                required: true,
                message: t('user.changePassword.newPasswordRequired'),
              },
            ]}
          >
            <Input.Password allowClear maxLength={256} />
          </Form.Item>
          <Form.Item
            label={t('user.changePassword.confirmPassword')}
            required
            name="confirmPassword"
            rules={[
              {
                required: true,
                message: t('user.changePassword.confirmPasswordRequired'),
              },
              {
                validator(rule, value) {
                  if (!value) {
                    return Promise.resolve();
                  }
                  const newPassword = form.getFieldValue("newPassword");
                  if (!newPassword || newPassword === value) {
                    return Promise.resolve();
                  }
                  return Promise.reject(t('user.changePassword.confirmPasswordMismatched'));
                },
              }
            ]}
          >
            <Input.Password allowClear maxLength={256} />
          </Form.Item>
          <Form.Item
            style={{
              marginBottom: 0
            }}
          >
            <Button type="primary" loading={submitting} onClick={handleSubmit}>
              {t('misc.submit')}
            </Button>
          </Form.Item>
        </Form>
      </SectionCard>
      {/* 成功提示 Modal：显式宽度档 MODAL_W.form；footer 走 i18n（zh-CN 即「确定」） */}
      <Modal
        open={showSuccessModal}
        title={t('misc.information')}
        width={MODAL_W.form}
        onOk={relogin}
        onCancel={relogin}
        footer={[
          <Button key="submit" type="primary" onClick={relogin}>
            {t('misc.confirm')}
          </Button>
        ]}
      >
        <p>{t('user.changePassword.reloginPrompt')}</p>
      </Modal>
    </PageContainer>
  );
};

export default ChangePasswordForm;
