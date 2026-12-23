/** 零框架耦合的纯 DOM / SVG 构造工具、引用计数样式挂载与 1:1 直线方点图表。 */

import { PINEA_TOKENS } from "@pinea-deck/plugin-sdk";

import { formatRelativeTime } from "./telemetry.js";

const SVG_NS = "http://www.w3.org/2000/svg";
const STYLE_ATTR = "data-pinea-plugin";
const STYLE_KEY = "sys_monitor";
const DEFAULT_CHART_WIDTH = 360;
export const DEFAULT_CHART_HEIGHT = 144;
const CHART_PAD_X = 6;
const CHART_PAD_Y = 10;
const MARKER_SIZE = 5;
const HIGHLIGHT_MARKER_SIZE = 7;
const FULL_MARKER_THRESHOLD = 24;
const READOUT_EDGE_PAD = 6;
const READOUT_CROSSHAIR_GAP = 8;

const T = PINEA_TOKENS;

const PLUGIN_CSS = `
.psm-root {
  container-type: inline-size;
  display: flex;
  flex-direction: column;
  gap: 8px;
  width: 100%;
  box-sizing: border-box;
  color: ${T.fg};
  font-family: ${T.fontSans};
}

.psm-root *,
.psm-root *::before,
.psm-root *::after {
  box-sizing: border-box;
}

.psm-root [hidden] {
  display: none !important;
}

.psm-content {
  display: flex;
  flex-direction: column;
  gap: 8px;
  width: 100%;
}

.psm-toolbar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: ${T.space3};
  padding-bottom: 8px;
  border-bottom: 1px solid ${T.border};
}

.psm-host-group {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: ${T.space2};
  min-width: 0;
}

.psm-host-name {
  font-size: 15px;
  font-weight: 600;
  color: ${T.fg};
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.psm-battery-text {
  font-size: 12.5px;
  color: ${T.fgMuted};
  font-variant-numeric: tabular-nums;
}

.psm-alert-inline {
  font-size: 12.5px;
  font-weight: 500;
  color: ${T.danger};
}

.psm-controls {
  display: inline-flex;
  align-items: center;
  gap: ${T.space2};
  flex: none;
}

.psm-seg-label {
  font-size: 12px;
  color: ${T.fgSubtle};
}

.psm-seg {
  display: inline-flex;
  align-items: center;
  gap: 2px;
  padding: 2px;
  border-radius: ${T.radiusSm};
  background: ${T.surface2};
}

.psm-seg-btn {
  height: 26px;
  min-width: 34px;
  padding: 0 9px;
  border: 0;
  border-radius: 6px;
  background: transparent;
  color: ${T.fgMuted};
  font-family: ${T.fontSans};
  font-size: 12px;
  font-weight: 500;
  font-variant-numeric: tabular-nums;
  cursor: pointer;
  transition: background-color 120ms ease, color 120ms ease;
}

.psm-seg-btn:hover {
  color: ${T.fg};
  background: ${T.surfaceHover};
}

.psm-seg-btn:focus-visible {
  outline: 2px solid ${T.accent};
  outline-offset: 2px;
}

.psm-seg-btn[aria-pressed="true"] {
  background: ${T.surface};
  color: ${T.fg};
  font-weight: 500;
}

.psm-banner {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: ${T.space3};
  padding: 10px 12px;
  border-radius: ${T.radiusSm};
  background: ${T.dangerSoft};
  color: ${T.danger};
  font-size: 13px;
}

.psm-retry-btn {
  height: 28px;
  padding: 0 12px;
  border-radius: ${T.radiusSm};
  border: 1px solid ${T.dangerBorder};
  background: transparent;
  color: inherit;
  font-family: ${T.fontSans};
  font-size: 12.5px;
  font-weight: 500;
  cursor: pointer;
  flex: none;
}

.psm-retry-btn:hover {
  background: ${T.surfaceHover};
}

.psm-retry-btn:focus-visible {
  outline: 2px solid ${T.accent};
  outline-offset: 2px;
}

.psm-hero {
  display: flex;
  flex-direction: column;
  gap: 6px;
  padding-bottom: 8px;
  border-bottom: 1px solid ${T.border};
}

.psm-hero-top {
  display: flex;
  align-items: center;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: ${T.space2};
}

.psm-hero-readout {
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: ${T.space3};
}

.psm-hero-primary {
  display: flex;
  align-items: baseline;
  gap: ${T.space3};
  flex-wrap: wrap;
}

.psm-big-num {
  font-family: ${T.fontSans};
  font-size: 32px;
  font-weight: 600;
  line-height: 1.1;
  letter-spacing: -0.02em;
  font-variant-numeric: tabular-nums;
  color: ${T.fg};
}

.psm-hero-sub {
  display: inline-flex;
  align-items: center;
  flex-wrap: wrap;
  gap: ${T.space3};
  font-size: 13px;
  color: ${T.fgMuted};
  font-variant-numeric: tabular-nums;
}

.psm-nic-pills {
  display: inline-flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 2px;
  padding: 2px;
  border-radius: ${T.radiusSm};
  background: ${T.surface2};
}

.psm-nic-btn {
  height: 26px;
  padding: 0 9px;
  border: 0;
  border-radius: 6px;
  background: transparent;
  color: ${T.fgMuted};
  font-family: ${T.fontMono};
  font-size: 11.5px;
  font-weight: 500;
  cursor: pointer;
  transition: background-color 120ms ease, color 120ms ease;
}

.psm-nic-btn:hover {
  color: ${T.fg};
  background: ${T.surfaceHover};
}

.psm-nic-btn:focus-visible {
  outline: 2px solid ${T.accent};
  outline-offset: 2px;
}

.psm-nic-btn[aria-pressed="true"] {
  background: ${T.surface};
  color: ${T.fg};
  font-weight: 500;
}

.psm-spark-wrap {
  display: flex;
  flex-direction: column;
  gap: 4px;
}

.psm-spark-legend {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: ${T.space2};
  font-size: 12px;
  color: ${T.fgSubtle};
  font-variant-numeric: tabular-nums;
}

.psm-legend-keys {
  display: inline-flex;
  align-items: center;
  gap: ${T.space3};
}

.psm-legend-item {
  display: inline-flex;
  align-items: center;
  gap: 5px;
}

.psm-legend-swatch {
  width: 8px;
  height: 8px;
  display: inline-block;
  flex: none;
}

.psm-spark-host {
  position: relative;
  width: 100%;
  height: ${DEFAULT_CHART_HEIGHT}px;
  overflow: hidden;
  border-radius: ${T.radiusSm};
  background: ${T.surface};
  user-select: none;
  touch-action: pan-y;
}

.psm-spark-svg {
  display: block;
  width: 100%;
  height: 100%;
}

.psm-chart-readout {
  position: absolute;
  top: 6px;
  left: 6px;
  z-index: 2;
  pointer-events: none;
  display: inline-flex;
  align-items: center;
  gap: 8px;
  max-width: calc(100% - 12px);
  padding: 3px 8px;
  border-radius: ${T.radiusSm};
  background: ${T.surface};
  border: 1px solid ${T.borderStrong};
  color: ${T.fg};
  font-family: ${T.fontSans};
  font-size: 11.5px;
  line-height: 1.3;
  font-variant-numeric: tabular-nums;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.psm-chart-readout-item {
  display: inline-flex;
  align-items: center;
  gap: 4px;
}

.psm-chart-readout-swatch {
  width: 6px;
  height: 6px;
  display: inline-block;
  flex: none;
}

.psm-chart-readout-val {
  font-weight: 500;
  color: ${T.fg};
}

.psm-chart-readout-empty {
  font-weight: 500;
  color: ${T.fgMuted};
}

.psm-chart-readout-time {
  color: ${T.fgSubtle};
}

.psm-details {
  display: grid;
  grid-template-columns: minmax(0, 1fr);
  gap: 10px;
  width: 100%;
}

.psm-detail-row {
  display: grid;
  grid-template-columns: minmax(0, 1fr) auto;
  align-content: start;
  row-gap: 5px;
  column-gap: ${T.space2};
  width: 100%;
  padding: 8px 12px;
  border: 1px solid transparent;
  border-radius: ${T.radiusMd};
  background: ${T.surface};
  transition: background-color 120ms ease, border-color 120ms ease;
}

.psm-detail-row--interactive {
  cursor: pointer;
}

.psm-detail-row--interactive:hover {
  background: ${T.surfaceHover};
}

.psm-detail-row--interactive:focus-visible {
  outline: 2px solid ${T.accent};
  outline-offset: -2px;
}

.psm-detail-row[data-active="true"] {
  border-color: ${T.accentBorder};
  background: ${T.surfaceHover};
}

.psm-detail-label {
  grid-column: 1 / 2;
  font-size: 12.5px;
  font-weight: 500;
  color: ${T.fgMuted};
}

.psm-detail-body {
  grid-column: 1 / -1;
  display: flex;
  flex-direction: column;
  gap: 4px;
  min-width: 0;
}

.psm-detail-main {
  display: flex;
  align-items: baseline;
  flex-wrap: wrap;
  gap: ${T.space2};
}

.psm-metric-val {
  font-family: ${T.fontSans};
  font-size: 16px;
  font-weight: 600;
  font-variant-numeric: tabular-nums;
  color: ${T.fg};
}

.psm-detail-meta {
  font-size: 12px;
  color: ${T.fgMuted};
  font-variant-numeric: tabular-nums;
}

.psm-detail-cue {
  grid-column: 2 / 3;
  grid-row: 1 / 2;
  min-width: 56px;
  text-align: right;
  font-size: 12px;
  color: ${T.fgSubtle};
  white-space: nowrap;
}

.psm-detail-cue:empty {
  display: none;
}

.psm-detail-row--interactive:hover .psm-detail-cue,
.psm-detail-row[data-active="true"] .psm-detail-cue {
  color: ${T.fg};
}

.psm-sub-line {
  display: flex;
  align-items: center;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: ${T.space2};
  font-size: 12px;
  color: ${T.fgMuted};
  font-variant-numeric: tabular-nums;
}

.psm-meter {
  width: 100%;
  height: 5px;
  border-radius: 999px;
  background: ${T.track};
  overflow: hidden;
}

.psm-meter-fill {
  height: 100%;
  border-radius: 999px;
  background: ${T.fgMuted};
  transition: width 180ms ease;
}

.psm-meter-fill[data-tone="warn"] { background: ${T.warn}; }
.psm-meter-fill[data-tone="danger"] { background: ${T.danger}; }
.psm-meter-fill[data-tone="accent"] { background: ${T.accent}; }

.psm-cores {
  display: flex;
  align-items: flex-end;
  gap: 2px;
  height: 14px;
  width: 100%;
}

.psm-core-col {
  flex: 1 1 0;
  height: 100%;
  display: flex;
  align-items: flex-end;
  border-radius: 2px;
  background: ${T.track};
  overflow: hidden;
}

.psm-core-fill {
  width: 100%;
  min-height: 2px;
  background: ${T.fgMuted};
}

.psm-core-fill[data-tone="warn"] { background: ${T.warn}; }
.psm-core-fill[data-tone="danger"] { background: ${T.danger}; }

.psm-gpu-list {
  display: flex;
  flex-direction: column;
  gap: 6px;
}

.psm-gpu-item {
  display: flex;
  flex-direction: column;
  gap: 4px;
}

.psm-text-btn {
  align-self: flex-start;
  height: 26px;
  padding: 0 8px;
  margin-left: -8px;
  border: 0;
  border-radius: ${T.radiusSm};
  background: transparent;
  color: ${T.accent};
  font-family: ${T.fontSans};
  font-size: 12.5px;
  font-weight: 500;
  cursor: pointer;
}

.psm-text-btn:hover {
  background: ${T.surfaceHover};
}

.psm-text-btn:focus-visible {
  outline: 2px solid ${T.accent};
  outline-offset: 2px;
}

.psm-tone-normal { color: ${T.fg}; }
.psm-tone-warn { color: ${T.warn}; }
.psm-tone-danger { color: ${T.danger}; }
.psm-tone-muted { color: ${T.fgMuted}; }

.psm-mono {
  font-family: ${T.fontMono};
  font-variant-numeric: tabular-nums;
}

.psm-skel-bar {
  display: block;
  border-radius: 4px;
  background: ${T.track};
}

.psm-skel-page {
  display: flex;
  flex-direction: column;
  gap: 8px;
  width: 100%;
}

.psm-skel-chart {
  width: 100%;
  height: ${DEFAULT_CHART_HEIGHT}px;
  border-radius: ${T.radiusSm};
  background: ${T.surface2};
}

.psm-skel-details {
  display: grid;
  grid-template-columns: minmax(0, 1fr);
  gap: 10px;
  width: 100%;
}

.psm-skel-row {
  display: flex;
  flex-direction: column;
  gap: 8px;
  width: 100%;
  padding: 10px 12px;
  border: 1px solid transparent;
  border-radius: ${T.radiusMd};
  background: ${T.surface};
}

.psm-skel-row-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: ${T.space2};
}

@container (min-width: 640px) {
  .psm-details,
  .psm-skel-details {
    display: grid;
    grid-template-columns: repeat(2, minmax(0, 1fr));
    gap: 10px;
  }

  .psm-detail-row[data-section="thermal-gpu"] {
    grid-column: 1 / -1;
  }

  .psm-gpu-list {
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(220px, 1fr));
    gap: 10px;
  }
}

@container (max-width: 600px) {
  .psm-big-num {
    font-size: 26px;
  }
}
`;

