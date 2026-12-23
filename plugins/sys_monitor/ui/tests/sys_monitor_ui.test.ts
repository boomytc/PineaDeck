import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  PINEA_TOKENS,
  PluginRpcClient,
  type PluginNavigateTarget,
  type PluginUiContext,
} from "@pinea-deck/plugin-sdk";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  acquirePluginStyles,
  buildSparklineSvg,
  computeReadoutLeft,
  createSparklineChart,
  DEFAULT_CHART_HEIGHT,
  nearestSlotIndex,
  releasePluginStyles,
} from "../src/dom.js";
import plugin, { type TelemetrySnapshot } from "../src/index.js";
import {
  aggregateCores,
  formatLoad,
  formatPercent,
  formatPlatform,
  formatRelativeTime,
  formatSpeed,
  formatVram,
  RollingSeries,
} from "../src/telemetry.js";

const SAMPLE_TELEMETRY: TelemetrySnapshot = {
  host: "MacBook-Pro",
  platform: "darwin",
  timestamp: 1760000000.5,
  cpu: {
    percent: 42.5,
    cores: [35.0, 50.0, 41.0, 44.0],
    core_count: 4,
    load: [1.25, 1.1, 0.95],
  },
  mem: {
    used: 10 * 1024 ** 3,
    total: 16 * 1024 ** 3,
    percent: 62.5,
    swap_used: 1 * 1024 ** 3,
    swap_total: 4 * 1024 ** 3,
    swap_percent: 25,
  },
  net: {
    primary: "en0",
    interfaces: {
      en0: { speed_rx: 256 * 1024, speed_tx: 64 * 1024, ip: "192.168.1.24" },
      en1: { speed_rx: 1024, speed_tx: 512, ip: "10.0.0.5" },
    },
  },
  disk: {
    mount: "/",
    used: 200 * 1024 ** 3,
    free: 300 * 1024 ** 3,
    total: 500 * 1024 ** 3,
    percent: 40.0,
  },
  battery: {
    present: true,
    percent: 88,
    plugged: true,
  },
  temp: {
    cpu: [54.2, 56.8],
  },
  gpu: [
    {
      name: "RTX 4070",
      load: 36,
      mem_used_mb: 2048,
      mem_total_mb: 8192,
      mem_percent: 25,
      temp_c: 58,
    },
  ],
};

