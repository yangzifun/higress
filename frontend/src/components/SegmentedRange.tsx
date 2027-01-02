import { Segmented } from 'antd';

export interface SegmentedRangeOption {
  value: any;
  label: string;
}

export interface SegmentedRangeProps {
  value: number | string;
  onChange: (v: any) => void;
  options: SegmentedRangeOption[];
}

// 统一改用 antd Segmented（尺寸/圆角/色走主题 token，玻璃 className 由 ConfigProvider 注入）。
// 保持原 value/onChange/options 签名兼容（dashboard 等调用方无需改动）；size 默认（控件高 34）。
// aria：Segmented 根节点透传 aria-label，选项自带 role=radio / aria-checked。
const SegmentedRange = ({ value, onChange, options }: SegmentedRangeProps) => (
  <Segmented
    value={value}
    onChange={(v) => onChange(v)}
    options={options}
    aria-label="range selector"
  />
);

export default SegmentedRange;
export { SegmentedRange };