const styleRefCounts = new WeakMap<Document, number>();

/** 引用计数注入插件样式，支持多个视图共享并在全部卸载后清理。 */
export function acquirePluginStyles(doc: Document): void {
  const prev = styleRefCounts.get(doc) ?? 0;
  styleRefCounts.set(doc, prev + 1);

  const existing = doc.head.querySelector(`style[${STYLE_ATTR}="${STYLE_KEY}"]`);
  if (existing) {
    if (existing.textContent !== PLUGIN_CSS) {
      existing.textContent = PLUGIN_CSS;
    }
    return;
  }
  const style = doc.createElement("style");
  style.setAttribute(STYLE_ATTR, STYLE_KEY);
  style.textContent = PLUGIN_CSS;
  doc.head.appendChild(style);
}

/** 释放一次插件样式引用，归零时移除注入的 `<style>` 节点。 */
export function releasePluginStyles(doc: Document): void {
  const prev = styleRefCounts.get(doc) ?? 0;
  const next = Math.max(0, prev - 1);
  if (next === 0) {
    styleRefCounts.delete(doc);
    const existing = doc.head.querySelector(`style[${STYLE_ATTR}="${STYLE_KEY}"]`);
    existing?.remove();
    return;
  }
  styleRefCounts.set(doc, next);
}