function createMockContext(options?: {
  telemetry?: TelemetrySnapshot;
  telemetrySequence?: Array<TelemetrySnapshot | Error>;
  failTelemetry?: boolean;
  failSaveSettings?: boolean;
  intervalS?: number;
  initialQuery?: Record<string, string>;
  settingsDelayMs?: number;
  telemetryDelayMs?: number;
}) {
  let seqIndex = 0;
  const fetchSpy = vi.fn<typeof fetch>(async () => {
    if (options?.telemetryDelayMs) {
      await new Promise((resolve) => setTimeout(resolve, options.telemetryDelayMs));
    }
    if (options?.telemetrySequence && options.telemetrySequence.length > 0) {
      const idx = Math.min(seqIndex, options.telemetrySequence.length - 1);
      seqIndex += 1;
      const next = options.telemetrySequence[idx]!;
      if (next instanceof Error) {
        return new Response(next.message, { status: 503 });
      }
      return new Response(JSON.stringify(next), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }
    if (options?.failTelemetry) {
      return new Response("service unavailable", { status: 503 });
    }
    return new Response(JSON.stringify(options?.telemetry ?? SAMPLE_TELEMETRY), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
  });

  const saveSettingsSpy = vi.fn(async () => {
    if (options?.failSaveSettings) {
      throw new Error("disk read-only");
    }
  });
  const notifySpy = vi.fn();
  const navigateSpy = vi.fn<(target: PluginNavigateTarget) => void>();
  const queryParams = new URLSearchParams(options?.initialQuery);
  const setQueryParamSpy = vi.fn((key: string, value: string | null) => {
    if (value === null) {
      queryParams.delete(key);
    } else {
      queryParams.set(key, value);
    }
  });

  const rpc = new PluginRpcClient({
    pluginId: "sys_monitor",
    baseUrl: "http://127.0.0.1:8895",
    fetchImpl: fetchSpy,
  });

  const ctx: PluginUiContext = {
    pluginId: "sys_monitor",
    theme: "dark",
    rpc,
    subscribeEvents: () => () => {},
    getSettings: async <T = Record<string, unknown>>() => {
      if (options?.settingsDelayMs) {
        await new Promise((resolve) => setTimeout(resolve, options.settingsDelayMs));
      }
      return { interval_s: options?.intervalS ?? 1.0 } as T;
    },
    saveSettings: saveSettingsSpy,
    notify: notifySpy,
    navigate: navigateSpy,
    getQueryParams: () => new URLSearchParams(queryParams),
    setQueryParam: setQueryParamSpy,
  };

  return {
    ctx,
    fetchSpy,
    saveSettingsSpy,
    notifySpy,
    navigateSpy,
    setQueryParamSpy,
    queryParams,
  };
}

describe("plugins/sys_monitor/ui 动态 ESM 插件契约与渲染", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    document.body.replaceChildren();
    document.head.replaceChildren();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("默认导出通过 definePineaPlugin 仅贡献 monitor 独立页面，不侵入首页概览", () => {
    expect(plugin.id).toBe("sys_monitor");
    expect(plugin.name).toBe("系统监控");
    expect(Object.isFrozen(plugin)).toBe(true);
    expect(plugin.pages?.map((p) => p.id)).toEqual(["monitor"]);
  });

  it("telemetry 工具函数支持 null 空缺、友好平台名、无 · 负载与中文显存", () => {
    expect(formatLoad([1.25, 1.1, 0.95])).toBe("1.25 / 1.10 / 0.95");
    expect(formatLoad(undefined)).toBe("-- / -- / --");
    expect(formatVram(2048, 8192)).toBe("显存 2.0 / 8.0 GB");
    expect(formatVram(0, 0)).toBe("显存 --");
    expect(formatPlatform("darwin")).toBe("macOS");
    expect(formatPlatform("win32")).toBe("Windows");
    expect(formatPlatform("windows")).toBe("Windows");
    expect(formatPlatform("linux")).toBe("Linux");
    expect(formatRelativeTime(4, 5, 1)).toBe("最新");
    expect(formatRelativeTime(2, 5, 1)).toBe("-2s");
    expect(formatRelativeTime(1, 5, 2)).toBe("-6s");
    expect(formatRelativeTime(0, 1, 5)).toBe("最新");
    expect(nearestSlotIndex(6, 360, 5)).toBe(0);
    expect(nearestSlotIndex(354, 360, 5)).toBe(4);
    expect(nearestSlotIndex(180, 360, 5)).toBe(2);
    expect(nearestSlotIndex(100, 360, 0)).toBe(-1);
    expect(nearestSlotIndex(100, 360, 1)).toBe(0);
    // 左右边缘水平夹紧不溢出
    expect(computeReadoutLeft(6, 90, 360)).toBe(14);
    expect(computeReadoutLeft(354, 90, 360)).toBe(256);
    expect(computeReadoutLeft(10, 400, 200)).toBe(6);

    const series = new RollingSeries(5);
    series.push(25);
    series.push(Number.NaN);
    series.pushGap();
    series.push(Number.POSITIVE_INFINITY);
    series.push(80);
    expect(series.values()).toEqual([25, null, null, null, 80]);
    expect(series.max(10)).toBe(80);

    // >32 核按分桶取最大值聚合
    const cores64 = Array.from({ length: 64 }, (_, i) => (i === 3 ? 91 : 15));
    const bucketed = aggregateCores(cores64, 32);
    expect(bucketed.length).toBe(32);
    expect(Math.max(...bucketed)).toBe(91);
  });

  it("buildSparklineSvg 单点仅绘 5×5 实心方块且不伪造横线，断连 null 按段切分且零 polygon", () => {
    // 1. 首帧单点：无 polyline、无 polygon、无 preserveAspectRatio="none"、1 个 5×5 rect
    const singleSvg = buildSparklineSvg(
      document,
      [{ values: [42], strokeVar: PINEA_TOKENS.accent }],
      100,
      360,
      136,
    );
    expect(singleSvg.getAttribute("viewBox")).toBe("0 0 360 136");
    expect(singleSvg.hasAttribute("preserveAspectRatio")).toBe(false);
    expect(singleSvg.querySelectorAll("polygon").length).toBe(0);
    expect(singleSvg.querySelectorAll("polyline").length).toBe(0);
    const singleRects = singleSvg.querySelectorAll('rect[data-point="true"]');
    expect(singleRects.length).toBe(1);
    expect(singleRects[0]?.getAttribute("width")).toBe("5");
    expect(singleRects[0]?.getAttribute("height")).toBe("5");

    // 2. 含断连 null 与孤立点：[20, 40, null, 60, null, 30, 80] -> 2 条折线 + 5 个方点，零 polygon
    const gapSvg = buildSparklineSvg(
      document,
      [{ values: [20, 40, null, 60, null, 30, 80], strokeVar: PINEA_TOKENS.accent }],
      100,
      360,
      136,
    );
    const polylines = gapSvg.querySelectorAll("polyline");
    expect(polylines.length).toBe(2);
    expect(polylines[0]?.getAttribute("stroke-linecap")).toBe("square");
    expect(polylines[0]?.getAttribute("stroke-linejoin")).toBe("miter");
    expect(gapSvg.querySelectorAll("polygon").length).toBe(0);
    expect(gapSvg.querySelectorAll('rect[data-point="true"]').length).toBe(5);

    // 3. >24 点等距抽样并强制保留首尾与局部极值点
    const dense = Array.from({ length: 50 }, (_, i) => (i === 23 ? 98 : 30));
    const denseSvg = buildSparklineSvg(
      document,
      [{ values: dense, strokeVar: PINEA_TOKENS.accent }],
      100,
      360,
      136,
    );
    expect(denseSvg.querySelectorAll("polyline").length).toBe(1);
    const denseRects = denseSvg.querySelectorAll('rect[data-point="true"]');
    expect(denseRects.length).toBeLessThan(dense.length);
    expect(denseRects.length).toBeGreaterThanOrEqual(16);
  });

  it("样式采用引用计数挂载，多视图共享且全部卸载后彻底移除 <style>", () => {
    acquirePluginStyles(document);
    acquirePluginStyles(document);
    const styleEl = document.head.querySelector('style[data-pinea-plugin="sys_monitor"]');
    expect(styleEl).not.toBeNull();
    expect(styleEl?.textContent).toContain("--pinea-fg");
    expect(styleEl?.textContent).toContain("container-type: inline-size");
    expect(styleEl?.textContent).toContain("@container (min-width: 640px)");
    expect(styleEl?.textContent).toContain("grid-template-columns: repeat(2, minmax(0, 1fr))");
    expect(styleEl?.textContent).toContain("height: 144px");
    expect(styleEl?.textContent).toContain(".psm-skel-details");
    expect(styleEl?.textContent).toContain("--pinea-accent-border");
    expect(styleEl?.textContent).not.toMatch(/\.psm-detail-row\s*\{[^}]*margin-inline:\s*-10px/);
    expect(styleEl?.textContent).not.toMatch(/\.psm-skel-row\s*\{[^}]*margin-inline:\s*-10px/);
    expect(styleEl?.textContent).not.toContain("@media");
    expect(DEFAULT_CHART_HEIGHT).toBe(144);

    releasePluginStyles(document);
    expect(document.head.querySelector('style[data-pinea-plugin="sys_monitor"]')).not.toBeNull();

    releasePluginStyles(document);
    expect(document.head.querySelector('style[data-pinea-plugin="sys_monitor"]')).toBeNull();
  });

  it("monitor 页面单主导趋势布局支持指标/网卡 URL 同步、保存失败 warn 通知与无泄漏卸载", async () => {
    const { ctx, fetchSpy, saveSettingsSpy, notifySpy, setQueryParamSpy } = createMockContext({
      intervalS: 2,
      failSaveSettings: true,
    });
    const container = document.createElement("div");
    document.body.appendChild(container);

    const cleanup = await plugin.pages![0]!.mount(container, ctx);

    // 首帧未返回前显示单阶段骨架图（匹配 2 列网格骨架），不闪现 "--" 或 "未启用"
    expect(container.querySelector('[data-skeleton="true"]')).not.toBeNull();
    expect(container.querySelector(".psm-skel-details")).not.toBeNull();
    expect(container.textContent).not.toContain("未启用");

    await vi.waitFor(() => {
      expect(container.textContent).toContain("MacBook-Pro");
      expect(container.textContent).toContain("42.5%");
      expect(container.textContent).toContain("62.5%");
      expect(container.textContent).toContain("RTX 4070");
    });

    // 顶栏无 DARWIN 胶囊、无常态绿点、无 "·" 分隔符，且不展示冗余 0-100% 量程与重复处理器元信息
    expect(container.textContent).not.toContain("DARWIN");
    expect(container.textContent).not.toContain("·");
    expect(container.textContent).not.toContain("0-100%");
    expect(container.querySelector(".psm-dot")).toBeNull();
    const cpuDetailMetas = Array.from(
      container.querySelectorAll('[data-metric-row="cpu"] .psm-detail-meta'),
    ) as HTMLElement[];
    expect(cpuDetailMetas.every((el) => el.hidden)).toBe(true);

    // 仅 1 个主导趋势 SVG，首帧单点仅渲染 5×5 方块且零 polygon/polyline
    const svgs = container.querySelectorAll("svg.psm-spark-svg");
    expect(svgs.length).toBe(1);
    expect(container.querySelectorAll("svg polygon").length).toBe(0);
    expect(container.querySelectorAll('svg rect[data-point="true"]').length).toBe(1);

    // 点击内存明细行切换主导趋势并同步至 URL ?metric=mem，同时处理器明细行恢复展示核心数与负载
    const memRow = container.querySelector('[data-metric-row="mem"]') as HTMLElement | null;
    expect(memRow).not.toBeNull();
    memRow!.click();
    expect(setQueryParamSpy).toHaveBeenCalledWith("metric", "mem");
    expect(container.querySelector('button[data-metric="mem"]')?.getAttribute("aria-pressed")).toBe(
      "true",
    );
    expect(cpuDetailMetas.every((el) => !el.hidden)).toBe(true);
    expect(container.textContent).not.toContain("0-100%");

    // 切换到网络态后展示多网卡切换并同步 ?nic=en1
    const netBtn = container.querySelector('button[data-metric="net"]') as HTMLButtonElement | null;
    expect(netBtn).not.toBeNull();
    netBtn!.click();
    expect(setQueryParamSpy).toHaveBeenCalledWith("metric", "net");

    const en1Btn = Array.from(container.querySelectorAll("button.psm-nic-btn")).find(
      (el) => el.textContent === "en1",
    ) as HTMLButtonElement | undefined;
    expect(en1Btn).toBeDefined();
    en1Btn!.click();
    expect(setQueryParamSpy).toHaveBeenCalledWith("nic", "en1");
    expect(container.textContent).toContain("en1 10.0.0.5");

    // 刷新间隔仅 1s / 2s / 5s，保存失败发送 warn 通知
    const segTexts = Array.from(container.querySelectorAll(".psm-toolbar button.psm-seg-btn")).map(
      (b) => b.textContent,
    );
    expect(segTexts).toEqual(["1s", "2s", "5s"]);

    const btn5s = Array.from(container.querySelectorAll(".psm-toolbar button.psm-seg-btn")).find(
      (el) => el.textContent === "5s",
    ) as HTMLButtonElement | undefined;
    btn5s!.click();
    expect(saveSettingsSpy).toHaveBeenCalledWith({ interval_s: 5 });
    await vi.waitFor(() => {
      expect(notifySpy).toHaveBeenCalledWith("warn", expect.stringContaining("刷新间隔保存失败"));
    });

    // 卸载清理全部子节点、定时器和注入样式
    const callsBeforeUnmount = fetchSpy.mock.calls.length;
    (cleanup as () => void)();
    expect(container.childNodes.length).toBe(0);
    expect(document.head.querySelector('style[data-pinea-plugin="sys_monitor"]')).toBeNull();
    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(15_000);
    expect(fetchSpy.mock.calls.length).toBe(callsBeforeUnmount);
  });

  it("monitor 页面并发重试中断旧请求时，旧请求 finally 不得提前排程误杀新请求，且响应 popstate 同步 URL 参数", async () => {
    const pendingRequests: Array<{
      signal: AbortSignal | null | undefined;
      resolve: (res: Response) => void;
    }> = [];

    const fetchSpy = vi.fn<typeof fetch>((_input, init) => {
      return new Promise<Response>((resolve, reject) => {
        const signal = init?.signal;
        if (signal?.aborted) {
          reject(new DOMException("aborted", "AbortError"));
          return;
        }
        signal?.addEventListener("abort", () => {
          reject(new DOMException("aborted", "AbortError"));
        });
        pendingRequests.push({ signal, resolve });
      });
    });

    const queryParams = new URLSearchParams({ metric: "cpu" });
    const rpc = new PluginRpcClient({
      pluginId: "sys_monitor",
      baseUrl: "http://127.0.0.1:8895",
      fetchImpl: fetchSpy,
    });

    const ctx: PluginUiContext = {
      pluginId: "sys_monitor",
      theme: "dark",
      rpc,
      subscribeEvents: () => () => {},
      getSettings: async <T = Record<string, unknown>>() => ({ interval_s: 1 }) as T,
      saveSettings: async () => {},
      notify: () => {},
      getQueryParams: () => new URLSearchParams(queryParams),
      setQueryParam: (key, value) => {
        if (value === null) {
          queryParams.delete(key);
        } else {
          queryParams.set(key, value);
        }
      },
    };

    const container = document.createElement("div");
    document.body.appendChild(container);
    const cleanup = await plugin.pages![0]!.mount(container, ctx);

    // 1. 首轮请求失败，露出「重试」按钮
    await vi.waitFor(() => {
      expect(pendingRequests.length).toBe(1);
    });
    pendingRequests[0]!.resolve(new Response("offline", { status: 503 }));
    await vi.waitFor(() => {
      expect(container.querySelector("button.psm-retry-btn")).not.toBeNull();
    });

    // 2. 连续点两次「重试」：第 2 次请求被第 3 次请求 abort，被 abort 的旧请求 finally 绝不能提前种下定时器
    const retryBtn = container.querySelector("button.psm-retry-btn") as HTMLButtonElement;
    retryBtn.click();
    await vi.waitFor(() => {
      expect(pendingRequests.length).toBe(2);
    });
    retryBtn.click();
    await vi.waitFor(() => {
      expect(pendingRequests.length).toBe(3);
    });

    // 等待被 abort 的第 2 次请求 reject & finally 执行完毕
    await Promise.resolve();
    await Promise.resolve();

    // 推进超过 1s 轮询间隔（但小于 4s timeout），第 3 次飞行中请求不得被旧定时器提前 abort
    await vi.advanceTimersByTimeAsync(1500);
    expect(pendingRequests[2]!.signal?.aborted).toBe(false);
    expect(pendingRequests.length).toBe(3);

    // 完成第 3 次请求，页面渲染正常
    pendingRequests[2]!.resolve(
      new Response(JSON.stringify(SAMPLE_TELEMETRY), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      }),
    );
    await vi.waitFor(() => {
      expect(container.textContent).toContain("MacBook-Pro");
    });

    // 3. 触发 popstate 同步 ?metric=net&nic=en1
    queryParams.set("metric", "net");
    queryParams.set("nic", "en1");
    window.dispatchEvent(new PopStateEvent("popstate"));
    expect(container.querySelector('button[data-metric="net"]')?.getAttribute("aria-pressed")).toBe(
      "true",
    );
    expect(container.textContent).toContain("en1 10.0.0.5");

    // 4. 卸载后 popstate 不再触发更新
    (cleanup as () => void)();
    queryParams.set("metric", "mem");
    expect(() => window.dispatchEvent(new PopStateEvent("popstate"))).not.toThrow();
  });

  it("monitor 页面隐藏不适用区块（swapTotal===0、无温度与 GPU、单网卡）并支持 >2 GPU 显示更多", async () => {
    // 1. swapTotal === 0、无温度/GPU、单网卡
    const minimalSnap: TelemetrySnapshot = {
      ...SAMPLE_TELEMETRY,
      mem: {
        used: 8 * 1024 ** 3,
        total: 16 * 1024 ** 3,
        percent: 50,
        swap_used: 0,
        swap_total: 0,
        swap_percent: 0,
      },
      net: {
        primary: "en0",
        interfaces: {
          en0: { speed_rx: 1024, speed_tx: 512, ip: "192.168.1.24" },
        },
      },
      temp: { cpu: [] },
      gpu: [],
    };
    const { ctx: minCtx } = createMockContext({
      telemetry: minimalSnap,
      initialQuery: { metric: "net" },
    });
    const container1 = document.createElement("div");
    document.body.appendChild(container1);

    const cleanup1 = await plugin.pages![0]!.mount(container1, minCtx);
    await vi.waitFor(() => {
      expect(container1.textContent).toContain("MacBook-Pro");
    });

    const swapLine = container1.querySelector('[data-metric-row="mem"] .psm-sub-line') as HTMLElement | null;
    expect(swapLine?.hidden).toBe(true);
    const thermalRow = container1.querySelector('[data-section="thermal-gpu"]') as HTMLElement | null;
    expect(thermalRow?.hidden).toBe(true);
    const nicPills = container1.querySelector(".psm-nic-pills") as HTMLElement | null;
    expect(nicPills?.hidden).toBe(true);
    (cleanup1 as () => void)();

    // 2. 超过 2 块 GPU 时默认展示 2 项并可点击「显示更多」展开
    const multiGpuSnap: TelemetrySnapshot = {
      ...SAMPLE_TELEMETRY,
      gpu: [
        { name: "GPU-A", load: 20, mem_used_mb: 1024, mem_total_mb: 8192, mem_percent: 12 },
        { name: "GPU-B", load: 30, mem_used_mb: 2048, mem_total_mb: 8192, mem_percent: 25 },
        { name: "GPU-C", load: 40, mem_used_mb: 3072, mem_total_mb: 8192, mem_percent: 38 },
      ],
    };
    const { ctx: gpuCtx } = createMockContext({ telemetry: multiGpuSnap });
    const container2 = document.createElement("div");
    document.body.appendChild(container2);

    const cleanup2 = await plugin.pages![0]!.mount(container2, gpuCtx);
    await vi.waitFor(() => {
      expect(container2.textContent).toContain("GPU-A");
    });
    expect(container2.textContent).toContain("GPU-B");
    expect(container2.textContent).not.toContain("GPU-C");

    const moreBtn = container2.querySelector("button.psm-text-btn") as HTMLButtonElement | null;
    expect(moreBtn?.textContent).toContain("显示更多");
    moreBtn!.click();
    expect(container2.textContent).toContain("GPU-C");
    (cleanup2 as () => void)();
  });

  it("monitor 页面通过 ResizeObserver 维持 1:1 viewBox 并在卸载时断开观察，>32 核展示分桶聚合提示", async () => {
    let resizeCallback: ResizeObserverCallback | null = null;
    const observeSpy = vi.fn();
    const disconnectSpy = vi.fn();

    class MockResizeObserver {
      constructor(cb: ResizeObserverCallback) {
        resizeCallback = cb;
      }
      observe = observeSpy;
      unobserve = vi.fn();
      disconnect = disconnectSpy;
    }

    const originalRo = globalThis.ResizeObserver;
    vi.stubGlobal("ResizeObserver", MockResizeObserver);

    try {
      const manyCoresSnap: TelemetrySnapshot = {
        ...SAMPLE_TELEMETRY,
        cpu: {
          percent: 48,
          cores: Array.from({ length: 64 }, (_, i) => (i === 5 ? 92 : 20)),
          core_count: 64,
          load: [2.1, 1.8, 1.5],
        },
      };
      const { ctx } = createMockContext({ telemetry: manyCoresSnap });
      const container = document.createElement("div");
      document.body.appendChild(container);

      const cleanup = await plugin.pages![0]!.mount(container, ctx);
      await vi.waitFor(() => {
        expect(container.textContent).toContain("64 核心");
      });

      const coresWrap = container.querySelector(".psm-cores") as HTMLElement | null;
      expect(coresWrap?.children.length).toBe(32);
      expect(coresWrap?.title).toContain("64 核心");

      expect(observeSpy).toHaveBeenCalledTimes(1);
      expect(resizeCallback).not.toBeNull();
      resizeCallback!(
        [{ contentRect: { width: 640 } } as unknown as ResizeObserverEntry],
        {} as ResizeObserver,
      );

      const svg = container.querySelector("svg.psm-spark-svg");
      expect(svg?.getAttribute("viewBox")).toBe("0 0 640 144");

      (cleanup as () => void)();
      expect(disconnectSpy).toHaveBeenCalledTimes(1);
    } finally {
      if (originalRo === undefined) {
        vi.unstubAllGlobals();
      } else {
        vi.stubGlobal("ResizeObserver", originalRo);
      }
    }
  });

  it("monitor 页面轮询失败显示平实错误提示与重试按钮，并写入 null 空缺切断折线", async () => {
    const { ctx } = createMockContext({
      telemetrySequence: [
        SAMPLE_TELEMETRY,
        {
          ...SAMPLE_TELEMETRY,
          timestamp: (SAMPLE_TELEMETRY.timestamp ?? 0) + 1,
          cpu: { ...SAMPLE_TELEMETRY.cpu, percent: 55 },
        },
        new Error("timeout"),
        {
          ...SAMPLE_TELEMETRY,
          timestamp: (SAMPLE_TELEMETRY.timestamp ?? 0) + 3,
          cpu: { ...SAMPLE_TELEMETRY.cpu, percent: 30 },
        },
        {
          ...SAMPLE_TELEMETRY,
          timestamp: (SAMPLE_TELEMETRY.timestamp ?? 0) + 4,
          cpu: { ...SAMPLE_TELEMETRY.cpu, percent: 45 },
        },
      ],
    });
    const container = document.createElement("div");
    document.body.appendChild(container);

    const cleanup = await plugin.pages![0]!.mount(container, ctx);

    await vi.waitFor(() => {
      expect(container.textContent).toContain("42.5%");
    });
    await vi.advanceTimersByTimeAsync(1000);
    await vi.waitFor(() => {
      expect(container.textContent).toContain("55.0%");
    });
    // 第 3 次轮询失败 -> 写入 null 空缺并展示平实提示与“重试”按钮
    await vi.advanceTimersByTimeAsync(1000);
    await vi.waitFor(() => {
      expect(container.textContent).toContain("暂时无法获取系统监控数据");
      expect(container.querySelector("button.psm-retry-btn")?.textContent).toBe("重试");
    });
    // 第 4、5 次恢复 -> 两段折线分离，不跨空缺连线
    await vi.advanceTimersByTimeAsync(1000);
    await vi.advanceTimersByTimeAsync(1000);
    await vi.waitFor(() => {
      expect(container.querySelectorAll("svg.psm-spark-svg polyline").length).toBe(2);
    });

    // 在页面级主趋势图上悬停空缺槽位 2（中间位置）与最新槽位 4，验证读数与移出卸载
    const sparkHost = container.querySelector(".psm-spark-host") as HTMLElement | null;
    expect(sparkHost).not.toBeNull();
    vi.spyOn(sparkHost!, "getBoundingClientRect").mockReturnValue({
      x: 0,
      y: 0,
      left: 0,
      top: 0,
      right: 360,
      bottom: 144,
      width: 360,
      height: 144,
      toJSON: () => ({}),
    });
    sparkHost!.dispatchEvent(new MouseEvent("pointermove", { bubbles: true, clientX: 180 }));
    expect(container.querySelector('line[data-crosshair="true"]')).not.toBeNull();
    expect(container.querySelector(".psm-chart-readout")?.textContent).toContain("无数据");
    expect(container.querySelector(".psm-chart-readout")?.textContent).toContain("-2s");

    sparkHost!.dispatchEvent(new MouseEvent("pointermove", { bubbles: true, clientX: 354 }));
    expect(container.querySelector(".psm-chart-readout")?.textContent).toContain("45.0%");
    expect(container.querySelector(".psm-chart-readout")?.textContent).toContain("最新");

    sparkHost!.dispatchEvent(new MouseEvent("pointerleave", { bubbles: true }));
    expect(container.querySelector(".psm-chart-readout")).toBeNull();
    expect(container.querySelector('line[data-crosshair="true"]')).toBeNull();

    (cleanup as () => void)();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("monitor 页面同一快照时间戳不重复写入趋势点，但界面仍实时渲染最新值", async () => {
    const baseCpu = SAMPLE_TELEMETRY.cpu;
    const { ctx } = createMockContext({
      telemetrySequence: [
        { ...SAMPLE_TELEMETRY, timestamp: 1760000000.5, cpu: { ...baseCpu, percent: 42.5 } },
        { ...SAMPLE_TELEMETRY, timestamp: 1760000000.5, cpu: { ...baseCpu, percent: 55 } },
        { ...SAMPLE_TELEMETRY, timestamp: 1760000001.5, cpu: { ...baseCpu, percent: 60 } },
      ],
    });
    const container = document.createElement("div");
    document.body.appendChild(container);

    const cleanup = await plugin.pages![0]!.mount(container, ctx);

    await vi.waitFor(() => {
      expect(container.textContent).toContain("42.5%");
    });
    // 重复时间戳：界面更新为 55.0%，但趋势图不应新增第二个采样点
    await vi.advanceTimersByTimeAsync(1000);
    await vi.waitFor(() => {
      expect(container.textContent).toContain("55.0%");
    });
    // 新时间戳：趋势图追加第二个点
    await vi.advanceTimersByTimeAsync(1000);
    await vi.waitFor(() => {
      expect(container.textContent).toContain("60.0%");
    });

    const sparkHost = container.querySelector(".psm-spark-host") as HTMLElement | null;
    expect(sparkHost).not.toBeNull();
    vi.spyOn(sparkHost!, "getBoundingClientRect").mockReturnValue({
      x: 0,
      y: 0,
      left: 0,
      top: 0,
      right: 360,
      bottom: 144,
      width: 360,
      height: 144,
      toJSON: () => ({}),
    });
    sparkHost!.dispatchEvent(new MouseEvent("pointermove", { bubbles: true, clientX: 0 }));
    const readout = container.querySelector(".psm-chart-readout")?.textContent ?? "";
    expect(readout).toContain("42.5%");
    expect(readout).toContain("-1s");
    expect(container.querySelectorAll("svg.psm-spark-svg polyline").length).toBe(1);

    (cleanup as () => void)();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("createSparklineChart 支持悬停十字准星、最近邻吸附读数（含 null 空缺与双系列网络）及移出卸载", () => {
    const chart = createSparklineChart(document);
    document.body.appendChild(chart.element);

    // 默认锁定 144px 高度，零抖动
    expect(chart.element.style.height).toBe("144px");

    vi.spyOn(chart.element, "getBoundingClientRect").mockReturnValue({
      x: 0,
      y: 0,
      left: 0,
      top: 0,
      right: 360,
      bottom: 144,
      width: 360,
      height: 144,
      toJSON: () => ({}),
    });

    // 1. 单系列含 null 空缺：[20, 45, null, 80]（interval = 2s）
    chart.update(
      [
        {
          values: [20, 45, null, 80],
          strokeVar: PINEA_TOKENS.accent,
          formatValue: (v) => formatPercent(v, 1),
        },
      ],
      100,
      "处理器 60 秒趋势图",
      2,
    );

    const dispatchPointer = (type: string, clientX = 0): void => {
      const evt = new MouseEvent(type, { bubbles: true, clientX });
      chart.element.dispatchEvent(evt);
    };

    // 悬停到槽位 1（x ≈ 122）
    dispatchPointer("pointermove", 122);
    const crosshair1 = chart.element.querySelector('line[data-crosshair="true"]');
    expect(crosshair1).not.toBeNull();
    const highlights1 = chart.element.querySelectorAll('rect[data-highlight-point="true"]');
    expect(highlights1.length).toBe(1);
    expect(highlights1[0]?.getAttribute("width")).toBe("7");
    expect(highlights1[0]?.getAttribute("height")).toBe("7");
    const readout1 = chart.element.querySelector(".psm-chart-readout") as HTMLElement | null;
    expect(readout1).not.toBeNull();
    expect(readout1?.textContent).toContain("45.0%");
    expect(readout1?.textContent).toContain("-4s");
    expect(readout1?.textContent).not.toContain("·");
    expect(chart.element.style.height).toBe("144px");

    // 悬停到 null 空缺槽位 2（x ≈ 238）：仍显准星线，无高亮方点，浮标标注「无数据」
    dispatchPointer("pointermove", 238);
    expect(chart.element.querySelector('line[data-crosshair="true"]')).not.toBeNull();
    expect(chart.element.querySelectorAll('rect[data-highlight-point="true"]').length).toBe(0);
    const readoutGap = chart.element.querySelector(".psm-chart-readout") as HTMLElement | null;
    expect(readoutGap?.textContent).toContain("无数据");
    expect(readoutGap?.textContent).toContain("-2s");

    // 悬停到最右侧槽位 3（最新）：显示「最新」且 left 自动左翻不溢出
    dispatchPointer("pointermove", 354);
    const readoutLatest = chart.element.querySelector(".psm-chart-readout") as HTMLElement | null;
    expect(readoutLatest?.textContent).toContain("80.0%");
    expect(readoutLatest?.textContent).toContain("最新");
    expect(Number.parseInt(readoutLatest?.style.left ?? "999", 10)).toBeLessThan(354);

    // 移出后立即卸载准星、高亮方点与读数浮标
    dispatchPointer("pointerleave");
    expect(chart.element.querySelector('line[data-crosshair="true"]')).toBeNull();
    expect(chart.element.querySelector('rect[data-highlight-point="true"]')).toBeNull();
    expect(chart.element.querySelector(".psm-chart-readout")).toBeNull();

    // 2. 双系列网络模式：清晰展示 ↓ 与 ↑ 且无 ·
    chart.update(
      [
        {
          values: [256 * 1024, null, 512 * 1024],
          strokeVar: PINEA_TOKENS.accent,
          label: "↓",
          formatValue: formatSpeed,
        },
        {
          values: [64 * 1024, null, 128 * 1024],
          strokeVar: PINEA_TOKENS.fgMuted,
          label: "↑",
          formatValue: formatSpeed,
        },
      ],
      512 * 1024,
      "网络 60 秒吞吐趋势图",
      1,
    );

    dispatchPointer("pointermove", 6);
    expect(chart.element.querySelectorAll('rect[data-highlight-point="true"]').length).toBe(2);
    const netReadout = chart.element.querySelector(".psm-chart-readout");
    expect(netReadout?.textContent).toContain("↓ 256 KB/s");
    expect(netReadout?.textContent).toContain("↑ 64.0 KB/s");
    expect(netReadout?.textContent).toContain("-2s");
    expect(netReadout?.textContent).not.toContain("·");

    // 双系列空缺槽位 1 标注「无数据」
    dispatchPointer("pointermove", 180);
    expect(chart.element.querySelectorAll('rect[data-highlight-point="true"]').length).toBe(0);
    expect(chart.element.querySelector(".psm-chart-readout")?.textContent).toContain("无数据");

    // 卸载后彻底移除监听器，再次派发 pointermove 不再渲染读数浮标
    chart.destroy();
    dispatchPointer("pointermove", 6);
    expect(chart.element.querySelector(".psm-chart-readout")).toBeNull();
    expect(chart.element.querySelector('line[data-crosshair="true"]')).toBeNull();
  });

  it("源码严格无危险 DOM 注入、eval 或外部 CDN 引用", () => {
    const currentDir = path.dirname(fileURLToPath(import.meta.url));
    const srcDir = path.resolve(currentDir, "../src");
    const files = fs.readdirSync(srcDir).filter((name) => name.endsWith(".ts"));
    expect(files.length).toBeGreaterThan(0);

    const forbidden = [
      /\binnerHTML\b/,
      /\bouterHTML\b/,
      /\binsertAdjacentHTML\b/,
      /\bdocument\.write\b/,
      /\beval\s*\(/,
      /\bnew\s+Function\b/,
      /https?:\/\/(?!127\.0\.0\.1|localhost|www\.w3\.org\/2000\/svg)/i,
    ];

    for (const file of files) {
      const content = fs.readFileSync(path.join(srcDir, file), "utf8");
      for (const pattern of forbidden) {
        expect(content, `${file} 命中禁止模式 ${pattern}`).not.toMatch(pattern);
      }
    }
  });
});
