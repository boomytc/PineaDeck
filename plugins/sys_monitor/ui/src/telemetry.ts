/** 本机监控数据契约、格式化工具与支持断连空缺的滚动序列。 */

export interface TelemetryCpu {
  percent: number;
  cores?: number[];
  core_count?: number;
  load?: number[];
}

export interface TelemetryMem {
  used: number;
  total: number;
  percent: number;
  swap_used?: number;
  swap_total?: number;
  swap_percent?: number;
}

export interface TelemetryNicInfo {
  speed_rx: number;
  speed_tx: number;
  ip?: string;
}

export interface TelemetryNet {
  primary?: string;
  interfaces?: Record<string, TelemetryNicInfo>;
}

export interface TelemetryDisk {
  mount?: string;
  used: number;
  free: number;
  total: number;
  percent: number;
}

export interface TelemetryBattery {
  present?: boolean;
  percent?: number | null;
  plugged?: boolean | null;
}

export interface TelemetryTemp {
  cpu?: number[];
}

export interface TelemetryGpu {
  name: string;
  load: number;
  mem_used_mb: number;
  mem_total_mb: number;
  mem_percent: number;
  temp_c?: number | null;
}

export interface TelemetrySnapshot {
  host: string;
  platform?: string;
  timestamp?: number;
  cpu: TelemetryCpu;
  mem: TelemetryMem;
  net?: TelemetryNet;
  disk?: TelemetryDisk;
  battery?: TelemetryBattery;
  temp?: TelemetryTemp;
  gpu?: TelemetryGpu[];
}

export type MetricTone = "normal" | "warn" | "danger" | "muted";
export type PrimaryMetricKey = "cpu" | "mem" | "net";

export const TELEMETRY_ENDPOINT = "/api/plugins/sys_monitor/telemetry";
export const HISTORY_WINDOW_SECONDS = 60;
export const REFRESH_INTERVAL_OPTIONS = [1, 2, 5] as const;

const PLATFORM_LABELS: Readonly<Record<string, string>> = {
  darwin: "macOS",
  win32: "Windows",
  windows: "Windows",
  linux: "Linux",
};

export function clampPercent(value: number | undefined): number {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    return 0;
  }
  return Math.max(0, Math.min(100, value));
}

export function thresholdTone(percent: number | undefined): MetricTone {
  if (typeof percent !== "number" || !Number.isFinite(percent)) {
    return "muted";
  }
  if (percent >= 85) {
    return "danger";
  }
  if (percent >= 60) {
    return "warn";
  }
  return "normal";
}

export function tempTone(celsius: number | undefined): MetricTone {
  if (typeof celsius !== "number" || !Number.isFinite(celsius)) {
    return "muted";
  }
  if (celsius >= 82) {
    return "danger";
  }
  if (celsius >= 65) {
    return "warn";
  }
  return "normal";
}

export function batteryTone(
  percent: number | null | undefined,
  plugged: boolean | null | undefined,
): MetricTone {
  if (typeof percent !== "number" || !Number.isFinite(percent)) {
    return "muted";
  }
  if (!plugged && percent <= 20) {
    return percent <= 10 ? "danger" : "warn";
  }
  return "normal";
}

export function formatPlatform(platform: string | undefined): string {
  if (!platform) {
    return "";
  }
  const normalized = platform.trim().toLowerCase();
  if (!normalized) {
    return "";
  }
  return PLATFORM_LABELS[normalized] ?? platform.trim();
}

export function formatPercent(value: number | undefined, decimals = 1): string {
  const clamped = clampPercent(value);
  return decimals <= 0 ? `${Math.round(clamped)}%` : `${clamped.toFixed(decimals)}%`;
}

export function formatGbPair(usedBytes: number, totalBytes: number): string {
  const gb = 1024 ** 3;
  const used = Math.max(0, Number.isFinite(usedBytes) ? usedBytes : 0) / gb;
  const total = Math.max(0, Number.isFinite(totalBytes) ? totalBytes : 0) / gb;
  return `${used.toFixed(1)} / ${total.toFixed(1)} GB`;
}

export function formatStorageSize(bytes: number): string {
  const val = Math.max(0, Number.isFinite(bytes) ? bytes : 0);
  if (val >= 1024 ** 4) {
    return `${(val / 1024 ** 4).toFixed(2)} TB`;
  }
  if (val >= 1024 ** 3) {
    return `${(val / 1024 ** 3).toFixed(1)} GB`;
  }
  if (val >= 1024 ** 2) {
    return `${Math.round(val / 1024 ** 2)} MB`;
  }
  return `${Math.round(val / 1024)} KB`;
}