export function createEl<K extends keyof HTMLElementTagNameMap>(
  doc: Document,
  tag: K,
  className?: string,
  text?: string,
): HTMLElementTagNameMap[K] {
  const el = doc.createElement(tag);
  if (className) {
    el.className = className;
  }
  if (text !== undefined) {
    el.textContent = text;
  }
  return el;
}

function createSvgEl<K extends keyof SVGElementTagNameMap>(
  doc: Document,
  tag: K,
  attrs?: Record<string, string>,
): SVGElementTagNameMap[K] {
  const el = doc.createElementNS(SVG_NS, tag);
  if (attrs) {
    for (const [key, value] of Object.entries(attrs)) {
      el.setAttribute(key, value);
    }
  }
  return el;
}

export interface SparklineSeries {
  values: readonly (number | null)[];
  strokeVar: string;
  label?: string;
  formatValue?: (value: number) => string;
}

interface PlotPoint {
  x: number;
  y: number;
  value: number;
}

function computeSlotX(index: number, slotCount: number, chartWidth: number): number {
  const safeW = Math.max(40, Math.round(chartWidth));
  const plotW = Math.max(1, safeW - CHART_PAD_X * 2);
  const ratioX = slotCount <= 1 ? 1 : index / (slotCount - 1);
  return Number((CHART_PAD_X + ratioX * plotW).toFixed(1));
}

