// 统一布局设计 token（见 Higress-布局统一方案.md）。所有页面/组件引用，避免散落字面量。
// 视觉对齐 VulnHub 玻璃主题：阴影/圆角/文字色走 CSS 变量（global.css 按主题切换）。
export const CARD_SHADOW = 'var(--hg-card-shadow)';
export const CARD_RADIUS = 12;
export const GAP = 16; // 区块间距 / Row gutter
export const BODY_PAD = 20; // 卡片 body 内边距（VulnHub 卡 body 20）
export const FILTER_PAD = 8; // Table title 筛选行内边距
export const TITLE_SIZE = 16; // 卡头字号（VulnHub 16/600）
export const DESC_COLOR = 'var(--hg-text-muted)';
export const MODAL_W = { form: 520, complex: 640, detail: 720 };
// VulnHub Drawer 宽度档：sm 520 / 默认 720 / wide 920
export const DRAWER_W = { form: 520, complex: 720, wide: 920 };
