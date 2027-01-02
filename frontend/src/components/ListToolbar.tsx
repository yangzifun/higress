// 峰巢形态列表工具条：左侧全局搜索/筛选入口，右侧设置/刷新/视图切换等操作。
// 置于列表卡之上（内容顶部），与峰巢「搜索左 / 列设置右」一致。
import React from 'react';
import { GAP } from './tokens';

export interface ListToolbarProps {
  search?: React.ReactNode;
  extra?: React.ReactNode;
  style?: React.CSSProperties;
}

const ListToolbar = ({ search, extra, style }: ListToolbarProps) => (
  <div
    className="hg-list-toolbar"
    style={{
      display: 'flex',
      alignItems: 'center',
      justifyContent: 'space-between',
      gap: 12,
      flexWrap: 'wrap',
      marginBottom: GAP,
      ...style,
    }}
  >
    <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap', minWidth: 0 }}>{search}</div>
    <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>{extra}</div>
  </div>
);

export default ListToolbar;
export { ListToolbar };
