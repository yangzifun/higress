// 列表筛选统一放在表格头部（<thead> 内首行，列名之上），与列头一体呈现。
// 用法：<FilterTable filterBar={<Space>...</Space>} columns={...} dataSource={...} />
//
// 注意：筛选行单元格的 colSpan 必须等于表格实际列数（含展开列/选择列）。
// 不能用固定的 colSpan={100}：在 table-layout: fixed 下，Chrome 会按 colSpan 参与列数计算，
// 导致未显式指定 width 的列被压缩到几像素宽。
import { Empty, Table } from 'antd';
import React, { createContext, useContext } from 'react';
import { FILTER_PAD } from './tokens';

// 默认空态：Empty simple + 固定高 160（.hg-empty-list / EMPTY_H.list）；调用方可用 locale.emptyText 覆盖。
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
              // 与列名行同处一个表头色块：同灰底、无分隔线、收紧下留白，视觉上是一体的列表头。
              // 上/下留白引 FILTER_PAD token（左右 12 与列单元格对齐）。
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

// 统计叶子列数（兼容分组列）。
const countLeafColumns = (columns: any[]): number => {
  if (!Array.isArray(columns)) return 0;
  return columns.reduce((sum, col) => {
    if (!col || col.hidden) return sum;
    if (Array.isArray(col.children)) return sum + countLeafColumns(col.children);
    return sum + 1;
  }, 0);
};

const FilterTable = ({ filterBar, components, columns, expandable, rowSelection, locale, ...rest }: any) => {
  const mergedComponents = filterBar
    ? { ...(components || {}), header: { ...((components && components.header) || {}), wrapper: HeaderWrapper } }
    : components;
  // 默认 Empty simple 空态；调用方 locale（含 emptyText）优先。
  const mergedLocale = { ...DEFAULT_LOCALE, ...(locale || {}) };
  if (!filterBar) {
    // size 默认 middle（契约 §1.3.8），调用方显式 size 可覆盖。
    return <Table size="middle" components={mergedComponents} columns={columns} expandable={expandable} rowSelection={rowSelection} locale={mergedLocale} {...rest} />;
  }
  // antd 在存在 expandable / rowSelection 时会额外生成一列（展开图标列 / 勾选列），需计入 colSpan。
  const colSpan = countLeafColumns(columns) + (expandable ? 1 : 0) + (rowSelection ? 1 : 0);
  return (
    <FilterContext.Provider value={{ filterBar, colSpan }}>
      <Table size="middle" components={mergedComponents} columns={columns} expandable={expandable} rowSelection={rowSelection} locale={mergedLocale} {...rest} />
    </FilterContext.Provider>
  );
};

export default FilterTable;
