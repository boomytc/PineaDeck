import { PINEA_TOKENS, type CleanupFn, type PluginUiContext } from "@pinea-deck/plugin-sdk";

import {
  acquirePluginStyles,
  createEl,
  createSparklineChart,
  releasePluginStyles,
} from "./dom.js";
import {
  aggregateCores,
  batteryTone,
  capacityForInterval,
  clampPercent,
  formatGbPair,
  formatLoad,
  formatPercent,
  formatPlatform,
  formatShortSpeed,
  formatSpeed,
  formatStorageSize,
  formatVram,
  normalizeIntervalSeconds,
  REFRESH_INTERVAL_OPTIONS,
  RollingSeries,
  TELEMETRY_ENDPOINT,
  tempTone,
  thresholdTone,
  type MetricTone,
  type PrimaryMetricKey,
  type TelemetrySnapshot,
} from "./telemetry.js";

const METRIC_OPTIONS: ReadonlyArray<{ key: PrimaryMetricKey; label: string }> = [
  { key: "cpu", label: "处理器" },
  { key: "mem", label: "内存" },
  { key: "net", label: "网络" },
];

const DEFAULT_GPU_LIMIT = 2;

function isMetricKey(value: string | null): value is PrimaryMetricKey {
  return value === "cpu" || value === "mem" || value === "net";
}

function chartStrokeVar(tone: MetricTone): string {
  switch (tone) {
    case "danger":
      return PINEA_TOKENS.danger;
    case "warn":
      return PINEA_TOKENS.warn;
    default:
      return PINEA_TOKENS.accent;
  }
}

function buildSkeleton(doc: Document): HTMLDivElement {
  const wrap = createEl(doc, "div", "psm-skel-page");
  wrap.setAttribute("data-skeleton", "true");
  wrap.setAttribute("aria-busy", "true");
  wrap.setAttribute("aria-label", "正在加载系统监控数据");

  const topBar = createEl(doc, "div", "psm-toolbar");
  const hostSkel = createEl(doc, "span", "psm-skel-bar");
  hostSkel.style.width = "140px";
  hostSkel.style.height = "18px";
  const ctrlSkel = createEl(doc, "span", "psm-skel-bar");
  ctrlSkel.style.width = "132px";
  ctrlSkel.style.height = "26px";
  topBar.append(hostSkel, ctrlSkel);

  const heroSkel = createEl(doc, "div", "psm-hero");
  const heroHead = createEl(doc, "div", "psm-hero-top");
  const bigSkel = createEl(doc, "span", "psm-skel-bar");
  bigSkel.style.width = "112px";
  bigSkel.style.height = "32px";
  const tabSkel = createEl(doc, "span", "psm-skel-bar");
  tabSkel.style.width = "168px";
  tabSkel.style.height = "26px";
  heroHead.append(bigSkel, tabSkel);
  const chartSkel = createEl(doc, "div", "psm-skel-chart");
  heroSkel.append(heroHead, chartSkel);

  const detailsWrap = createEl(doc, "div", "psm-skel-details");
  for (let i = 0; i < 4; i += 1) {
    const row = createEl(doc, "div", "psm-skel-row");
    const head = createEl(doc, "div", "psm-skel-row-head");
    const col1 = createEl(doc, "span", "psm-skel-bar");
    col1.style.width = "54px";
    col1.style.height = "13px";
    const col3 = createEl(doc, "span", "psm-skel-bar");
    col3.style.width = "48px";
    col3.style.height = "13px";
    head.append(col1, col3);

    const valBar = createEl(doc, "span", "psm-skel-bar");
    valBar.style.width = i === 0 ? "68%" : "56%";
    valBar.style.height = "18px";

    const meterBar = createEl(doc, "span", "psm-skel-bar");
    meterBar.style.width = "100%";
    meterBar.style.height = "6px";

    row.append(head, valBar, meterBar);
    detailsWrap.appendChild(row);
  }

  wrap.append(topBar, heroSkel, detailsWrap);
  return wrap;
}

