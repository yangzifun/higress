import logo from '@/assets/logo.png';
import AvatarDropdown from '@/components/AvatarDropdown';
import Footer from '@/components/Footer';
import LanguageDropdown from '@/components/LanguageDropdown';
import { getMetricsHealth } from '@/services/metrics';
import store from '@/store';
import { ProLayout } from '@ant-design/pro-components';
import {
  ApiOutlined,
  AppstoreOutlined,
  BellOutlined,
  BgColorsOutlined,
  DashboardOutlined,
  DownOutlined,
  MonitorOutlined,
  ReloadOutlined,
  SecurityScanOutlined,
  ToolOutlined,
} from '@ant-design/icons';
import { useRequest } from 'ahooks';
import { useLayoutEffect, useState } from 'react';

// Local route metadata type (pro-layout v7 typing path removed in pro-components v3).
interface Route {
  path?: string;
  name?: string;
  icon?: any;
  hideFromMenu?: boolean;
  usePureLayout?: boolean;
  visiblePredicate?: (config: any) => boolean;
  routes?: Route[];
  children?: Route[];
}
import { Badge, Button, ConfigProvider, Dropdown, Popover, Result, Tooltip, theme as antdTheme } from 'antd';
import enUS from 'antd/es/locale/en_US';
import zhCN from 'antd/es/locale/zh_CN';
import { Link, Outlet, useLocation } from 'ice';
import { useTranslation } from 'react-i18next';
import styles from './layout.module.css';
import defaultProps from './_defaultProps';
import { glassComponentClassNames, glassLightTheme, midnightTheme } from '@/theme/vulnhub';

// 主题对齐 VulnHub：玻璃（浅色磨砂，默认）/ 紧凑（玻璃+紧凑算法）/ 深色（midnight 实色）。
// 旧 'default' 存储值迁移为 'glass'。
const THEME_MODES = ['glass', 'compact', 'dark'];
const THEME_LABELS: Record<string, string> = {
  glass: '玻璃',
  compact: '紧凑',
  dark: '深色',
};

// P2: sidebar groups keyed by existing route paths (paths stay unchanged).
// Only items already present in the route config are grouped; empty groups are
// skipped, so pages that do not exist yet add no menu entries. When navigation
// adds a route (e.g. /bot, /monitoring), it lands in its group automatically.
const MENU_GROUPS = [
  { key: 'overview', zh: '概览', en: 'Overview', icon: <DashboardOutlined />, paths: ['/dashboard'] },
  { key: 'traffic', zh: '流量', en: 'Traffic', icon: <ApiOutlined />, paths: ['/listeners', '/route', '/target-group'] },
  { key: 'resources', zh: '资源', en: 'Resources', icon: <AppstoreOutlined />, paths: ['/domain', '/tls-certificate', '/consumer'] },
  { key: 'security', zh: '安全', en: 'Security', icon: <SecurityScanOutlined />, paths: ['/waf', '/access', '/rate-limit', '/auth', '/bot', '/gray', '/plugin'] },
  { key: 'observability', zh: '可观测', en: 'Observability', icon: <MonitorOutlined />, paths: ['/monitoring', '/logs', '/tracing', '/alerts'] },
  { key: 'ops', zh: '运维', en: 'Operations', icon: <ToolOutlined />, paths: ['/system', '/cache', '/iac', '/audit'] },
];

