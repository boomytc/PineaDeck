/**
 * 宿主向动态插件稳定透出的公共 CSS 变量引用集合（`--pinea-*`）。
 * 插件可在样式表或内联样式中直接引用，自动跟随工作台明暗主题切换。
 */
export const PINEA_TOKENS = Object.freeze({
  bg: "var(--pinea-bg)",
  surface: "var(--pinea-surface)",
  surface2: "var(--pinea-surface-2)",
  surfaceHover: "var(--pinea-surface-hover)",
  border: "var(--pinea-border)",
  borderStrong: "var(--pinea-border-strong)",
  fg: "var(--pinea-fg)",
  fgMuted: "var(--pinea-fg-muted)",
  fgSubtle: "var(--pinea-fg-subtle)",
  accent: "var(--pinea-accent)",
  accentSoft: "var(--pinea-accent-soft)",
  accentBorder: "var(--pinea-accent-border)",
  ok: "var(--pinea-ok)",
  okSoft: "var(--pinea-ok-soft)",
  okBorder: "var(--pinea-ok-border)",
  warn: "var(--pinea-warn)",
  warnSoft: "var(--pinea-warn-soft)",
  warnBorder: "var(--pinea-warn-border)",
  danger: "var(--pinea-danger)",
  dangerSoft: "var(--pinea-danger-soft)",
  dangerBorder: "var(--pinea-danger-border)",
  track: "var(--pinea-track)",
  radiusSm: "var(--pinea-radius-sm)",
  radiusMd: "var(--pinea-radius-md)",
  radiusLg: "var(--pinea-radius-lg)",
  fontSans: "var(--pinea-font-sans)",
  fontMono: "var(--pinea-font-mono)",
  space1: "var(--pinea-space-1)",
  space2: "var(--pinea-space-2)",
  space3: "var(--pinea-space-3)",
  space4: "var(--pinea-space-4)",
} as const);

/** `PINEA_TOKENS` 中可用的令牌键名。 */
export type PineaTokenName = keyof typeof PINEA_TOKENS;