function computeSlotY(value: number, maxValue: number, chartHeight: number): number {
  const safeH = Math.max(40, Math.round(chartHeight));
  const safeMax = Math.max(1, maxValue);
  const plotH = Math.max(1, safeH - CHART_PAD_Y * 2);
  const normY = Math.max(0, Math.min(1, value / safeMax));
  return Number((CHART_PAD_Y + (1 - normY) * plotH).toFixed(1));
}

/** 将图表局部 X 坐标映射到最近邻时间槽下标（无数据返回 -1）。 */
export function nearestSlotIndex(
  pointerX: number,
  chartWidth: number,
  slotCount: number,
): number {
  if (slotCount <= 0) {
    return -1;
  }
  if (slotCount === 1) {
    return 0;
  }
  const safeW = Math.max(40, Math.round(chartWidth));
  const plotW = Math.max(1, safeW - CHART_PAD_X * 2);
  const clampedRatio = Math.max(0, Math.min(1, (pointerX - CHART_PAD_X) / plotW));
  return Math.max(0, Math.min(slotCount - 1, Math.round(clampedRatio * (slotCount - 1))));
}

/** 计算读数浮标的水平 left 偏移：优先避开准星线，并严格夹紧在图表容器左右边缘内。 */
export function computeReadoutLeft(
  anchorX: number,
  readoutWidth: number,
  containerWidth: number,
  edgePad = READOUT_EDGE_PAD,
  gap = READOUT_CROSSHAIR_GAP,
): number {
  const safeContainer = Math.max(edgePad * 2, containerWidth);
  const maxLeft = Math.max(edgePad, safeContainer - readoutWidth - edgePad);
  const preferRight = anchorX + gap;
  const candidate =
    preferRight + readoutWidth <= safeContainer - edgePad
      ? preferRight
      : anchorX - gap - readoutWidth;
  return Math.round(Math.max(edgePad, Math.min(maxLeft, candidate)));
}