function groupMenuItems(items: any[], groupLabel: (group: any) => string) {
  const buckets = new Map<string, any[]>();
  const ungrouped: any[] = [];
  const assign = (item: any) => {
    const group = MENU_GROUPS.find((g) => item.path && g.paths.indexOf(item.path) !== -1);
    if (group) {
      const bucket = buckets.get(group.key) || [];
      bucket.push(item);
      buckets.set(group.key, bucket);
    } else {
      ungrouped.push(item);
    }
  };
  items.forEach((item) => {
    if (!item.path && item.children && item.children.length) {
      // Hoist legacy submenu children (e.g. 安全防护) into the matching group.
      item.children.forEach(assign);
    } else {
      assign(item);
    }
  });
  // Non-collapsible group labels (antd Menu type=group): titles are plain section
  // headers, children always visible (no caret / no folding).
  const groupedPaths = new Set<string>();
  buckets.forEach((list) => list.forEach((it) => it.path && groupedPaths.add(it.path)));
  const groups = MENU_GROUPS
    .map((g) => ({ key: `hg-group-${g.key}`, type: 'group', name: groupLabel(g), children: buckets.get(g.key) || [] }))
    .filter((g) => g.children.length > 0);
  const rest = ungrouped.filter((it) => !(it.path && groupedPaths.has(it.path)));
  return groups.concat(rest);
}