export function formatSpeed(bytesPerSec: number): string {
  const val = Math.max(0, Number.isFinite(bytesPerSec) ? bytesPerSec : 0);
  if (val < 1024) {
    return `${Math.round(val)} B/s`;
  }
  const kb = val / 1024;
  if (kb < 1024) {
    return kb < 100 ? `${kb.toFixed(1)} KB/s` : `${Math.round(kb)} KB/s`;
  }
  const mb = kb / 1024;
  if (mb < 1024) {
    return mb < 10 ? `${mb.toFixed(2)} MB/s` : `${mb.toFixed(1)} MB/s`;
  }
  return `${(mb / 1024).toFixed(2)} GB/s`;
}

export function formatShortSpeed(bytesPerSec: number): string {
  const val = Math.max(0, Number.isFinite(bytesPerSec) ? bytesPerSec : 0);
  if (val < 1024) {
    return `${Math.round(val)}B`;
  }
  const kb = val / 1024;
  if (kb < 1024) {
    return `${Math.round(kb)}K`;
  }
  const mb = kb / 1024;
  if (mb < 1024) {
    return mb < 10 ? `${mb.toFixed(1)}M` : `${Math.round(mb)}M`;
  }
  return `${(mb / 1024).toFixed(1)}G`;
}

export function formatLoad(load: number[] | undefined): string {
  if (!load || load.length === 0) {
    return "-- / -- / --";
  }
  const padded = [0, 1, 2].map((idx) => {
    const val = load[idx];
    return typeof val === "number" && Number.isFinite(val) ? val.toFixed(2) : "--";
  });
  return padded.join(" / ");
}

export function formatVram(usedMb: number, totalMb: number): string {
  if (!Number.isFinite(totalMb) || totalMb <= 0) {
    return "显存 --";
  }
  const used = Math.max(0, Number.isFinite(usedMb) ? usedMb : 0) / 1024;
  const total = totalMb / 1024;
  return `显存 ${used.toFixed(1)} / ${total.toFixed(1)} GB`;
}

/** 将多核占用列表按上限分桶取最大值聚合，避免高核心主机截断峰值。 */
export function aggregateCores(cores: readonly number[], maxBuckets = 32): number[] {
  const safeLimit = Math.max(1, maxBuckets);
  if (cores.length <= safeLimit) {
    return cores.map((val) => clampPercent(val));
  }
  const buckets: number[] = [];
  for (let i = 0; i < safeLimit; i += 1) {
    const start = Math.floor((i * cores.length) / safeLimit);
    const end = Math.max(start + 1, Math.floor(((i + 1) * cores.length) / safeLimit));
    let peak = 0;
    for (let j = start; j < end; j += 1) {
      const val = clampPercent(cores[j]);
      if (val > peak) {
        peak = val;
      }
    }
    buckets.push(peak);
  }
  return buckets;
}

export function normalizeIntervalSeconds(raw: unknown): number {
  const num = typeof raw === "number" ? raw : Number(raw);
  if (!Number.isFinite(num)) {
    return 1;
  }
  return Math.max(0.5, Math.min(10, Math.round(num * 2) / 2));
}

export function capacityForInterval(intervalSeconds: number): number {
  return Math.max(12, Math.min(120, Math.round(HISTORY_WINDOW_SECONDS / intervalSeconds)));
}

/** 将趋势图时间槽下标格式化为相对时间标签（最新槽位显示「最新」，历史槽位显示 `-Xs`）。 */
export function formatRelativeTime(
  slotIndex: number,
  slotCount: number,
  intervalSeconds: number,
): string {
  if (slotCount <= 1 || slotIndex >= slotCount - 1) {
    return "最新";
  }
  const safeInterval = normalizeIntervalSeconds(intervalSeconds);
  const stepsBack = Math.max(0, slotCount - 1 - slotIndex);
  const seconds = stepsBack * safeInterval;
  const formatted = Number.isInteger(seconds)
    ? String(seconds)
    : Number(seconds.toFixed(1)).toString();
  return `-${formatted}s`;
}

/** 固定容量滚动序列，支持 `null` 显式表示断连空缺。 */
export class RollingSeries {
  private readonly items: Array<number | null> = [];
  private capacity: number;

  constructor(capacity: number) {
    this.capacity = Math.max(2, capacity);
  }

  setCapacity(nextCapacity: number): void {
    this.capacity = Math.max(2, nextCapacity);
    while (this.items.length > this.capacity) {
      this.items.shift();
    }
  }

  push(value: number | null): void {
    const nextValue =
      typeof value === "number" && Number.isFinite(value) ? Math.max(0, value) : null;
    this.items.push(nextValue);
    while (this.items.length > this.capacity) {
      this.items.shift();
    }
  }

  pushGap(): void {
    this.push(null);
  }

  values(): readonly (number | null)[] {
    return this.items;
  }

  max(floor = 1): number {
    let best = floor;
    for (const item of this.items) {
      if (item !== null && item > best) {
        best = item;
      }
    }
    return best;
  }

  clear(): void {
    this.items.length = 0;
  }
}
