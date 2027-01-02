import { Card, Spin } from 'antd';
import type { CSSProperties, ReactNode } from 'react';
import { BODY_PAD, CARD_RADIUS, CARD_SHADOW, DESC_COLOR, TITLE_SIZE } from './tokens';

// 统一区块容器：列表 / 表单 / 配置 / 说明 一律使用（ChartCard 仅用于图表）。
export interface SectionCardProps {
  title?: ReactNode;
  extra?: ReactNode;
  description?: ReactNode;
  loading?: boolean;
  children?: ReactNode;
  style?: CSSProperties;
  bodyStyle?: CSSProperties;
}

// SubSection 透明节区（替代卡中卡，契约 §1.3.5）：
// 无背景/阴影/blur、标题 14/600、顶部 1px 虚线，材质样式见 global.css .hg-subsection。
export interface SubSectionProps {
  title?: ReactNode;
  extra?: ReactNode;
  children?: ReactNode;
  style?: CSSProperties;
}

const SubSection = ({ title, extra, children, style }: SubSectionProps) => (
  <div className="hg-subsection" style={style}>
    {title ? (
      <div className="hg-subsection-title">
        <span>{title}</span>
        {extra ? <span>{extra}</span> : null}
      </div>
    ) : null}
    {children}
  </div>
);

const SectionCardBase = ({ title, extra, description, loading, children, style, bodyStyle }: SectionCardProps) => (
  <Card
    variant="borderless"
    style={{ borderRadius: CARD_RADIUS, boxShadow: CARD_SHADOW, ...style }}
    styles={{ header: { minHeight: 56 }, body: { padding: BODY_PAD, ...bodyStyle } }}
    title={title ? <span style={{ fontSize: TITLE_SIZE, fontWeight: 600, color: 'var(--hg-text)' }}>{title}</span> : undefined}
    extra={extra}
  >
    {description ? (
      <div style={{ fontSize: 12, color: DESC_COLOR, marginBottom: 12, lineHeight: 1.5 }}>{description}</div>
    ) : null}
    {/* 加载统一 Spin 包裹 children（弃 Card 骨架屏，§1.4 裁定） */}
    <Spin spinning={!!loading}>{children}</Spin>
  </Card>
);

// SectionCard.Sub：卡内透明节区（内层分组一律用它，禁止卡中卡）。
const SectionCard = Object.assign(SectionCardBase, { Sub: SubSection });

export default SectionCard;
export { SectionCard, SubSection };