function selectMarkerIndices(segment: readonly PlotPoint[]): number[] {
  const len = segment.length;
  if (len <= FULL_MARKER_THRESHOLD) {
    return Array.from({ length: len }, (_, idx) => idx);
  }

  const picked = new Set<number>([0, len - 1]);

  // 等距抽样基准点
  const sampleCount = 16;
  for (let k = 1; k < sampleCount - 1; k += 1) {
    picked.add(Math.round((k * (len - 1)) / (sampleCount - 1)));
  }

  // 强制保留全局极值与局部极值点
  let minIdx = 0;
  let maxIdx = 0;
  for (let i = 1; i < len; i += 1) {
    if (segment[i]!.value < segment[minIdx]!.value) {
      minIdx = i;
    }
    if (segment[i]!.value > segment[maxIdx]!.value) {
      maxIdx = i;
    }
  }
  picked.add(minIdx);
  picked.add(maxIdx);

  for (let i = 1; i < len - 1; i += 1) {
    const prev = segment[i - 1]!.value;
    const cur = segment[i]!.value;
    const next = segment[i + 1]!.value;
    const isLocalMax = (cur > prev && cur >= next) || (cur >= prev && cur > next);
    const isLocalMin = (cur < prev && cur <= next) || (cur <= prev && cur < next);
    if (isLocalMax || isLocalMin) {
      picked.add(i);
    }
  }

  return Array.from(picked).sort((a, b) => a - b);
}

