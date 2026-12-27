import logo from '@/assets/logo.png';
import LanguageDropdown from '@/components/LanguageDropdown';
import { LOGIN_PROMPT, SYSTEM_INITIALIZED } from '@/interfaces/config';
import type { LoginParams, UserInfo } from '@/interfaces/user';
import { login } from '@/services';
import store from '@/store';
import { LockOutlined, UserOutlined } from '@ant-design/icons';
import { LoginForm, ProFormCheckbox, ProFormText } from '@ant-design/pro-components';
import { Alert, Card, message } from 'antd';
import { history, useAuth, useNavigate } from 'ice';
import React, { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import styles from './index.module.css';

const Login: React.FC = () => {
  const { t } = useTranslation();

  const [loginPrompt, setLoginPrompt] = useState<string>();
  const [, userDispatcher] = store.useModel('user');
  const [configModel] = store.useModel('config');
  const [, setAuth] = useAuth();
  const navigate = useNavigate();

  useEffect(() => {
    const properties = configModel ? configModel.properties : {};
    if (!properties[SYSTEM_INITIALIZED]) {
      navigate('/init', { replace: true });
      return;
    }
    setLoginPrompt(properties[LOGIN_PROMPT]);
  }, [configModel]);

  async function updateUserInfo(user: UserInfo) {
    userDispatcher.updateCurrentUser(user);
  }

  async function handleSubmit(values: LoginParams) {
    try {
      const user = await login(values);
      // We only support admin role at the moment.
      user.type = 'admin';
      message.success(t('login.loginSuccess'));
      setAuth({
        admin: user.type === 'admin',
        user: user.type === 'user',
      });
      await updateUserInfo(user);
      const urlParams = new URL(window.location.href).searchParams;
      let redirectUrl = urlParams.get('redirect');
      if (!redirectUrl || redirectUrl === '/login') {
        redirectUrl = '/';
      }
      history?.push(redirectUrl);
      return;
    } catch (error) {
      if (error?.response?.status === 429) {
        const retryAfter = Number(error.response.headers?.['retry-after']);
        if (Number.isFinite(retryAfter) && retryAfter > 0) {
          message.error(t('login.rateLimited', { seconds: Math.ceil(retryAfter) }));
        } else {
          message.error(t('login.rateLimitedWithoutRetryAfter'));
        }
        return;
      }
      message.error(t('login.loginFailed'));
    }
  }
  return (
    <div className={styles.container}>
      <div className={styles['language-dropdown']}>
        <LanguageDropdown />
      </div>
      <Card
        className="higress-login-card"
        variant="borderless"
        style={{
          width: 400,
          maxWidth: 'calc(100% - 48px)',
          margin: 'auto',
          borderRadius: 12,
          boxShadow: '0 12px 32px rgba(15, 35, 95, 0.10), 0 2px 8px rgba(15, 35, 95, 0.04)',
          backgroundImage:
            'linear-gradient(rgba(22, 119, 255, 0.05) 1px, transparent 1px), linear-gradient(90deg, rgba(22, 119, 255, 0.05) 1px, transparent 1px)',
          backgroundSize: '24px 24px',
        }}
        styles={{ body: { padding: '32px 32px 24px' } }}
      >
        {/* Scoped overrides: enlarge logo/product name and stack them centered inside the card. */}
        <style>{`
          .higress-login-card .ant-pro-form-login-container .ant-pro-form-login-header {
            height: auto;
            line-height: normal;
            flex-direction: column;
            align-items: center;
            gap: 12px;
            margin-bottom: 24px;
          }
          .higress-login-card .ant-pro-form-login-container .ant-pro-form-login-logo {
            width: 88px;
            height: 88px;
            margin-inline-end: 0;
          }
          .higress-login-card .ant-pro-form-login-container .ant-pro-form-login-logo img {
            width: 100%;
            height: 100%;
            object-fit: contain;
          }
          .higress-login-card .ant-pro-form-login-container .ant-pro-form-login-title {
            font-size: 24px;
            inset-block-start: 0;
          }
        `}</style>
        <LoginForm
          title={t('index.title')}
          logo={<img alt="logo" src={logo} />}
          subTitle=""
          containerStyle={{ padding: 0, height: 'auto', overflow: 'visible' }}
          contentStyle={{ width: '100%', minWidth: 0, maxWidth: 'none' }}
          onFinish={async (values) => {
            await handleSubmit(values as LoginParams);
          }}
          submitter={
            {
              searchConfig: {
                submitText: t('login.buttonText'),
              },
            }
          }
        >
          <ProFormText
            name="username"
            fieldProps={{
              size: 'large',
              prefix: <UserOutlined className={'prefixIcon'} />,
            }}
            placeholder={t('login.usernamePlaceholder')}
            rules={[
              {
                required: true,
                message: t('login.usernameRequired'),
              },
            ]}
          />
          <ProFormText.Password
            name="password"
            fieldProps={{
              size: 'large',
              prefix: <LockOutlined className={'prefixIcon'} />,
            }}
            placeholder={t('login.passwordPlaceholder')}
            rules={[
              {
                required: true,
                message: t('login.passwordRequired'),
              },
            ]}
          />
          {loginPrompt && (
            <div
              style={{
                marginBottom: 24,
                textAlign: 'center',
                whiteSpace: 'pre-wrap',
              }}
            >
              {loginPrompt}
            </div>
          )}
          <div
            style={{
              marginBottom: 24,
            }}
          >
            <ProFormCheckbox noStyle name="autoLogin">
              {t('login.autoLogin')}
            </ProFormCheckbox>
            <a
              style={{
                float: 'right',
              }}
            >
              {t('login.forgotPassword')}
            </a>
          </div>
        </LoginForm>
      </Card>
    </div>
  );
};

export default Login;
