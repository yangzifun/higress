import type { CSSProperties } from 'react';

export interface SegmentedRangeOption {
  value: any;
  label: string;
}

export interface SegmentedRangeProps {
  value: number | string;
  onChange: (v: any) => void;
  options: SegmentedRangeOption[];
}

// Self-drawn button group: gray track (#f0f2f5, radius 8) + selected white pill (radius 6, soft shadow).
const SegmentedRange = ({ value, onChange, options }: SegmentedRangeProps) => {
  const trackStyle: CSSProperties = {
    display: 'inline-flex',
    alignItems: 'center',
    gap: 2,
    padding: 2,
    background: '#f0f2f5',
    borderRadius: 8,
  };
  return (
    <div style={trackStyle} role="group" aria-label="range selector">
      {options.map((opt) => {
        const selected = opt.value === value;
        const btnStyle: CSSProperties = {
          appearance: 'none',
          border: 'none',
          cursor: 'pointer',
          borderRadius: 6,
          padding: '4px 12px',
          fontSize: 12,
          lineHeight: 1.5,
          whiteSpace: 'nowrap',
          transition: 'background .2s, color .2s, box-shadow .2s',
          background: selected ? '#fff' : 'transparent',
          color: selected ? '#1f2733' : '#5f6b7a',
          fontWeight: selected ? 600 : 400,
          boxShadow: selected ? '0 1px 2px rgba(0,0,0,.08)' : 'none',
        };
        return (
          <button
            key={String(opt.value)}
            type="button"
            aria-pressed={selected}
            style={btnStyle}
            onClick={() => onChange(opt.value)}
          >
            {opt.label}
          </button>
        );
      })}
    </div>
  );
};

export default SegmentedRange;
export { SegmentedRange };