export default function Layout() {
  const [userState] = store.useModel('user');
  const [configModel] = store.useModel('config');
  const configData = configModel.properties || {};
  const location = useLocation();
  const { t, i18n } = useTranslation();
  const [themeMode, setThemeMode] = useState<string>(() => {
    try {
      const saved = localStorage.getItem('hg-theme');
      if (saved === 'default') return 'glass';
      return saved && THEME_MODES.indexOf(saved) !== -1 ? saved : 'glass';
    } catch {
      return 'glass';
    }
  });
  const { data: health } = useRequest(getMetricsHealth, { pollingInterval: 30000 });

  const antdLocale = i18n.language === 'en-US' ? enUS : zhCN;
  const isDark = themeMode === 'dark';
  const isGlass = !isDark;
  const baseTheme = isDark ? midnightTheme : glassLightTheme;
  const themeConfig = themeMode === 'compact'
    ? { ...baseTheme, algorithm: antdTheme.compactAlgorithm }
    : baseTheme;

  // P2: expose the theme to CSS before paint — <html data-hg-theme> also covers
  // portaled overlays; colorScheme keeps native scrollbars/controls readable.
  useLayoutEffect(() => {
    document.documentElement.setAttribute('data-hg-theme', themeMode);
    document.documentElement.style.setProperty('color-scheme', isDark ? 'dark' : 'light');
  }, [themeMode, isDark]);

  if (window.frameElement) {
    // Embedded in a same-origin iframe or object
    return (<Result
      status="500"
      title={t('error.nestedFrame.title')}
      subTitle={t('error.nestedFrame.subTitle')}
    />)
  }

  const route = findRouteByPath(defaultProps.route, location.pathname);
  return (
    <ConfigProvider
      locale={antdLocale}
      theme={themeConfig}
      {...(isGlass ? glassComponentClassNames : {})}
      form={{ requiredMark: 'optional', layout: 'vertical' }}
    >
      <ProLayout
        {...defaultProps}
        className={`${styles.layout} ${route && route.usePureLayout ? '' : 'hg-with-sider'}`}
        logo={<img src={logo} alt="logo" />}
        pure={route && !!route.usePureLayout}
        title={route && route.name ? t(route.name) : ''}
        location={{
          pathname: location.pathname,
        }}
        layout="mix"
        navTheme="light"
        siderWidth={240}
        fixSiderbar
        fixedHeader
        collapsedButtonRender={false}
        menuHeaderRender={(logoDom) => (
          <div className="hg-sider-logo">
            {logoDom}
            <span className="hg-sider-logo-name">ALB 控制台</span>
          </div>
        )}
        headerTitleRender={false}
        headerContentRender={() => (
          <span className="hg-header-title">{route && route.name ? t(route.name) : ''}</span>
        )}
        actionsRender={() => [
          <Tooltip key="refresh" title="刷新页面">
            <Button
              shape="circle"
              icon={<ReloadOutlined />}
              onClick={() => window.location.reload()}
              aria-label="Refresh"
            />
          </Tooltip>,
          <Dropdown
            key="theme"
            menu={{
              items: [
                { key: 'glass', label: '玻璃' },
                { key: 'compact', label: '紧凑' },
                { key: 'dark', label: '深色' },
              ],
              selectable: true,
              selectedKeys: [themeMode],
              onClick: ({ key }) => {
                setThemeMode(key);
                try {
                  localStorage.setItem('hg-theme', key);
                } catch {
                  // storage unavailable — theme still applies for this session
                }
              },
            }}
          >
            <Button
              shape="round"
              icon={<BgColorsOutlined />}
              style={{
                display: 'inline-flex',
                alignItems: 'center',
                gap: 6,
                borderRadius: 999,
                paddingInline: 12,
                height: 34, // 契约控件高 34（胶囊 r999 为壳层豁免）
              }}
            >
              {THEME_LABELS[themeMode] || '玻璃'}
              <DownOutlined style={{ fontSize: 12 }} />
            </Button>
          </Dropdown>,
          <Popover
            key="bell"
            title="运行状态"
            trigger="click"
            content={
              <div>
                <div>网关：{health?.gatewayUp ? '正常' : '异常'}</div>
                <div>数据源：{health?.metricsUp ? '正常' : '不可用'}</div>
              </div>
            }
          >
            <Tooltip title="运行状态">
              <Button type="text" icon={<BellOutlined />} aria-label="运行状态" />
            </Tooltip>
          </Popover>,
          <LanguageDropdown key="lang" />,
          <AvatarDropdown
            key="avatar"
            avatar={userState.currentUser.avatarUrl || ''}
            name={userState.currentUser.displayName}
          />,
        ]}
        pageTitleRender={(props, defaultPageTitle) => {
          return (route && route.name ? t(route.name) : defaultPageTitle) || '';
        }}
        menu={{ defaultOpenAll: true, type: 'group' }}
        menuDataRender={(items) => {
          const wafAlertCount = readWafAlertCount();
          function filterMenuItem(item) {
            if (item.hideFromMenu) {
              return false;
            }
            if (typeof item.visiblePredicate === 'function') {
              return item.visiblePredicate(configData);
            }
            return true;
          }
          function translateMenuItem(item) {
            const translatedName = t(item.name || '');
            const isWaf = /waf/i.test(String(item.name || '')) || /waf/i.test(translatedName);
            const name = isWaf && wafAlertCount > 0
              ? (
                <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
                  {translatedName}
                  <Badge count={wafAlertCount} size="small" overflowCount={99} />
                </span>
              )
              : translatedName;
            return Object.assign({}, item, {
              name,
              children: item.children && item.children.filter(filterMenuItem).map(translateMenuItem) || null,
            })
          }
          const visibleItems = items.filter(filterMenuItem).map(translateMenuItem);
          return groupMenuItems(visibleItems, (g) => t(`menu.group.${g.key}`, i18n.language === 'en-US' ? g.en : g.zh));
        }}
        menuItemRender={(item, defaultDom) => {
          if (!item.path) {
            return defaultDom;
          }
          return <Link to={item.path}>{defaultDom}</Link>;
        }}
        footerRender={() => <Footer />}
      >
        {/* P2: keyed wrapper replays the fade-in animation on route change */}
        <div key={location.pathname} className="hg-page-fade">
          <Outlet />
        </div>
      </ProLayout>
    </ConfigProvider>
  );
}

function findRouteByPath(route: Route, pathname?: string): Route | undefined {
  if (!route || !pathname) {
    return undefined;
  }

  if (route.path === pathname) {
    return route;
  }

  const childRoutes = route.routes || route.children;
  if (childRoutes) {
    for (const child of childRoutes) {
      const matchedRoute = findRouteByPath(child, pathname);
      if (matchedRoute) {
        return matchedRoute;
      }
    }
  }
  return undefined;
}

// Read the WAF alert counter once per render (no polling). Falls back to 0.
function readWafAlertCount(): number {
  try {
    const raw = localStorage.getItem('waf-alert-count');
    const n = Number(raw);
    return Number.isFinite(n) && n > 0 ? Math.floor(n) : 0;
  } catch {
    return 0;
  }
}
