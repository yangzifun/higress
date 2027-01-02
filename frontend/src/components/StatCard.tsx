import { Card } from 'antd';
import type { CSSProperties, ReactNode } from 'react';
import { useEffect, useRef } from 'react';
import { BODY_PAD, CARD_RADIUS, CARD_SHADOW } from './tokens';

export type StatCardTone = 'blue' | 'green' | 'orange' | 'purple' | 'cyan' | 'red';

export interface StatCardProps {
  icon: ReactNode;
  tone?: StatCardTone;
  title: string;
  value: ReactNode;
  subnote?: string;
}

// tone 一律走语义 CSS 变量（global.css :root / dark 双档定义），深色自动适配；
// 回退值为契约浅色语义色，保证变量缺失时仍可读。
const TONE_STYLES: Record<StatCardTone, { bg: string; color: string }> = {
  blue: { bg: 'var(--hg-accent-soft)', color: 'var(--hg-accent)' },
  green: { bg: 'var(--hg-success-soft, rgba(26, 127, 75, 0.12))', color: 'var(--hg-success, #1a7f4b)' },
  orange: { bg: 'var(--hg-warning-soft, rgba(150, 90, 0, 0.12))', color: 'var(--hg-warning, #965a00)' },
  purple: { bg: 'var(--hg-purple-soft, rgba(114, 46, 209, 0.10))', color: 'var(--hg-purple, #722ed1)' },
  cyan: { bg: 'var(--hg-cyan-soft, rgba(19, 194, 194, 0.12))', color: 'var(--hg-cyan, #13c2c2)' },
  red: { bg: 'var(--hg-error-soft, rgba(207, 19, 34, 0.10))', color: 'var(--hg-error, #cf1322)' },
};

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
    borderRadius: CARD_RADIUS, // 圆角全档 12（§1.2）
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
      styles={{ body: { padding: BODY_PAD, height: '100%' } }}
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
