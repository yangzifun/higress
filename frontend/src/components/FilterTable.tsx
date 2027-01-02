// 列表表格统一原语（峰巢对齐）。
// 两种筛选形态：
//  1) headerFilters（推荐，峰巢形态）：{ 列key: 控件 } 注入对应列头的漏斗下拉（filterDropdown），
//     筛选控件集成在列头内，不占用独立筛选带；全局关键字搜索放 ListToolbar 左侧。
//  2) filterBar（兼容旧用法）：thead 首行独立筛选带，与列名同色块。
// 空态默认 Empty simple + 固定高 160；size 默认 middle。
import { FilterOutlined } from '@ant-design/icons';
import { Empty, Table } from 'antd';
import React, { createContext, useContext } from 'react';
import { FILTER_PAD } from './tokens';

const DEFAULT_LOCALE = {
  emptyText: <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} className="hg-empty-list" />,
};

interface FilterContextValue {
  filterBar: React.ReactNode;
  colSpan: number;
}

const FilterContext = createContext<FilterContextValue>({ filterBar: null, colSpan: 1 });

// 稳定组件引用（模块级），避免筛选输入触发 header 重新挂载导致焦点/下拉丢失。
const HeaderWrapper = ({ children, ...rest }: any) => {
  const { filterBar, colSpan } = useContext(FilterContext);
  return (
    <thead {...rest}>
      {filterBar ? (
        <tr className="hg-table-filter-row">
          <th
            colSpan={colSpan}
            style={{
              padding: `${FILTER_PAD}px 12px 0`,
              borderBottom: 'none',
              fontWeight: 400,
              textAlign: 'left',
              fontSize: 13,
            }}
          >
            {filterBar}
          </th>
        </tr>
      ) : null}
      {children}
    </thead>
  );
};

const countLeafColumns = (columns: any[]): number => {
  if (!Array.isArray(columns)) return 0;
  return columns.reduce((sum, col) => {
    if (!col || col.hidden) return sum;
    if (Array.isArray(col.children)) return sum + countLeafColumns(col.children);
    return sum + 1;
  }, 0);
};

// 列头漏斗下拉面板：内嵌自定义控件（Select/Input 等），客户端过滤由调用方状态驱动。
const ColFilterPanel = ({ children }: any) => (
  <div className="hg-col-filter" style={{ padding: 8, minWidth: 160 }}>
    {children}
  </div>
);

const FilterTable = ({ filterBar, headerFilters, components, columns, expandable, rowSelection, locale, ...rest }: any) => {
  // 峰巢形态：把控件注入对应列头（filterDropdown + 漏斗图标）。
  let mergedColumns = columns;
  if (headerFilters && Array.isArray(columns)) {
    mergedColumns = columns.map((col: any) => {
      if (!col) return col;
      const key = col.key ?? col.dataIndex;
      const node = typeof key === 'string' ? headerFilters[key] : undefined;
      if (!node) return col;
      return {
        ...col,
        filterDropdown: () => <ColFilterPanel>{node}</ColFilterPanel>,
        filterIcon: (filtered: boolean) => (
          <FilterOutlined style={{ color: filtered ? 'var(--hg-accent, #1f6feb)' : undefined }} />
        ),
      };
    });
  }
  const mergedComponents = filterBar
    ? { ...(components || {}), header: { ...((components && components.header) || {}), wrapper: HeaderWrapper } }
    : components;
  const mergedLocale = { ...DEFAULT_LOCALE, ...(locale || {}) };
  if (!filterBar) {
    return <Table size="middle" components={mergedComponents} columns={mergedColumns} expandable={expandable} rowSelection={rowSelection} locale={mergedLocale} {...rest} />;
  }
  const colSpan = countLeafColumns(columns) + (expandable ? 1 : 0) + (rowSelection ? 1 : 0);
  return (
    <FilterContext.Provider value={{ filterBar, colSpan }}>
      <Table size="middle" components={mergedComponents} columns={mergedColumns} expandable={expandable} rowSelection={rowSelection} locale={mergedLocale} {...rest} />
    </FilterContext.Provider>
  );
};

export default FilterTable;
