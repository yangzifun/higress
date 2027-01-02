// 统一图表色板（峰巢对齐方案 §1.1 / §2）：序列固定为 [accent, success, warning, error, purple, cyan]。
// dashboard / waf / TrafficMap 共用；页面禁止再散落 #1677ff 系等硬编码 hex。
// 浅/深两套取值与 global.css 的 --hg-accent/--hg-success/… 及 theme/vulnhub.ts 语义色保持一致。

// 语义色常量（图表系列色与状态语义同源）。
export interface ChartSemanticColors {
  accent: string;
  success: string;
  warning: string;
  error: string;
  purple: string;
  cyan: string;
}

// 浅色（glass / compact）：与契约 §1.1 浅色语义色一致。
export const CHART_SEMANTIC_LIGHT: ChartSemanticColors = {
  accent: '#1f6feb',
  success: '#1a7f4b',
  warning: '#965a00',
  error: '#cf1322',
  purple: '#722ed1',
  cyan: '#13c2c2',
};

// 深色（midnight）：提亮一档保证深底可读性；purple/cyan 与 global.css dark 变量一致。
export const CHART_SEMANTIC_DARK: ChartSemanticColors = {
  accent: '#3b82f6',
  success: '#3fbf7f',
  warning: '#e0a33a',
  error: '#ef5350',
  purple: '#b37feb',
  cyan: '#5cdbd3',
};

// 按契约序列展开为 ECharts color 数组。
const toPalette = (c: ChartSemanticColors): string[] => [c.accent, c.success, c.warning, c.error, c.purple, c.cyan];

export const CHART_PALETTE_LIGHT: string[] = toPalette(CHART_SEMANTIC_LIGHT);
export const CHART_PALETTE_DARK: string[] = toPalette(CHART_SEMANTIC_DARK);

// 当前是否深色：layout.tsx 把主题镜像到 <html data-hg-theme="…">（首帧前）。
export const isDarkTheme = (): boolean =>
  typeof document !== 'undefined' && document.documentElement.getAttribute('data-hg-theme') === 'dark';

// 取当前主题的语义色 / 色板（默认按 <html data-hg-theme> 自动判定，可显式传 dark 覆盖）。
export const getChartSemantic = (dark: boolean = isDarkTheme()): ChartSemanticColors =>
  dark ? CHART_SEMANTIC_DARK : CHART_SEMANTIC_LIGHT;

export const getChartPalette = (dark: boolean = isDarkTheme()): string[] =>
  dark ? CHART_PALETTE_DARK : CHART_PALETTE_LIGHT;

// CSS 变量缺失（SSR / 异常环境）时的回退契约值；hex 仅收敛在本定义处，页面/组件不再散落。
export const CHART_TEXT_FALLBACK = {
  text: '#1f2329',
  textMuted: '#4a5568',
  split: 'rgba(15, 23, 42, 0.10)',
} as const;

// 读取 CSS 变量（文字/轴/分隔线等主题派生色）；SSR 或变量缺失时回退契约浅色值。
export const resolveCssVar = (name: string, fallback: string): string => {
  if (typeof window === 'undefined' || typeof document === 'undefined') return fallback;
  const v = window.getComputedStyle(document.documentElement).getPropertyValue(name).trim();
  return v || fallback;
};

// hex 混色：weight 为目标色占比（0–1）。用于从主色派生地图渐变档，避免硬编码色阶。
export const mixHex = (base: string, target: string, weight: number): string => {
  const parse = (hex: string): [number, number, number] => {
    const h = hex.replace('#', '');
    const f = h.length === 3 ? h.split('').map((c) => c + c).join('') : h;
    return [parseInt(f.slice(0, 2), 16), parseInt(f.slice(2, 4), 16), parseInt(f.slice(4, 6), 16)];
  };
  const [r1, g1, b1] = parse(base);
  const [r2, g2, b2] = parse(target);
  const w = Math.min(1, Math.max(0, weight));
  const ch = (a: number, b: number): string => `0${Math.round(a + (b - a) * w).toString(16)}`.slice(-2);
  return `#${ch(r1, r2)}${ch(g1, g2)}${ch(b1, b2)}`;
};

// 地图 choropleth 五档：主色混表面基色（浅→深）至纯主色，再加深一档；浅/深主题自动派生。
export const getMapVisualRange = (dark: boolean = isDarkTheme()): string[] => {
  const { accent } = getChartSemantic(dark);
  const surface = dark ? '#12151a' : '#ffffff';
  return [
    mixHex(accent, surface, 0.86),
    mixHex(accent, surface, 0.62),
    mixHex(accent, surface, 0.34),
    accent,
    mixHex(accent, '#000000', 0.22),
  ];
};

// 地图底色/描边/高亮色（主题派生）：未着色区域接近表面色，高亮用主色 + 白字。
export interface MapBaseColors {
  areaColor: string;
  borderColor: string;
  emphasisAreaColor: string;
  emphasisLabelColor: string;
}

export const getMapBaseColors = (dark: boolean = isDarkTheme()): MapBaseColors => {
  const { accent } = getChartSemantic(dark);
  const surface = dark ? '#12151a' : '#ffffff';
  return {
    areaColor: mixHex(accent, surface, 0.92),
    borderColor: dark ? '#0b0d10' : '#ffffff',
    emphasisAreaColor: accent,
    emphasisLabelColor: '#ffffff',
  };
};
