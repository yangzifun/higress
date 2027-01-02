import { Card } from 'antd';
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

const SectionCard = ({ title, extra, description, loading, children, style, bodyStyle }: SectionCardProps) => (
  <Card
    variant="borderless"
    loading={loading}
    style={{ borderRadius: CARD_RADIUS, boxShadow: CARD_SHADOW, ...style }}
    styles={{ body: { padding: BODY_PAD, ...bodyStyle } }}
    title={title ? <span style={{ fontSize: TITLE_SIZE, fontWeight: 600, color: 'var(--hg-text)' }}>{title}</span> : undefined}
    extra={extra}
  >
    {description ? (
      <div style={{ fontSize: 12, color: DESC_COLOR, marginBottom: 12, lineHeight: 1.5 }}>{description}</div>
    ) : null}
    {children}
  </Card>
);

export default SectionCard;
export { SectionCard };
