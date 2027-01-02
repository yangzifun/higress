import i18n, { lngs } from '@/i18n';
import { Dropdown } from 'antd';
import type { MenuProps } from 'antd';
import React, { useCallback } from 'react';
import { useTranslation } from 'react-i18next';
import styles from './index.module.css';

// 语言切换：统一 antd Dropdown（中/英两项），点击切换 i18n 并持久化（保持原 i18n 调用）。
const LanguageDropdown: React.FC = () => {
  // useTranslation 订阅语言变化，切换后触发器文案随之刷新。
  const { i18n: i18nInstance } = useTranslation();
  // 语言码归一化：检测器可能给出 zh/en 短码，统一映射到 lngs 的 zh-CN/en-US。
  const isEn = (i18nInstance.language || '').toLowerCase().startsWith('en');
  const currentCode = isEn ? 'en-US' : 'zh-CN';
  const currentLng = lngs.find((l) => l.code === currentCode) || lngs[0];

  const handleMenuClick = useCallback(({ key }: { key: string }) => {
    i18n.changeLanguage(key);
    localStorage.setItem('i18nextLng', key);
  }, []);

  // 中/英两项（switchText + 语言本名），选中态高亮当前语言。
  const items: MenuProps['items'] = lngs.map((l) => ({
    key: l.code,
    label: `${l.switchText} · ${l.nativeName}`,
  }));

  return (
    <Dropdown
      menu={{ items, selectable: true, selectedKeys: [currentCode], onClick: handleMenuClick }}
      trigger={['click']}
    >
      <span
        className={styles['language-switch']}
        role="button"
        tabIndex={0}
        aria-haspopup="menu"
        aria-label="切换语言 / Switch language"
        onKeyDown={(e) => {
          // span 触发器非原生按钮：Enter/Space 模拟点击打开菜单（键盘可达）
          if (e.key === 'Enter' || e.key === ' ') {
            e.preventDefault();
            e.currentTarget.click();
          }
        }}
      >
        {currentLng.switchText}
      </span>
    </Dropdown>
  );
};

export default LanguageDropdown;
