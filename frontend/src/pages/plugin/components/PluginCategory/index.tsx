import { WasmPluginData } from '@/interfaces/route';
import { GUTTER } from '@/components/tokens';
import { Empty, Row, Collapse } from 'antd';
import { useMemo } from 'react';
import { useTranslation } from 'react-i18next';
import { CaretRightOutlined } from '@ant-design/icons';
import styles from './index.module.css';

interface CategoryItem {
  key: string;
  label: string;
}

interface Props {
  pluginList: WasmPluginData[];
  renderPluginItem: (item: WasmPluginData) => React.ReactNode;
  categoryList: CategoryItem[];
  emptyText?: React.ReactNode;
}

const PluginCategory = (props: Props) => {
  const { t } = useTranslation();
  const { pluginList, renderPluginItem, categoryList = [], emptyText } = props;

  // Group plugins by category
  const groupedPlugins = useMemo(() => {
    const grouped: Record<string, WasmPluginData[]> = {};
    pluginList.forEach(plugin => {
      const category = plugin.category || 'custom';
      if (!grouped[category]) {
        grouped[category] = [];
      }
      grouped[category].push(plugin);
    });

    return grouped;
  }, [pluginList, categoryList]);

  // 仅保留有匹配插件的分类：分类下无匹配插件时隐藏，全部无匹配时展示空态。
  const visibleCategories = useMemo(
    () => categoryList.filter(category => (groupedPlugins[category.key] || []).length > 0),
    [categoryList, groupedPlugins],
  );

  return (
    <div className={styles.categoryContainer}>
      {visibleCategories.length > 0 ? (
        // 统一 items API（弃 Collapse.Panel 弃用写法，§5.8）；头样式走 css 变量（16/600/radius12）
        <Collapse
          defaultActiveKey={categoryList.map(item => item.key)}
          ghost
          expandIconPosition="start"
          bordered={false}
          expandIcon={({ isActive }) => (
            <CaretRightOutlined
              rotate={isActive ? 90 : 0}
              style={{ fontSize: '12px', marginRight: '4px' }}
            />
          )}
          items={visibleCategories.map(category => ({
            key: category.key,
            label: category.label,
            className: styles.categoryPanel,
            children: (
              <div className={styles.categoryContent}>
                <Row gutter={GUTTER}>
                  {groupedPlugins[category.key].map(item => renderPluginItem(item))}
                </Row>
              </div>
            ),
          }))}
        />
      ) : (
        <div className={styles.emptyCategory}>
          {/* 空态统一 Empty simple + 固定高（§1.3.6） */}
          <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} className="hg-empty-list" description={emptyText ?? t('plugins.noPlugins')} />
        </div>
      )}
    </div>
  );
};

export default PluginCategory;