/**
 * 绘制 1:1 像素比例的直线 + 方形数据点 SVG 趋势图。
 * - 无面积填充、无 preserveAspectRatio="none"；
 * - 按 `null` 切分连续段，孤立单点仅绘制实心 5×5 方块 `<rect>`，绝不伪造横线。
 */
export function buildSparklineSvg(
  doc: Document,
  seriesList: readonly SparklineSeries[],
  maxValue: number,
  width = DEFAULT_CHART_WIDTH,
  height = DEFAULT_CHART_HEIGHT,
  ariaLabel = "60 秒趋势图",
): SVGSVGElement {
  const safeW = Math.max(40, Math.round(width));
  const safeH = Math.max(40, Math.round(height));

  const svg = createSvgEl(doc, "svg", {
    viewBox: `0 0 ${safeW} ${safeH}`,
    width: String(safeW),
    height: String(safeH),
    class: "psm-spark-svg",
    role: "img",
    "aria-label": ariaLabel,
  });

  // 仅保留极淡 50% 水平参考虚线
  const midY = Math.round(safeH / 2);
  svg.appendChild(
    createSvgEl(doc, "line", {
      x1: "0",
      y1: String(midY),
      x2: String(safeW),
      y2: String(midY),
      stroke: T.border,
      "stroke-width": "1",
      "stroke-dasharray": "3 3",
    }),
  );

  const safeMax = Math.max(1, maxValue);
  const halfMarker = MARKER_SIZE / 2;

  for (const series of seriesList) {
    const count = series.values.length;
    if (count === 0) {
      continue;
    }

    const segments: PlotPoint[][] = [];
    let current: PlotPoint[] = [];

    for (let idx = 0; idx < count; idx += 1) {
      const raw = series.values[idx];
      if (raw === null || raw === undefined || !Number.isFinite(raw)) {
        if (current.length > 0) {
          segments.push(current);
          current = [];
        }
        continue;
      }

      const x = computeSlotX(idx, count, safeW);
      const y = computeSlotY(raw, safeMax, safeH);
      current.push({ x, y, value: raw });
    }
    if (current.length > 0) {
      segments.push(current);
    }

    for (const seg of segments) {
      if (seg.length >= 2) {
        const polylinePoints = seg.map((pt) => `${pt.x},${pt.y}`).join(" ");
        svg.appendChild(
          createSvgEl(doc, "polyline", {
            points: polylinePoints,
            fill: "none",
            stroke: series.strokeVar,
            "stroke-width": "1.75",
            "stroke-linecap": "square",
            "stroke-linejoin": "miter",
          }),
        );
      }

      const markerIndices = selectMarkerIndices(seg);
      for (const idx of markerIndices) {
        const pt = seg[idx]!;
        svg.appendChild(
          createSvgEl(doc, "rect", {
            x: String(Number((pt.x - halfMarker).toFixed(1))),
            y: String(Number((pt.y - halfMarker).toFixed(1))),
            width: String(MARKER_SIZE),
            height: String(MARKER_SIZE),
            fill: series.strokeVar,
            "data-point": "true",
          }),
        );
      }
    }
  }

  return svg;
}

export interface SparklineChartHandle {
  readonly element: HTMLDivElement;
  update(
    seriesList: readonly SparklineSeries[],
    maxValue: number,
    ariaLabel?: string,
    intervalSeconds?: number,
  ): void;
  destroy(): void;
}

