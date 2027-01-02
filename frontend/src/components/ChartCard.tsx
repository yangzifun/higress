import { Card } from 'antd';
import type { CSSProperties, ReactNode } from 'react';
import { BODY_PAD, CARD_RADIUS, CARD_SHADOW, DESC_COLOR, TITLE_SIZE } from './tokens';

export interface ChartCardProps {
  title: string;
  extra?: ReactNode;
  description?: string;
  children: ReactNode;
  style?: CSSProperties;
}

const ChartCard = ({ title, extra, description, children, style }: ChartCardProps) => {
  return (
    <Card
      variant="borderless"
      style={{ borderRadius: CARD_RADIUS, boxShadow: CARD_SHADOW, ...style }}
      styles={{ body: { padding: BODY_PAD } }}
    >
      <div
        style={{
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          gap: 12,
          marginBottom: 12,
          minHeight: 56, // 契约卡头 min-height 56（§1.2）
        }}
      >
        <div style={{ fontSize: TITLE_SIZE, fontWeight: 600, color: 'var(--hg-text)' }}>{title}</div>
        {extra ? <div style={{ display: 'flex', alignItems: 'center' }}>{extra}</div> : null}
      </div>
      {description ? (
        <div style={{ fontSize: 12, color: DESC_COLOR, marginBottom: 12, lineHeight: 1.5 }}>{description}</div>
      ) : null}
      {children}
    </Card>
  );
};

export default ChartCard;
export { ChartCard };
