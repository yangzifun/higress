// 列表筛选统一放在表格头部（<thead> 内的首行），与列头一体呈现。
// 用法：<FilterTable filterBar={<Space>...</Space>} columns={...} dataSource={...} />
import { Table } from 'antd';
import React, { createContext, useContext } from 'react';

const FilterContext = createContext<React.ReactNode>(null);

// 稳定组件引用（模块级），避免筛选输入触发 header 重新挂载导致焦点/下拉丢失。
const HeaderWrapper = ({ children, ...rest }: any) => {
  const filterBar = useContext(FilterContext);
  return (
    <thead {...rest}>
      {filterBar ? (
        <tr className="hg-table-filter-row">
          <th
            colSpan={100}
            style={{
              padding: '8px 12px',
              background: '#fafafa',
              borderBottom: '1px solid #f0f0f0',
              fontWeight: 400,
              textAlign: 'left',
              color: '#3d4f6b',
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

const FilterTable = ({ filterBar, components, ...rest }: any) => {
  const mergedComponents = filterBar
    ? { ...(components || {}), header: { ...((components && components.header) || {}), wrapper: HeaderWrapper } }
    : components;
  if (!filterBar) {
    return <Table components={mergedComponents} {...rest} />;
  }
  return (
    <FilterContext.Provider value={filterBar}>
      <Table components={mergedComponents} {...rest} />
    </FilterContext.Provider>
  );
};

export default FilterTable;