/** 创建带 `ResizeObserver` 1:1 像素 `viewBox` 与 `chart-read` 悬停十字准星读数的趋势图组件。 */
export function createSparklineChart(
  doc: Document,
  height = DEFAULT_CHART_HEIGHT,
): SparklineChartHandle {
  const safeHeight = Math.max(40, Math.round(height));
  const host = createEl(doc, "div", "psm-spark-host");
  host.style.height = `${safeHeight}px`;

  let currentWidth = DEFAULT_CHART_WIDTH;
  let lastSeries: readonly SparklineSeries[] = [];
  let lastMax = 100;
  let lastLabel = "60 秒趋势图";
  let lastIntervalSeconds = 1;
  let hoverIndex: number | null = null;
  let svgEl: SVGSVGElement | null = null;
  let overlayGroup: SVGGElement | null = null;
  let readoutEl: HTMLDivElement | null = null;
  let observer: ResizeObserver | null = null;
  let destroyed = false;

  function resolveWidth(): number {
    const measured = Math.round(host.clientWidth);
    return measured >= 40 ? measured : currentWidth;
  }

  function resolveSlotCount(): number {
    let maxLen = 0;
    for (const series of lastSeries) {
      if (series.values.length > maxLen) {
        maxLen = series.values.length;
      }
    }
    return maxLen;
  }

  function clearHover(): void {
    hoverIndex = null;
    overlayGroup?.remove();
    overlayGroup = null;
    readoutEl?.remove();
    readoutEl = null;
  }

  function renderHover(): void {
    if (destroyed || !svgEl || hoverIndex === null) {
      return;
    }
    const slotCount = resolveSlotCount();
    if (slotCount <= 0) {
      clearHover();
      return;
    }
    const clampedIdx = Math.max(0, Math.min(slotCount - 1, hoverIndex));
    hoverIndex = clampedIdx;

    const x = computeSlotX(clampedIdx, slotCount, currentWidth);
    const halfHighlight = HIGHLIGHT_MARKER_SIZE / 2;

    overlayGroup?.remove();
    const group = createSvgEl(doc, "g", {
      "data-hover-overlay": "true",
      "pointer-events": "none",
    });

    group.appendChild(
      createSvgEl(doc, "line", {
        x1: String(x),
        y1: "0",
        x2: String(x),
        y2: String(safeHeight),
        stroke: T.borderStrong,
        "stroke-width": "1",
        "data-crosshair": "true",
      }),
    );

    const entries = lastSeries.map((series) => {
      const raw = series.values[clampedIdx];
      const hasValue = typeof raw === "number" && Number.isFinite(raw);
      return {
        series,
        value: hasValue ? raw : null,
      };
    });

    for (const entry of entries) {
      if (entry.value === null) {
        continue;
      }
      const seriesLen = entry.series.values.length;
      const ptX = computeSlotX(clampedIdx, Math.max(1, seriesLen), currentWidth);
      const ptY = computeSlotY(entry.value, lastMax, safeHeight);
      group.appendChild(
        createSvgEl(doc, "rect", {
          x: String(Number((ptX - halfHighlight).toFixed(1))),
          y: String(Number((ptY - halfHighlight).toFixed(1))),
          width: String(HIGHLIGHT_MARKER_SIZE),
          height: String(HIGHLIGHT_MARKER_SIZE),
          fill: entry.series.strokeVar,
          stroke: T.surface,
          "stroke-width": "1.5",
          "data-highlight-point": "true",
        }),
      );
    }

    svgEl.appendChild(group);
    overlayGroup = group;

    readoutEl?.remove();
    const readout = createEl(doc, "div", "psm-chart-readout");
    readout.setAttribute("data-chart-readout", "true");
    readout.setAttribute("data-slot-index", String(clampedIdx));

    const anyValid = entries.some((entry) => entry.value !== null);
    if (!anyValid) {
      readout.appendChild(createEl(doc, "span", "psm-chart-readout-empty", "无数据"));
    } else if (entries.length === 1) {
      const entry = entries[0]!;
      const item = createEl(doc, "span", "psm-chart-readout-item");
      const swatch = createEl(doc, "span", "psm-chart-readout-swatch");
      swatch.style.background = entry.series.strokeVar;
      const formatted = entry.series.formatValue
        ? entry.series.formatValue(entry.value!)
        : String(entry.value);
      const text = entry.series.label ? `${entry.series.label} ${formatted}` : formatted;
      item.append(swatch, createEl(doc, "span", "psm-chart-readout-val", text));
      readout.appendChild(item);
    } else {
      for (const entry of entries) {
        const item = createEl(doc, "span", "psm-chart-readout-item");
        const swatch = createEl(doc, "span", "psm-chart-readout-swatch");
        swatch.style.background = entry.series.strokeVar;
        const formatted =
          entry.value === null
            ? "无数据"
            : entry.series.formatValue
              ? entry.series.formatValue(entry.value)
              : String(entry.value);
        const text = entry.series.label ? `${entry.series.label} ${formatted}` : formatted;
        item.append(swatch, createEl(doc, "span", "psm-chart-readout-val", text));
        readout.appendChild(item);
      }
    }

    const timeLabel = formatRelativeTime(clampedIdx, slotCount, lastIntervalSeconds);
    readout.appendChild(createEl(doc, "span", "psm-chart-readout-time", timeLabel));

    host.appendChild(readout);
    readoutEl = readout;

    const measuredReadoutW = readout.offsetWidth;
    const estimatedReadoutW = Math.min(
      Math.max(40, currentWidth - READOUT_EDGE_PAD * 2),
      Math.max(72, (readout.textContent?.length ?? 8) * 7 + 24),
    );
    const readoutWidth = measuredReadoutW > 0 ? measuredReadoutW : estimatedReadoutW;
    const left = computeReadoutLeft(x, readoutWidth, currentWidth);
    readout.style.left = `${left}px`;
  }

  function render(): void {
    if (destroyed) {
      return;
    }
    svgEl = buildSparklineSvg(doc, lastSeries, lastMax, currentWidth, safeHeight, lastLabel);
    overlayGroup = null;
    readoutEl = null;
    host.replaceChildren(svgEl);
    if (hoverIndex !== null) {
      renderHover();
    }
  }

  const handlePointerMove = (event: PointerEvent): void => {
    if (destroyed) {
      return;
    }
    const slotCount = resolveSlotCount();
    if (slotCount <= 0) {
      clearHover();
      return;
    }
    const rect = host.getBoundingClientRect();
    const rawX = event.clientX - rect.left;
    const pointerX = rect.width > 0 ? (rawX / rect.width) * currentWidth : rawX;
    const nextIdx = nearestSlotIndex(pointerX, currentWidth, slotCount);
    if (nextIdx < 0) {
      clearHover();
      return;
    }
    if (nextIdx === hoverIndex && overlayGroup && readoutEl) {
      return;
    }
    hoverIndex = nextIdx;
    renderHover();
  };

  const handlePointerLeave = (): void => {
    clearHover();
  };

  host.addEventListener("pointermove", handlePointerMove);
  host.addEventListener("pointerleave", handlePointerLeave);
  host.addEventListener("pointercancel", handlePointerLeave);

  if (typeof ResizeObserver === "function") {
    observer = new ResizeObserver((entries) => {
      if (destroyed) {
        return;
      }
      const entry = entries[entries.length - 1];
      const nextWidth = Math.round(entry?.contentRect.width ?? host.clientWidth);
      if (nextWidth >= 40 && nextWidth !== currentWidth) {
        currentWidth = nextWidth;
        render();
      }
    });
    observer.observe(host);
  }

  return {
    element: host,
    update(seriesList, maxValue, ariaLabel = "60 秒趋势图", intervalSeconds = 1) {
      lastSeries = seriesList;
      lastMax = maxValue;
      lastLabel = ariaLabel;
      lastIntervalSeconds = intervalSeconds;
      currentWidth = resolveWidth();
      render();
    },
    destroy() {
      destroyed = true;
      clearHover();
      host.removeEventListener("pointermove", handlePointerMove);
      host.removeEventListener("pointerleave", handlePointerLeave);
      host.removeEventListener("pointercancel", handlePointerLeave);
      observer?.disconnect();
      observer = null;
      svgEl = null;
      host.replaceChildren();
    },
  };
}
