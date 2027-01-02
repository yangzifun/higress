// 统一布局设计 token（见 Higress-布局统一方案.md）。所有页面/组件引用，避免散落字面量。
// 视觉对齐 VulnHub 玻璃主题：阴影/圆角/文字色走 CSS 变量（global.css 按主题切换）。
export const CARD_SHADOW = 'var(--hg-card-shadow)';
export const CARD_RADIUS = 12;
export const GAP = 16; // 仅区块间距（Space / 纵向堆叠 / 卡间距）；Row gutter 一律用 GUTTER
export const GUTTER: [number, number] = [12, 12]; // Row gutter 统一档（峰巢对齐 §1.4 裁定）
export const BODY_PAD = 20; // 卡片 body 内边距（VulnHub 卡 body 20）
export const FILTER_PAD = 8; // Table title 筛选行内边距
export const TITLE_SIZE = 16; // 卡头字号（VulnHub 16/600）
export const SUB_TITLE = 14; // SubSection 透明节区标题字号（14/600）
export const DESC_COLOR = 'var(--hg-text-muted)';
// 空态固定高（Empty simple 配套工具类 .hg-empty-chart / .hg-empty-list / .hg-empty-section）
export const EMPTY_H = { chart: 260, list: 160, section: 120 } as const;
export const MODAL_W = { form: 520, complex: 640, detail: 720 };
// VulnHub Drawer 宽度档：sm 520 / 默认 720 / wide 920
export const DRAWER_W = { form: 520, complex: 720, wide: 920 };