/** 挂载系统监控页面（单一主导趋势图 + 紧凑无边框明细行）。 */
export function mountMonitorPage(container: HTMLElement, ctx: PluginUiContext): CleanupFn {
  const doc = container.ownerDocument;
  acquirePluginStyles(doc);
  container.replaceChildren();

  const initialParams = ctx.getQueryParams?.();
  const metricParam = initialParams?.get("metric") ?? null;
  let activeMetric: PrimaryMetricKey = isMetricKey(metricParam) ? metricParam : "cpu";
  let selectedNic = initialParams?.get("nic") ?? "";

  let disposed = false;
  let intervalSeconds = 1;
  let userModifiedInterval = false;
  let showAllGpus = false;
  let timerId: ReturnType<typeof setTimeout> | null = null;
  let activeController: AbortController | null = null;
  let latestSnapshot: TelemetrySnapshot | null = null;
  let lastSeriesTimestamp: number | null = null;

  const initialCap = capacityForInterval(intervalSeconds);
  const cpuSeries = new RollingSeries(initialCap);
  const memSeries = new RollingSeries(initialCap);
  const rxSeries = new RollingSeries(initialCap);
  const txSeries = new RollingSeries(initialCap);

  const root = createEl(doc, "section", "psm-root");
  root.setAttribute("data-plugin-view", "sys_monitor:monitor");

  // 首帧单阶段骨架图
  const skeletonEl = buildSkeleton(doc);

  // 主体内容（首帧数据到达后展示）
  const contentWrap = createEl(doc, "div", "psm-content");
  contentWrap.hidden = true;

  // 1. 无边框单行轻工具条
  const toolbar = createEl(doc, "div", "psm-toolbar");
  const hostGroup = createEl(doc, "div", "psm-host-group");
  const hostNameEl = createEl(doc, "span", "psm-host-name");
  const batteryEl = createEl(doc, "span", "psm-battery-text");
  batteryEl.hidden = true;
  const alertInlineEl = createEl(doc, "span", "psm-alert-inline", "连接中断");
  alertInlineEl.hidden = true;
  hostGroup.append(hostNameEl, batteryEl, alertInlineEl);

  const controls = createEl(doc, "div", "psm-controls");
  const segLabel = createEl(doc, "span", "psm-seg-label", "刷新间隔");
  const segGroup = createEl(doc, "div", "psm-seg");
  segGroup.setAttribute("role", "group");
  segGroup.setAttribute("aria-label", "刷新间隔");

  const intervalButtons = new Map<number, HTMLButtonElement>();
  for (const sec of REFRESH_INTERVAL_OPTIONS) {
    const btn = createEl(doc, "button", "psm-seg-btn", `${sec}s`);
    btn.type = "button";
    btn.setAttribute("aria-pressed", String(sec === intervalSeconds));
    btn.addEventListener("click", () => {
      userModifiedInterval = true;
      applyInterval(sec, true);
    });
    intervalButtons.set(sec, btn);
    segGroup.appendChild(btn);
  }
  controls.append(segLabel, segGroup);
  toolbar.append(hostGroup, controls);

  // 离线 / 失败提示条
  const banner = createEl(doc, "div", "psm-banner");
  banner.hidden = true;
  banner.setAttribute("role", "alert");
  const bannerMsg = createEl(doc, "span");
  const retryBtn = createEl(doc, "button", "psm-retry-btn", "重试");
  retryBtn.type = "button";
  retryBtn.addEventListener("click", () => {
    void pollNow();
  });
  banner.append(bannerMsg, retryBtn);

  // 2. 单一主导视觉锚点：顶部大趋势区
  const hero = createEl(doc, "section", "psm-hero");
  const heroTop = createEl(doc, "div", "psm-hero-top");

  const metricGroup = createEl(doc, "div", "psm-seg");
  metricGroup.setAttribute("role", "group");
  metricGroup.setAttribute("aria-label", "趋势指标切换");
  const metricButtons = new Map<PrimaryMetricKey, HTMLButtonElement>();
  for (const opt of METRIC_OPTIONS) {
    const btn = createEl(doc, "button", "psm-seg-btn", opt.label);
    btn.type = "button";
    btn.setAttribute("data-metric", opt.key);
    btn.setAttribute("aria-pressed", String(opt.key === activeMetric));
    btn.addEventListener("click", () => {
      selectMetric(opt.key);
    });
    metricButtons.set(opt.key, btn);
    metricGroup.appendChild(btn);
  }

  const nicPills = createEl(doc, "div", "psm-nic-pills");
  nicPills.setAttribute("role", "group");
  nicPills.setAttribute("aria-label", "选择网卡");
  nicPills.hidden = true;
  heroTop.append(metricGroup, nicPills);

  const heroReadout = createEl(doc, "div", "psm-hero-readout");
  const heroPrimary = createEl(doc, "div", "psm-hero-primary");
  const heroBigNum = createEl(doc, "span", "psm-big-num");
  const heroSub = createEl(doc, "div", "psm-hero-sub");
  heroPrimary.append(heroBigNum, heroSub);
  heroReadout.appendChild(heroPrimary);

  const sparkWrap = createEl(doc, "div", "psm-spark-wrap");
  const sparkLegend = createEl(doc, "div", "psm-spark-legend");
  const sparkLegendLeft = createEl(doc, "div", "psm-legend-keys");
  const sparkLegendRight = createEl(doc, "span");
  sparkLegend.append(sparkLegendLeft, sparkLegendRight);

  const heroChart = createSparklineChart(doc);
  sparkWrap.append(sparkLegend, heroChart.element);
  hero.append(heroTop, heroReadout, sparkWrap);

  // 3. 下方紧凑无边框明细行
  const details = createEl(doc, "div", "psm-details");

  function bindInteractiveRow(row: HTMLElement, metric: PrimaryMetricKey): void {
    row.classList.add("psm-detail-row--interactive");
    row.setAttribute("role", "button");
    row.setAttribute("tabindex", "0");
    row.setAttribute("data-metric-row", metric);
    row.addEventListener("click", () => {
      selectMetric(metric);
    });
    row.addEventListener("keydown", (event) => {
      if (event.key === "Enter" || event.key === " ") {
        event.preventDefault();
        selectMetric(metric);
      }
    });
  }

  // 3.1 处理器行
  const cpuRow = createEl(doc, "div", "psm-detail-row");
  bindInteractiveRow(cpuRow, "cpu");
  const cpuLabel = createEl(doc, "span", "psm-detail-label", "处理器");
  const cpuBody = createEl(doc, "div", "psm-detail-body");
  const cpuMain = createEl(doc, "div", "psm-detail-main");
  const cpuValEl = createEl(doc, "span", "psm-metric-val");
  const cpuMetaEl = createEl(doc, "span", "psm-detail-meta");
  const cpuLoadEl = createEl(doc, "span", "psm-detail-meta");
  cpuMain.append(cpuValEl, cpuMetaEl, cpuLoadEl);
  const cpuCoresWrap = createEl(doc, "div", "psm-cores");
  cpuBody.append(cpuMain, cpuCoresWrap);
  const cpuCueEl = createEl(doc, "span", "psm-detail-cue");
  cpuRow.append(cpuLabel, cpuBody, cpuCueEl);

  // 3.2 内存行
  const memRow = createEl(doc, "div", "psm-detail-row");
  bindInteractiveRow(memRow, "mem");
  const memLabel = createEl(doc, "span", "psm-detail-label", "内存");
  const memBody = createEl(doc, "div", "psm-detail-body");
  const memMain = createEl(doc, "div", "psm-detail-main");
  const memValEl = createEl(doc, "span", "psm-metric-val");
  const memGbEl = createEl(doc, "span", "psm-detail-meta");
  memMain.append(memValEl, memGbEl);
  const memMeter = createEl(doc, "div", "psm-meter");
  const memMeterFill = createEl(doc, "div", "psm-meter-fill");
  memMeter.appendChild(memMeterFill);
  const swapLine = createEl(doc, "div", "psm-sub-line");
  swapLine.hidden = true;
  const swapLabelEl = createEl(doc, "span", undefined, "交换内存");
  const swapValEl = createEl(doc, "span");
  swapLine.append(swapLabelEl, swapValEl);
  memBody.append(memMain, memMeter, swapLine);
  const memCueEl = createEl(doc, "span", "psm-detail-cue");
  memRow.append(memLabel, memBody, memCueEl);

  // 3.3 网络行
  const netRow = createEl(doc, "div", "psm-detail-row");
  bindInteractiveRow(netRow, "net");
  const netLabel = createEl(doc, "span", "psm-detail-label", "网络");
  const netBody = createEl(doc, "div", "psm-detail-body");
  const netMain = createEl(doc, "div", "psm-detail-main");
  const netRxEl = createEl(doc, "span", "psm-metric-val");
  const netTxEl = createEl(doc, "span", "psm-detail-meta");
  netMain.append(netRxEl, netTxEl);
  const netSub = createEl(doc, "div", "psm-sub-line");
  const netNicMeta = createEl(doc, "span", "psm-mono");
  netSub.appendChild(netNicMeta);
  netBody.append(netMain, netSub);
  const netCueEl = createEl(doc, "span", "psm-detail-cue");
  netRow.append(netLabel, netBody, netCueEl);

  // 3.4 磁盘行
  const diskRow = createEl(doc, "div", "psm-detail-row");
  const diskLabel = createEl(doc, "span", "psm-detail-label", "磁盘");
  const diskBody = createEl(doc, "div", "psm-detail-body");
  const diskMain = createEl(doc, "div", "psm-detail-main");
  const diskFreeEl = createEl(doc, "span", "psm-metric-val");
  const diskPctEl = createEl(doc, "span", "psm-detail-meta");
  const diskUsedEl = createEl(doc, "span", "psm-detail-meta");
  const diskMountEl = createEl(doc, "span", "psm-detail-meta psm-mono");
  diskMain.append(diskFreeEl, diskPctEl, diskUsedEl, diskMountEl);
  const diskMeter = createEl(doc, "div", "psm-meter");
  const diskMeterFill = createEl(doc, "div", "psm-meter-fill");
  diskMeter.appendChild(diskMeterFill);
  diskBody.append(diskMain, diskMeter);
  const diskSpacer = createEl(doc, "span", "psm-detail-cue");
  diskRow.append(diskLabel, diskBody, diskSpacer);

  // 3.5 温度与 GPU 行（无传感器且无 GPU 时完全隐藏）
  const auxRow = createEl(doc, "div", "psm-detail-row");
  auxRow.hidden = true;
  auxRow.setAttribute("data-section", "thermal-gpu");
  const auxLabel = createEl(doc, "span", "psm-detail-label", "温度与图形卡");
  const auxBody = createEl(doc, "div", "psm-detail-body");
  const auxSpacer = createEl(doc, "span", "psm-detail-cue");
  auxRow.append(auxLabel, auxBody, auxSpacer);

  details.append(cpuRow, memRow, netRow, diskRow, auxRow);
  contentWrap.append(toolbar, hero, details);
  root.append(banner, skeletonEl, contentWrap);
  container.appendChild(root);

  function clearScheduledPoll(): void {
    if (timerId !== null) {
      clearTimeout(timerId);
      timerId = null;
    }
  }

  function scheduleNextPoll(): void {
    if (disposed || doc.hidden) {
      return;
    }
    clearScheduledPoll();
    timerId = setTimeout(() => {
      timerId = null;
      void pollNow();
    }, Math.round(intervalSeconds * 1000));
  }

  function updateIntervalButtons(): void {
    for (const [sec, btn] of intervalButtons) {
      btn.setAttribute("aria-pressed", String(sec === intervalSeconds));
    }
  }

  function updateMetricActiveState(): void {
    for (const [key, btn] of metricButtons) {
      btn.setAttribute("aria-pressed", String(key === activeMetric));
    }
    const rowMap: ReadonlyArray<[PrimaryMetricKey, HTMLElement, HTMLSpanElement]> = [
      ["cpu", cpuRow, cpuCueEl],
      ["mem", memRow, memCueEl],
      ["net", netRow, netCueEl],
    ];
    for (const [key, row, cue] of rowMap) {
      const active = key === activeMetric;
      row.setAttribute("data-active", String(active));
      cue.textContent = active ? "当前趋势" : "趋势 →";
    }
  }

  function syncCpuDetailMeta(snap: TelemetrySnapshot): void {
    const cores = Array.isArray(snap.cpu?.cores) ? snap.cpu.cores : [];
    const coreCount = snap.cpu?.core_count ?? cores.length;
    const hideDuplicatedMeta = activeMetric === "cpu";
    cpuMetaEl.textContent = coreCount > 0 ? `${coreCount} 核心` : "";
    cpuMetaEl.hidden = hideDuplicatedMeta || coreCount <= 0;
    cpuLoadEl.textContent = `负载 ${formatLoad(snap.cpu?.load)}`;
    cpuLoadEl.hidden = hideDuplicatedMeta;
  }

  function selectMetric(next: PrimaryMetricKey): void {
    if (activeMetric === next) {
      return;
    }
    activeMetric = next;
    ctx.setQueryParam?.("metric", next);
    updateMetricActiveState();
    if (latestSnapshot) {
      renderHero(latestSnapshot);
      syncCpuDetailMeta(latestSnapshot);
    }
  }

  function applyInterval(nextSec: number, persist: boolean): void {
    const normalized = normalizeIntervalSeconds(nextSec);
    intervalSeconds = normalized;
    const cap = capacityForInterval(normalized);
    cpuSeries.setCapacity(cap);
    memSeries.setCapacity(cap);
    rxSeries.setCapacity(cap);
    txSeries.setCapacity(cap);
    updateIntervalButtons();
    if (latestSnapshot) {
      renderHero(latestSnapshot);
    }
    if (persist) {
      void ctx.saveSettings({ interval_s: normalized }).catch(() => {
        if (!disposed) {
          ctx.notify("warn", "刷新间隔保存失败，当前仅临时生效");
        }
      });
    }
    if (!disposed && activeController === null) {
      scheduleNextPoll();
    }
  }

  function resolveActiveNic(snap: TelemetrySnapshot): {
    nicNames: string[];
    activeNic: string;
  } {
    const interfaces = snap.net?.interfaces ?? {};
    const nicNames = Object.keys(interfaces);
    if (!selectedNic || !interfaces[selectedNic]) {
      selectedNic =
        (snap.net?.primary && interfaces[snap.net.primary] ? snap.net.primary : nicNames[0]) ?? "";
    }
    return { nicNames, activeNic: selectedNic };
  }

  function renderHero(snap: TelemetrySnapshot): void {
    const { nicNames, activeNic } = resolveActiveNic(snap);
    const showNicSwitcher = activeMetric === "net" && nicNames.length > 1;
    nicPills.hidden = !showNicSwitcher;
    nicPills.replaceChildren();

    if (showNicSwitcher) {
      for (const nic of nicNames) {
        const btn = createEl(doc, "button", "psm-nic-btn", nic);
        btn.type = "button";
        btn.setAttribute("aria-pressed", String(nic === activeNic));
        btn.addEventListener("click", () => {
          if (selectedNic !== nic) {
            selectedNic = nic;
            ctx.setQueryParam?.("nic", nic);
            rxSeries.clear();
            txSeries.clear();
            if (latestSnapshot) {
              const info = latestSnapshot.net?.interfaces?.[nic];
              if (info) {
                rxSeries.push(info.speed_rx);
                txSeries.push(info.speed_tx);
              }
              renderSnapshot(latestSnapshot);
            }
          }
        });
        nicPills.appendChild(btn);
      }
    }

    sparkLegendLeft.replaceChildren();
    heroSub.replaceChildren();

    if (activeMetric === "cpu") {
      const cpuPct = clampPercent(snap.cpu?.percent);
      const tone = thresholdTone(cpuPct);
      const cores = Array.isArray(snap.cpu?.cores) ? snap.cpu.cores : [];
      const coreCount = snap.cpu?.core_count ?? cores.length;

      heroBigNum.textContent = formatPercent(cpuPct, 1);
      heroBigNum.className = `psm-big-num psm-tone-${tone}`;

      if (coreCount > 0) {
        heroSub.appendChild(createEl(doc, "span", undefined, `${coreCount} 核心`));
      }
      heroSub.appendChild(createEl(doc, "span", undefined, `负载 ${formatLoad(snap.cpu?.load)}`));

      sparkLegendLeft.appendChild(createEl(doc, "span", undefined, "最近 60 秒处理器占用"));
      sparkLegendRight.textContent = "";
      heroChart.update(
        [
          {
            values: cpuSeries.values(),
            strokeVar: chartStrokeVar(tone),
            formatValue: (val) => formatPercent(val, 1),
          },
        ],
        100,
        "处理器 60 秒趋势图",
        intervalSeconds,
      );
      return;
    }

    if (activeMetric === "mem") {
      const memPct = clampPercent(snap.mem?.percent);
      const tone = thresholdTone(memPct);

      heroBigNum.textContent = formatPercent(memPct, 1);
      heroBigNum.className = `psm-big-num psm-tone-${tone}`;
      heroSub.appendChild(
        createEl(doc, "span", undefined, formatGbPair(snap.mem?.used ?? 0, snap.mem?.total ?? 0)),
      );

      sparkLegendLeft.appendChild(createEl(doc, "span", undefined, "最近 60 秒内存占用"));
      sparkLegendRight.textContent = "";
      heroChart.update(
        [
          {
            values: memSeries.values(),
            strokeVar: chartStrokeVar(tone),
            formatValue: (val) => formatPercent(val, 1),
          },
        ],
        100,
        "内存 60 秒趋势图",
        intervalSeconds,
      );
      return;
    }

    const activeInfo = activeNic ? snap.net?.interfaces?.[activeNic] : undefined;
    const rx = activeInfo?.speed_rx ?? 0;
    const tx = activeInfo?.speed_tx ?? 0;
    const netPeak = Math.max(1024, rxSeries.max(1024), txSeries.max(1024));

    heroBigNum.textContent = `下行 ${formatSpeed(rx)}`;
    heroBigNum.className = "psm-big-num psm-tone-normal";
    heroSub.appendChild(createEl(doc, "span", undefined, `上行 ${formatSpeed(tx)}`));
    if (activeInfo?.ip) {
      heroSub.appendChild(createEl(doc, "span", "psm-mono", activeInfo.ip));
    }

    const rxItem = createEl(doc, "span", "psm-legend-item");
    const rxSwatch = createEl(doc, "span", "psm-legend-swatch");
    rxSwatch.style.background = PINEA_TOKENS.accent;
    rxItem.append(rxSwatch, createEl(doc, "span", undefined, "下行"));

    const txItem = createEl(doc, "span", "psm-legend-item");
    const txSwatch = createEl(doc, "span", "psm-legend-swatch");
    txSwatch.style.background = PINEA_TOKENS.fgMuted;
    txItem.append(txSwatch, createEl(doc, "span", undefined, "上行"));

    sparkLegendLeft.append(rxItem, txItem);
    sparkLegendRight.textContent = `峰值 ${formatShortSpeed(netPeak)}`;
    heroChart.update(
      [
        {
          values: rxSeries.values(),
          strokeVar: PINEA_TOKENS.accent,
          label: "↓",
          formatValue: formatSpeed,
        },
        {
          values: txSeries.values(),
          strokeVar: PINEA_TOKENS.fgMuted,
          label: "↑",
          formatValue: formatSpeed,
        },
      ],
      netPeak,
      "网络 60 秒吞吐趋势图",
      intervalSeconds,
    );
  }

  function renderSnapshot(snap: TelemetrySnapshot): void {
    skeletonEl.hidden = true;
    contentWrap.hidden = false;

    const platformLabel = formatPlatform(snap.platform);
    hostNameEl.textContent = snap.host || "本机";
    hostNameEl.title = platformLabel;

    if (snap.battery?.present && typeof snap.battery.percent === "number") {
      const bPct = Math.round(snap.battery.percent);
      const bTone = batteryTone(bPct, snap.battery.plugged);
      batteryEl.hidden = false;
      batteryEl.className = `psm-battery-text psm-tone-${bTone}`;
      batteryEl.textContent = snap.battery.plugged ? `电量 ${bPct}% 充电中` : `电量 ${bPct}%`;
    } else {
      batteryEl.hidden = true;
    }

    updateMetricActiveState();
    renderHero(snap);

    // 处理器明细（主趋势区已选中处理器时隐藏重复的核心数与负载文本）
    const cpuPct = clampPercent(snap.cpu?.percent);
    const cpuTone = thresholdTone(cpuPct);
    const cores = Array.isArray(snap.cpu?.cores) ? snap.cpu.cores : [];
    const coreCount = snap.cpu?.core_count ?? cores.length;
    cpuValEl.textContent = formatPercent(cpuPct, 1);
    cpuValEl.className = `psm-metric-val psm-tone-${cpuTone}`;
    syncCpuDetailMeta(snap);

    cpuCoresWrap.replaceChildren();
    const bucketedCores = aggregateCores(cores, 32);
    cpuCoresWrap.hidden = bucketedCores.length === 0;
    if (bucketedCores.length > 0) {
      cpuCoresWrap.title =
        cores.length > 32
          ? `共 ${coreCount} 核心（按 32 组峰值聚合）`
          : `共 ${coreCount} 核心`;
      for (const coreVal of bucketedCores) {
        const col = createEl(doc, "div", "psm-core-col");
        const fill = createEl(doc, "div", "psm-core-fill");
        fill.style.height = `${Math.max(4, Math.round(coreVal))}%`;
        fill.setAttribute("data-tone", thresholdTone(coreVal));
        col.appendChild(fill);
        cpuCoresWrap.appendChild(col);
      }
    }

    // 内存明细
    const memPct = clampPercent(snap.mem?.percent);
    const memTone = thresholdTone(memPct);
    memValEl.textContent = formatPercent(memPct, 1);
    memValEl.className = `psm-metric-val psm-tone-${memTone}`;
    memGbEl.textContent = formatGbPair(snap.mem?.used ?? 0, snap.mem?.total ?? 0);
    memMeterFill.style.width = `${memPct}%`;
    memMeterFill.setAttribute("data-tone", memTone);

    const swapTotal = snap.mem?.swap_total ?? 0;
    if (swapTotal > 0) {
      const swapUsed = snap.mem?.swap_used ?? 0;
      const swapPct = clampPercent(snap.mem?.swap_percent);
      swapLine.hidden = false;
      swapValEl.textContent = `${formatGbPair(swapUsed, swapTotal)} (${Math.round(swapPct)}%)`;
    } else {
      swapLine.hidden = true;
    }

    // 网络明细（仅展示一次网卡名，无 `·`）
    const { activeNic } = resolveActiveNic(snap);
    const activeInfo = activeNic ? snap.net?.interfaces?.[activeNic] : undefined;
    netRxEl.textContent = `下行 ${formatSpeed(activeInfo?.speed_rx ?? 0)}`;
    netTxEl.textContent = `上行 ${formatSpeed(activeInfo?.speed_tx ?? 0)}`;
    if (activeNic) {
      netSub.hidden = false;
      netNicMeta.textContent = activeInfo?.ip ? `${activeNic} ${activeInfo.ip}` : activeNic;
    } else {
      netSub.hidden = true;
    }

    // 磁盘明细
    const disk = snap.disk;
    const diskPct = clampPercent(disk?.percent);
    const diskTone = thresholdTone(diskPct);
    diskFreeEl.textContent = disk ? `${formatStorageSize(disk.free)} 可用` : "";
    diskFreeEl.className = "psm-metric-val psm-tone-normal";
    diskPctEl.textContent = formatPercent(diskPct, 1);
    diskPctEl.className = `psm-detail-meta psm-tone-${diskTone}`;
    diskUsedEl.textContent =
      disk && disk.total > 0
        ? `已用 ${formatStorageSize(disk.used)} / ${formatStorageSize(disk.total)}`
        : "";
    diskMountEl.textContent = disk?.mount || "/";
    diskMeterFill.style.width = `${diskPct}%`;
    diskMeterFill.setAttribute("data-tone", diskTone);

    // 温度与 GPU 明细（无传感器且无 GPU 时完全隐藏）
    const cpuTemps = snap.temp?.cpu ?? [];
    const gpus = snap.gpu ?? [];
    auxBody.replaceChildren();

    if (cpuTemps.length === 0 && gpus.length === 0) {
      auxRow.hidden = true;
    } else {
      auxRow.hidden = false;
      if (cpuTemps.length > 0) {
        const maxTemp = Math.max(...cpuTemps);
        const tempLine = createEl(doc, "div", "psm-sub-line");
        const tempLabel = createEl(doc, "span", undefined, "处理器温度");
        tempLabel.title = `${cpuTemps.length} 个温度传感器`;
        const tempVal = createEl(
          doc,
          "span",
          `psm-tone-${tempTone(maxTemp)}`,
          `${maxTemp.toFixed(1)}°C`,
        );
        tempLine.append(tempLabel, tempVal);
        auxBody.appendChild(tempLine);
      }

      if (gpus.length > 0) {
        const gpuList = createEl(doc, "div", "psm-gpu-list");
        const visibleGpus = showAllGpus ? gpus : gpus.slice(0, DEFAULT_GPU_LIMIT);
        for (const gpu of visibleGpus) {
          const item = createEl(doc, "div", "psm-gpu-item");
          const gLoad = clampPercent(gpu.load);
          const gTone = thresholdTone(gLoad);

          const head = createEl(doc, "div", "psm-sub-line");
          head.appendChild(createEl(doc, "span", undefined, gpu.name || "图形卡"));
          const tempPart = typeof gpu.temp_c === "number" ? ` ${Math.round(gpu.temp_c)}°C` : "";
          head.appendChild(
            createEl(doc, "span", `psm-tone-${gTone}`, `${Math.round(gLoad)}%${tempPart}`),
          );

          const bar = createEl(doc, "div", "psm-meter");
          const fill = createEl(doc, "div", "psm-meter-fill");
          fill.style.width = `${gLoad}%`;
          fill.setAttribute("data-tone", gTone);
          bar.appendChild(fill);

          const vramLine = createEl(doc, "div", "psm-sub-line");
          vramLine.appendChild(
            createEl(doc, "span", undefined, formatVram(gpu.mem_used_mb, gpu.mem_total_mb)),
          );
          vramLine.appendChild(createEl(doc, "span", undefined, formatPercent(gpu.mem_percent, 0)));

          item.append(head, bar, vramLine);
          gpuList.appendChild(item);
        }
        auxBody.appendChild(gpuList);

        if (gpus.length > DEFAULT_GPU_LIMIT) {
          const toggleBtn = createEl(
            doc,
            "button",
            "psm-text-btn",
            showAllGpus ? "收起" : `显示更多（共 ${gpus.length} 项）`,
          );
          toggleBtn.type = "button";
          toggleBtn.addEventListener("click", () => {
            showAllGpus = !showAllGpus;
            if (latestSnapshot) {
              renderSnapshot(latestSnapshot);
            }
          });
          auxBody.appendChild(toggleBtn);
        }
      }
    }
  }

  function renderErrorState(reason: string): void {
    skeletonEl.hidden = true;
    banner.hidden = false;
    bannerMsg.textContent = "暂时无法获取系统监控数据，请检查本地服务是否正在运行";
    bannerMsg.title = reason;

    if (latestSnapshot) {
      alertInlineEl.hidden = false;
      renderHero(latestSnapshot);
    }
  }

  async function pollNow(): Promise<void> {
    if (disposed || doc.hidden) {
      return;
    }
    activeController?.abort();
    const controller = new AbortController();
    activeController = controller;

    try {
      const snap = await ctx.rpc.getJson<TelemetrySnapshot>(TELEMETRY_ENDPOINT, {
        signal: controller.signal,
        timeoutMs: 4000,
      });
      if (disposed || controller.signal.aborted) {
        return;
      }
      latestSnapshot = snap;
      banner.hidden = true;
      alertInlineEl.hidden = true;

      // 后台按固定周期采样，前端轮询偶尔会读到同一份快照：
      // 同一快照只写入一个趋势点，避免趋势图出现重复采样与时间轴偏移。
      const snapTimestamp =
        typeof snap.timestamp === "number" && Number.isFinite(snap.timestamp)
          ? snap.timestamp
          : null;
      const isFreshSample = snapTimestamp === null || snapTimestamp !== lastSeriesTimestamp;
      if (isFreshSample) {
        lastSeriesTimestamp = snapTimestamp;
        const rawCpu = snap.cpu?.percent;
        cpuSeries.push(
          typeof rawCpu === "number" && Number.isFinite(rawCpu) ? clampPercent(rawCpu) : null,
        );
        const rawMem = snap.mem?.percent;
        memSeries.push(
          typeof rawMem === "number" && Number.isFinite(rawMem) ? clampPercent(rawMem) : null,
        );

        const { activeNic } = resolveActiveNic(snap);
        const nicInfo = activeNic ? snap.net?.interfaces?.[activeNic] : undefined;
        rxSeries.push(nicInfo ? nicInfo.speed_rx : null);
        txSeries.push(nicInfo ? nicInfo.speed_tx : null);
      }

      renderSnapshot(snap);
    } catch (err) {
      if (disposed || controller.signal.aborted) {
        return;
      }
      cpuSeries.pushGap();
      memSeries.pushGap();
      rxSeries.pushGap();
      txSeries.pushGap();
      lastSeriesTimestamp = null;
      const reason = err instanceof Error ? err.message : "连接失败";
      renderErrorState(reason);
    } finally {
      if (activeController === controller) {
        activeController = null;
        scheduleNextPoll();
      }
    }
  }

  const handlePopState = (): void => {
    if (disposed) {
      return;
    }
    const params = ctx.getQueryParams?.();
    if (!params) {
      return;
    }
    const rawMetric = params.get("metric");
    const nextMetric: PrimaryMetricKey = isMetricKey(rawMetric) ? rawMetric : "cpu";
    const nextNic = params.get("nic") ?? "";
    const metricChanged = nextMetric !== activeMetric;
    const nicChanged = nextNic !== selectedNic;
    if (!metricChanged && !nicChanged) {
      return;
    }
    activeMetric = nextMetric;
    if (nicChanged) {
      selectedNic = nextNic;
      rxSeries.clear();
      txSeries.clear();
      if (latestSnapshot && nextNic) {
        const info = latestSnapshot.net?.interfaces?.[nextNic];
        if (info) {
          rxSeries.push(info.speed_rx);
          txSeries.push(info.speed_tx);
        }
      }
    }
    updateMetricActiveState();
    if (latestSnapshot) {
      renderSnapshot(latestSnapshot);
    }
  };

  const visibilityChanged = () => {
    clearScheduledPoll();
    if (doc.hidden) activeController?.abort();
    else void pollNow();
  };
  doc.addEventListener("visibilitychange", visibilityChanged);
  const viewWindow = doc.defaultView;
  viewWindow?.addEventListener("popstate", handlePopState);

  // 并行读取已保存设置与首次数据，避免串行等待延迟首屏
  void ctx
    .getSettings<{ interval_s?: unknown }>()
    .then((settings) => {
      if (disposed || userModifiedInterval) {
        return;
      }
      if (settings && settings.interval_s !== undefined) {
        applyInterval(Number(settings.interval_s), false);
      }
    })
    .catch(() => {
      // 设置读取失败时保留默认 1s
    });

  void pollNow();

  return () => {
    disposed = true;
    doc.removeEventListener("visibilitychange", visibilityChanged);
    viewWindow?.removeEventListener("popstate", handlePopState);
    clearScheduledPoll();
    activeController?.abort();
    activeController = null;
    heroChart.destroy();
    releasePluginStyles(doc);
    container.replaceChildren();
  };
}
