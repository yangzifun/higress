import { logout } from '@/services';
import store from '@/store';
import { clearConfigDraft } from '@/utils/configDraft';
import { LockOutlined, LogoutOutlined } from '@ant-design/icons';
import { Avatar, Dropdown } from 'antd';
import { definePageConfig, history } from 'ice';
import type { MenuInfo } from 'rc-menu/lib/interface';
import React, { useCallback } from 'react';
import { useTranslation } from 'react-i18next';
import styles from './index.module.css';

interface AvatarDropdownProps {
  name: string;
  avatar: string;
}

const AvatarDropdown: React.FC<AvatarDropdownProps> = ({ name, avatar }) => {
  const [userState, userDispatcher] = store.useModel('user');

  const { t } = useTranslation();

  const doLogout = async () => {
    await logout();
    const pathname = history?.location?.pathname;
    history?.push({
      pathname: '/login',
      search: pathname ? `redirect=${pathname}` : '',
    });
  };

  const onLogoutClick = useCallback((event: MenuInfo) => {
    clearConfigDraft(userState.currentUser.name);
    userDispatcher.updateCurrentUser({});
    doLogout();
  }, [userState.currentUser.name]);

  const onChangePasswordClick = useCallback((event: MenuInfo) => {
    history?.push(`/user/changePassword`);
  }, []);

  const menu = {
    items: [
      {
        key: 'changePassword',
        label: t('user.changePassword.title'),
        icon: <LockOutlined />,
        onClick: onChangePasswordClick,
        className: styles.menu,
      },
      {
        key: 'logout',
        label: t('misc.logout'),
        icon: <LogoutOutlined />,
        onClick: onLogoutClick,
        className: styles.menu,
      },
    ],
  };
  return (
    <Dropdown menu={menu}>
      <span
        className={`${styles.action} ${styles.account}`}
        role="button"
        tabIndex={0}
        aria-haspopup="menu"
        aria-label={name}
        onKeyDown={(e) => {
          // span 触发器非原生按钮：Enter/Space 模拟点击打开菜单（键盘可达）
          if (e.key === 'Enter' || e.key === ' ') {
            e.preventDefault();
            e.currentTarget.click();
          }
        }}
      >
        <Avatar
          size="small"
          className={styles.avatar}
          src={avatar || '/avatar.png'}
          alt="avatar"
        />
        <span>{name}</span>
      </span>
    </Dropdown>
  );
};

export default AvatarDropdown;
