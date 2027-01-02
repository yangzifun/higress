import { Card } from 'antd';
import type { CSSProperties, ReactNode } from 'react';
import { useEffect, useRef } from 'react';

export type StatCardTone = 'blue' | 'green' | 'orange' | 'purple' | 'cyan' | 'red';

export interface StatCardProps {
  icon: ReactNode;
  tone?: StatCardTone;
  title: string;
  value: ReactNode;
  subnote?: string;
}

const TONE_STYLES: Record<StatCardTone, { bg: string; color: string }> = {
  blue: { bg: 'var(--hg-accent-soft)', color: 'var(--hg-accent)' },
  green: { bg: '#f6ffed', color: '#52c41a' },
  orange: { bg: '#fff7e6', color: '#fa8c16' },
  purple: { bg: '#f9f0ff', color: '#722ed1' },
  cyan: { bg: '#e6fffb', color: '#13c2c2' },
  red: { bg: '#fff1f0', color: '#ff4d4f' },
};

const CARD_SHADOW = 'var(--hg-card-shadow)';

const VALUE_FONT_MAX = 26;
const VALUE_FONT_MIN = 14;

const StatCard = ({ icon, tone = 'blue', title, value, subnote }: StatCardProps) => {
  const toneStyle = TONE_STYLES[tone] || TONE_STYLES.blue;
  const valueRef = useRef<HTMLDivElement>(null);

  // Keep value + unit on a single line: shrink the font until it fits the card width.
  useEffect(() => {
    const el = valueRef.current;
    if (!el) return undefined;
    const fit = () => {
      let size = VALUE_FONT_MAX;
      el.style.fontSize = `${size}px`;
      while (size > VALUE_FONT_MIN && el.scrollWidth > el.clientWidth) {
        size -= 1;
        el.style.fontSize = `${size}px`;
      }
    };
    fit();
    if (typeof ResizeObserver === 'undefined') return undefined;
    const observer = new ResizeObserver(fit);
    observer.observe(el);
    return () => observer.disconnect();
  }, [value]);

  const iconBox: CSSProperties = {
    width: 40,
    height: 40,
    flexShrink: 0,
    borderRadius: 8,
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'center',
    background: toneStyle.bg,
    color: toneStyle.color,
    fontSize: 20,
  };
  return (
    <Card
      variant="borderless"
      style={{ borderRadius: 'var(--hg-radius)', boxShadow: CARD_SHADOW, height: '100%' }}
      styles={{ body: { padding: 20, height: '100%' } }}
    >
      <div style={{ display: 'flex', alignItems: 'center', gap: 12, height: '100%' }}>
        <div style={iconBox} aria-hidden="true">{icon}</div>
        <div style={{ minWidth: 0, flex: 1 }}>
          <div style={{ fontSize: 12, color: 'var(--hg-text-muted)', lineHeight: 1.4 }}>{title}</div>
          <div
            ref={valueRef}
            style={{
              fontSize: VALUE_FONT_MAX,
              fontWeight: 700,
              color: 'var(--hg-text)',
              lineHeight: 1.25,
              margin: '2px 0',
              whiteSpace: 'nowrap',
              overflow: 'hidden',
              textOverflow: 'ellipsis',
              fontVariantNumeric: 'tabular-nums',
            }}
          >
            {value}
          </div>
          {subnote ? <div style={{ fontSize: 12, color: 'var(--hg-text-muted)', lineHeight: 1.4 }}>{subnote}</div> : null}
        </div>
      </div>
    </Card>
  );
};

export default StatCard;
export { StatCard };
