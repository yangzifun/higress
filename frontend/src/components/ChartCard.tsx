import { Card } from 'antd';
import type { CSSProperties, ReactNode } from 'react';

export interface ChartCardProps {
  title: string;
  extra?: ReactNode;
  description?: string;
  children: ReactNode;
  style?: CSSProperties;
}

const CARD_SHADOW = '0 1px 2px rgba(0,0,0,.04), 0 4px 12px rgba(0,0,0,.06)';

const ChartCard = ({ title, extra, description, children, style }: ChartCardProps) => {
  return (
    <Card
      variant="borderless"
      style={{ borderRadius: 12, boxShadow: CARD_SHADOW, ...style }}
      styles={{ body: { padding: 16 } }}
    >
      <div
        style={{
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          gap: 12,
          marginBottom: 12,
        }}
      >
        <div style={{ fontSize: 15, fontWeight: 600, color: '#1f2733' }}>{title}</div>
        {extra ? <div style={{ display: 'flex', alignItems: 'center' }}>{extra}</div> : null}
      </div>
      {description ? (
        <div style={{ fontSize: 12, color: '#8a94a6', marginBottom: 12, lineHeight: 1.5 }}>{description}</div>
      ) : null}
      {children}
    </Card>
  );
};

export default ChartCard;
export { ChartCard };
