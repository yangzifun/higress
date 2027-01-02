import i18n from '@/i18n';
import { CARD_RADIUS } from '@/components/tokens';
import { fetchPluginsByRoute } from '@/interfaces/route';
import { WasmPluginData } from '@/interfaces/wasm-plugin';
import { getDomainPluginInstances, getGatewayRouteDetail, getGlobalPluginInstances, getWasmPlugins } from '@/services';
import { EllipsisOutlined } from '@ant-design/icons';
import { useRequest } from 'ahooks';
import { Avatar, Button, Card, Col, Dropdown, Popconfirm, Tag, Tooltip } from 'antd';
import { useSearchParams } from 'ice';
import { forwardRef, useEffect, useImperativeHandle, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { getI18nValue, QueryType } from '../../utils';
import PluginCategory from '../PluginCategory';
import { BUILTIN_ROUTE_PLUGIN_LIST, DEFAULT_PLUGIN_IMG } from './constant';

const { Meta } = Card;

interface Props {
  data: Object;
  onOpen: (v: Object) => void;
  onEdit?: (v: WasmPluginData) => void;
  onDelete?: (v: string) => void;
  keyword?: string;
}

export interface ListRef {
  refresh: () => void;
}

const PluginList = forwardRef((props: Props, ref) => {
  const { t } = useTranslation();
  const { data, onOpen, onEdit, onDelete, keyword } = props;
  const [searchParams] = useSearchParams();

  const type = searchParams.get('type') || '';

  const HIDDEN_PLUGINS_BY_QUERY_TYPE = {};
  HIDDEN_PLUGINS_BY_QUERY_TYPE[QueryType.AI_ROUTE] = ['ai-proxy', 'key-auth', 'model-router', 'model-mapper'];

  const handleClickPlugin = (item) => {
    onOpen(item);
  };

  const [pluginList, setPluginList] = useState<WasmPluginData[]>([]);
  const trimmedKeyword = (keyword || '').trim();

  // 按插件 title / name / description 过滤展示的插件；仅影响展示，不改动启用、配置、删除等业务逻辑。
  const filteredPluginList = useMemo(() => {
    const kw = trimmedKeyword.toLowerCase();
    if (!kw) return pluginList;
    return pluginList.filter((plugin) => {
      const searchable = [
        getI18nValue(plugin, 'title'),
        plugin.title,
        plugin.name,
        plugin.key,
        getI18nValue(plugin, 'description'),
        plugin.description,
      ]
        .filter((v) => typeof v === 'string')
        .join(' ')
        .toLowerCase();
      return searchable.includes(kw);
    });
  }, [pluginList, trimmedKeyword]);

  const { loading, run: loadWasmPlugins } = useRequest(() => {
    return getWasmPlugins(i18n.language);
  }, {
    manual: true,
    onSuccess: async (result = []) => {
      let plugins = result || [];
      const name = searchParams.get('name');
      if (type && !name) {
        // If the type is specified but no name is provided, we cannot proceed
        return;
      }
      if (type === QueryType.ROUTE || type === QueryType.AI_ROUTE) {
        let builtInRoutePluginList = BUILTIN_ROUTE_PLUGIN_LIST;
        let routeName = name;
        if (type === QueryType.AI_ROUTE) {
          routeName = `ai-route-${routeName}.internal`;
          builtInRoutePluginList = builtInRoutePluginList.filter(p => p.enabledInAiRoute !== false);
        }
        const currentRoute = await getGatewayRouteDetail(routeName);
        if (!currentRoute) {
          plugins = builtInRoutePluginList.concat(plugins);
        } else {
          const pluginByRoutes = await fetchPluginsByRoute(currentRoute);
          const builtInPlugins: WasmPluginData[] = builtInRoutePluginList.map((plugin) => {
            const foundPlugin = pluginByRoutes.find((p) => p.name === plugin.key && p.internal);
            return {
              ...plugin,
              name: plugin.key,
              enabled: foundPlugin ? foundPlugin.enabled : false,
            };
          });
          const updatedPlugins = result.map((plugin: { name: string }) => {
            const foundPlugin = pluginByRoutes.find((p) => p.name === plugin.name);
            return {
              ...plugin,
              enabled: foundPlugin ? foundPlugin.enabled : false,
            };
          });
          plugins = builtInPlugins.concat(updatedPlugins);
        }
      } else if (type === QueryType.DOMAIN) {
        const pluginsByDomain = await getDomainPluginInstances(name);
        plugins = result.map((plugin: { name: string }) => {
          const foundPlugin = pluginsByDomain.find((p: { pluginName: string }) => p.pluginName === plugin.name);
          return {
            ...plugin,
            enabled: foundPlugin ? foundPlugin.enabled : false,
          };
        });
      } else {
        const pluginsByGlobal = await getGlobalPluginInstances();
        plugins = result.map((plugin: { name: string }) => {
          const foundPlugin = pluginsByGlobal.find((p: { pluginName: string }) => p.pluginName === plugin.name);
          return {
            ...plugin,
            enabled: foundPlugin ? foundPlugin.enabled : false,
          };
        });
      }
      const hiddenPlugins = HIDDEN_PLUGINS_BY_QUERY_TYPE[type];
      if (Array.isArray(hiddenPlugins)) {
        plugins = plugins.filter(p => !(p.builtIn && hiddenPlugins.includes(p.name)));
      }
      setPluginList(plugins);
    },
  });

  useImperativeHandle(ref, () => {
    return {
      refresh: () => {
        loadWasmPlugins();
      },
    }
  });

  useEffect(() => {
    loadWasmPlugins();
    const handler = () => loadWasmPlugins();
    i18n.on('languageChanged', handler);
    return () => {
      i18n.off('languageChanged', handler);
    };
  }, []);

  const createPluginDropdown = (plugin) => {
    if (BUILTIN_ROUTE_PLUGIN_LIST.some(p => p.key === plugin.key)) {
      return null;
    }
    const items = [
      {
        key: 'edit',
        label: (
          <span
            onClick={() => {
              onEdit?.(plugin);
            }}
          >
            {t('misc.edit')}
          </span>
        ),
      },
    ];
    if (!plugin.builtIn) {
      items.push({
        key: 'delete',
        label: (
          <Popconfirm
            title={t('plugins.deleteConfirmation')}
            onConfirm={() => {
              onDelete?.(plugin.name);
            }}
          >
            {/* 删除色走语义变量（契约 §1.3.10） */}
            <span style={{ color: 'var(--hg-error)' }}>{t('misc.delete')}</span>
          </Popconfirm>
        ),
      });
    }
    return (
      <Dropdown
        menu={{
          items,
        }}
        trigger={['click']}
      >
        {/* 裸图标触发器改 Button+Tooltip（补 aria，§3.19） */}
        <Tooltip title={t('misc.actions')}>
          <Button type="text" size="small" icon={<EllipsisOutlined />} aria-label={t('misc.actions')} />
        </Tooltip>
      </Dropdown>
    )
  };

  // Render a single plugin card
  const renderPluginItem = (item: WasmPluginData) => {
    const key = item.key || `${item.name}:${item.imageVersion}`;
    return (
      <Col span={6} key={key} xl={6} lg={12} md={12} sm={12} xs={24}>
        <Card
          hoverable
          style={{ borderRadius: CARD_RADIUS }}
        >
          <Meta
            avatar={
              <Avatar
                size={'large'}
                src={item?.icon || DEFAULT_PLUGIN_IMG}
                style={{
                  opacity: item?.icon ? '0.5' : '0.2',
                  border: '1px solid var(--hg-glass-border)',
                  padding: '8px',
                }}

              />
            }
            title={
              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
                <div style={{ flex: 1, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                  {getI18nValue(item, 'title')}
                </div>
                {
                  item.enabled && (
                    <Tag
                      color="green"
                      style={{ marginLeft: 6, fontSize: 12, lineHeight: '18px', padding: '0 6px', borderRadius: 12 }}
                    >{t('plugins.enabled')}
                    </Tag>
                  )
                }
                {
                  item.productCovered && (
                    <Tooltip title={t('plugins.productCoveredTip')}>
                      <Tag
                        color="orange"
                        style={{ marginLeft: 6, fontSize: 12, lineHeight: '18px', padding: '0 6px', borderRadius: 12 }}
                      >
                        {t('plugins.productCovered')}
                      </Tag>
                    </Tooltip>
                  )
                }
                {
                  createPluginDropdown(item)
                }
              </div>
            }
            description={
              <div
                title={getI18nValue(item, 'description')}
                style={{
                  display: '-webkit-box',
                  WebkitLineClamp: 2,
                  WebkitBoxOrient: 'vertical',
                  overflow: 'hidden',
                  // 描述统一 12px/弱文字色（契约 §1.2）；两行行高 20×2
                  height: 40,
                  lineHeight: '20px',
                  fontSize: 12,
                  color: 'var(--hg-text-muted)',
                }}
              >
                {getI18nValue(item, 'description')}
              </div>
            }
          />
          <div style={{ display: 'flex', justifyContent: 'flex-end', marginTop: 12 }}>
            {/* 配置入口去 small/ padding:0 → 默认控件高 34（§1.3.13） */}
            <Button
              type="link"
              onClick={() => handleClickPlugin(item)}
            >
              {t('misc.configure')}
            </Button>
          </div>
        </Card>
      </Col>
    );
  };

  // Get categories from translations
  const categoryKeys = [
    'route',
    'auth',
    'security',
    'traffic',
    'transform',
    'o11y',
    'custom',
  ];

  const categoryList = useMemo(() => {
    return categoryKeys.map(key => {
      const count = filteredPluginList.filter(p => (p.category || 'custom') === key).length;
      return {
        key,
        // PluginCategory renders `label` directly as a ReactNode; cast to satisfy its legacy string type.
        label: (
          <span style={{ fontWeight: 600 }}>
            {t(`plugins.categories.${key}`)}
            <Tag
              style={{
                marginLeft: 8,
                fontSize: 12,
                lineHeight: '18px',
                borderRadius: 12,
                color: 'var(--hg-info)',
                background: 'var(--hg-info-soft)',
                border: 'none',
              }}
            >
              {count}
            </Tag>
          </span>
        ) as unknown as string,
      };
    });
  }, [categoryKeys, t, filteredPluginList]);

  return (
    <PluginCategory
      pluginList={filteredPluginList}
      renderPluginItem={renderPluginItem}
      categoryList={categoryList}
      emptyText={trimmedKeyword ? `未找到匹配「${trimmedKeyword}」的插件` : undefined}
    />
  );
});

export default PluginList;
