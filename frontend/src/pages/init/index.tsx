import logo from '@/assets/logo.png';
import LanguageDropdown from '@/components/LanguageDropdown';
import { BODY_PAD, CARD_RADIUS, GAP, TITLE_SIZE } from '@/components/tokens';
import { SYSTEM_INITIALIZED } from '@/interfaces/config';
import { UserInfo } from '@/interfaces/system';
import { initialize } from '@/services/system';
import store from '@/store';
import { LockOutlined, UserOutlined } from '@ant-design/icons';
import { LoginForm, ProFormText } from '@ant-design/pro-components';
import { Card, message } from 'antd';
import { useNavigate } from 'ice';
import React, { useEffect, useRef } from 'react';
import { useTranslation } from 'react-i18next';
import styles from './index.module.css';

const Init: React.FC = () => {
  const { t } = useTranslation();

  const [configModel] = store.useModel('config');
  const navigate = useNavigate();
  // 表单实例引用：确认密码校验器内读取 password 字段（ProForm formRef 透传）
  const formRef = useRef<any>(null);

  useEffect(() => {
    const properties = configModel ? configModel.properties : {};
    if (properties[SYSTEM_INITIALIZED]) {
      navigate('/', { replace: true });
    }
  }, [configModel]);

  async function handleSubmit(values: UserInfo) {
    try {
      await initialize({
        adminUser: {
          name: values.name,
          displayName: values.name,
          password: values.password,
        },
      });
      message.success(t('init.initSuccess'));
      setTimeout(() => {
        window.location.href = '/login';
      }, 3000);
    } catch (error) {
      message.error(t('init.initFailed'));
    }
  }

  return (
    <div className={styles.container}>
      <div className={styles['language-dropdown']}>
        <LanguageDropdown />
      </div>
      {/* 与 login 统一：Card 400 / 圆角 CARD_RADIUS / body BODY_PAD / 阴影与网格走主题变量（§1.4 / §3.24） */}
      <Card
        className="higress-init-card"
        variant="borderless"
        style={{
          width: 400, // 入口卡统一宽 400（与 login 一致）
          maxWidth: 'calc(100% - 48px)',
          margin: 'auto',
          borderRadius: CARD_RADIUS,
          boxShadow: 'var(--hg-card-shadow)',
          // 网格装饰色走主题变量（浅/深自动适配），与 login 同款
          backgroundImage:
            'linear-gradient(var(--hg-grid-line) 1px, transparent 1px), linear-gradient(90deg, var(--hg-grid-line) 1px, transparent 1px)',
          backgroundSize: '24px 24px',
        }}
        styles={{ body: { padding: BODY_PAD } }}
      >
        {/* 品牌特例：logo 88 居中堆叠（与 login 同款 scoped 覆盖）；颜色走主题变量 */}
        <style>{`
          .higress-init-card .ant-pro-form-login-container .ant-pro-form-login-header {
            height: auto;
            line-height: normal;
            flex-direction: column;
            align-items: center;
            gap: 12px;
            margin-bottom: 24px;
          }
          .higress-init-card .ant-pro-form-login-container .ant-pro-form-login-logo {
            width: 88px;
            height: 88px;
            margin-inline-end: 0;
          }
          .higress-init-card .ant-pro-form-login-container .ant-pro-form-login-logo img {
            width: 100%;
            height: 100%;
            object-fit: contain;
          }
          .higress-init-card .ant-pro-form-login-container .ant-pro-form-login-title {
            font-size: 24px;
            inset-block-start: 0;
            color: var(--hg-text);
          }
        `}</style>
        <LoginForm
          title=""
          logo={<img alt="logo" src={logo} />}
          subTitle=""
          containerStyle={{ padding: 0, height: 'auto', overflow: 'visible' }}
          contentStyle={{ width: '100%', minWidth: 0, maxWidth: 'none' }}
          onFinish={async (values) => {
            await handleSubmit(values as UserInfo);
          }}
          submitter={
            {
              searchConfig: {
                submitText: t('misc.submit'),
              },
            }
          }
          formRef={formRef}
        >
          {/* rem → token：间距 GAP=16；字号走卡头阶梯 16/600，颜色走主题变量（§1.2） */}
          <h3 style={{ textAlign: 'center', marginBottom: GAP, fontSize: TITLE_SIZE, fontWeight: 600, color: 'var(--hg-text)' }}>
            {t('init.header')}
          </h3>
          {/* 控件去 size=large：继承主题 controlHeight 34（§1.3.13） */}
          <ProFormText
            name="name"
            fieldProps={{
              prefix: <UserOutlined className={'prefixIcon'} />,
            }}
            placeholder={t('init.usernamePlaceholder') || ''}
            initialValue="admin"
            rules={[
              {
                required: true,
                message: t('init.usernameRequired') || '',
              },
            ]}
          />
          <ProFormText.Password
            name="password"
            fieldProps={{
              prefix: <LockOutlined className={'prefixIcon'} />,
            }}
            placeholder={t('init.passwordPlaceholder') || ''}
            rules={[
              {
                required: true,
                message: t('init.passwordRequired') || '',
              },
            ]}
          />
          <ProFormText.Password
            name="confirmPassword"
            fieldProps={{
              prefix: <LockOutlined className={'prefixIcon'} />,
            }}
            placeholder={t('init.confirmPasswordPlaceholder') || ''}
            rules={[
              {
                required: true,
                message: t('init.confirmPasswordRequired') || '',
              },
              {
                validator(rule, value) {
                  if (!value) {
                    return Promise.resolve();
                  }
                  const password = formRef.current.getFieldValue("password");
                  if (!password || password === value) {
                    return Promise.resolve();
                  }
                  return Promise.reject(t('init.confirmPasswordMismatched'));
                },
              },
            ]}
          />
        </LoginForm>
      </Card>
    </div>
  );
};

export const getConfig = () => {
  // eslint-disable-next-line react-hooks/rules-of-hooks
  const { t } = useTranslation();
  return {
    title: t('init.title'),
  };
};

export default Init;
