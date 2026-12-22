(() => {
  "use strict";

  const TELEMETRY_INTERVAL_MS = 2000;
  const BOARD_POLL_INTERVAL_MS = 10000;
  const MAX_LOG_ENTRIES = 30;
  const GROUPS = ["custom", "modelbest", "sipeed"];

  const state = {
    activeGroup: "custom",
    searchQuery: "",
    boardOnline: false,
    boardStatus: null,
    boardApps: null,
    busyAction: false,
    logs: [],
    queuedToasts: [],
    lastAnnounced: "",
    telemetryTimer: null,
    boardTimer: null,
    confirmResolver: null,
  };

  const copyTimers = new WeakMap();
  const els = {};

  function byId(id) {
    return document.getElementById(id);
  }

  function initDomRefs() {
    const ids = [
      "board-conn-badge",
      "board-conn-text",
      "board-sync-time",
      "btn-refresh",
      "btn-reboot",
      "btn-poweroff",
      "board-link-tag",
      "board-fg-app",
      "btn-stop-fg",
      "board-offline-banner",
      "board-offline-reason",
      "board-os-mem-pct",
      "board-os-mem-bar",
      "board-os-mem-detail",
      "board-os-mem-avail",
      "board-cmm-pct",
      "board-cmm-bar",
      "board-cmm-detail",
      "board-cmm-free",
      "board-temp-value",
      "board-busy-badge",
      "board-disk-pct",
      "board-disk-bar",
      "board-disk-avail",
      "board-disk-detail",
      "tele-host-tag",
      "tele-poll-badge",
      "tele-error-banner",
      "tele-error-text",
      "tele-cpu-pct",
      "tele-cpu-cores",
      "tele-cpu-count",
      "tele-cpu-load",
      "tele-mem-pct",
      "tele-mem-bar",
      "tele-mem-detail",
      "tele-swap-label",
      "tele-swap-bar",
      "tele-net-nic",
      "tele-net-tx",
      "tele-net-rx",
      "tele-net-ip",
      "tele-disk-title",
      "tele-disk-pct",
      "tele-disk-bar",
      "tele-disk-free",
      "tele-disk-total",
      "tele-battery",
      "tele-extra-row",
      "tele-extra-text",
      "endpoint-usb",
      "endpoint-lan",
      "apps-summary-chip",
      "btn-deploy-deck",
      "external-projects-bar",
      "btn-cleanup-custom",
      "app-tablist",
      "app-search-input",
      "count-custom",
      "count-modelbest",
      "count-sipeed",
      "panel-custom",
      "panel-modelbest",
      "panel-sipeed",
      "grid-custom",
      "grid-modelbest",
      "grid-sipeed",
      "log-latest-dot",
      "log-latest-text",
      "log-count",
      "btn-toggle-log",
      "btn-clear-log",
      "log-drawer",
      "toast-region",
      "sr-announcer",
      "confirm-dialog",
      "confirm-badge",
      "confirm-title",
      "confirm-message",
      "confirm-detail",
      "confirm-cancel-btn",
      "confirm-ok-btn",
    ];
    for (const id of ids) {
      els[id] = byId(id);
    }
  }

  function formatTime(date = new Date()) {
    const pad = (n) => String(n).padStart(2, "0");
    return `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
  }

  function toFiniteNumber(value) {
    if (value === null || value === undefined || value === "" || typeof value === "boolean") return null;
    const num = Number(value);
    return Number.isFinite(num) ? num : null;
  }

  function clampPercent(value) {
    const num = toFiniteNumber(value);
    if (num === null) return 0;
    return Math.max(0, Math.min(100, num));
  }

  function parsePercent(value) {
    if (typeof value === "number" && Number.isFinite(value)) {
      return clampPercent(value);
    }
    if (typeof value === "string") {
      const parsed = Number.parseFloat(value.replace("%", "").trim());
      if (Number.isFinite(parsed)) {
        return clampPercent(parsed);
      }
    }
    return null;
  }

  function formatGigabytes(bytes) {
    const num = toFiniteNumber(bytes);
    if (num === null || num < 0) return "--";
    return `${(num / (1024 ** 3)).toFixed(1)} GB`;
  }

  function formatRate(bytesPerSec) {
    const num = toFiniteNumber(bytesPerSec);
    if (num === null || num < 0) return "--";
    if (num < 1024) return `${Math.round(num)} B/s`;
    if (num < 1024 ** 2) return `${(num / 1024).toFixed(1)} KB/s`;
    if (num < 1024 ** 3) return `${(num / (1024 ** 2)).toFixed(2)} MB/s`;
    return `${(num / (1024 ** 3)).toFixed(2)} GB/s`;
  }

  function percentTone(pct) {
    if (pct >= 85) return { text: "tone-red", fill: "fill-red" };
    if (pct >= 65) return { text: "tone-amber", fill: "fill-amber" };
    return { text: "tone-green", fill: "" };
  }

  function tempTone(tempC) {
    if (!Number.isFinite(tempC)) return "tone-neutral";
    if (tempC >= 75) return "tone-red";
    if (tempC >= 60) return "tone-amber";
    return "tone-green";
  }

  function setMeter(barEl, valueEl, pct, options = {}) {
    const { cyanDefault = false } = options;
    if (pct === null || pct === undefined || !Number.isFinite(pct)) {
      barEl.style.width = "0%";
      barEl.className = cyanDefault ? "meter-fill fill-cyan" : "meter-fill";
      valueEl.textContent = "--%";
      valueEl.className = "tile-value tone-neutral";
      return;
    }
    const clamped = clampPercent(pct);
    barEl.style.width = `${clamped.toFixed(1)}%`;
    valueEl.textContent = `${Math.round(clamped)}%`;
    if (cyanDefault && clamped < 65) {
      barEl.className = "meter-fill fill-cyan";
      valueEl.className = "tile-value tone-cyan";
      return;
    }
    const tone = percentTone(clamped);
    barEl.className = tone.fill ? `meter-fill ${tone.fill}` : "meter-fill";
    valueEl.className = `tile-value ${tone.text}`;
  }

  /* 屏幕阅读器播报：优先 ariaNotify，回退到预置 aria-live 区域 */
  function announce(message) {
    let text = String(message || "").trim();
    if (!text) return;
    if (typeof document.ariaNotify === "function") {
      document.ariaNotify(text);
      return;
    }
    if (text === state.lastAnnounced) {
      text += "\u00A0";
    }
    state.lastAnnounced = text;
    if (els["sr-announcer"]) {
      els["sr-announcer"].textContent = "";
      requestAnimationFrame(() => {
        els["sr-announcer"].textContent = text;
      });
    }
  }

  /* 操作日志条（持久化每条通知，保证 Toast 消失后仍可追溯） */
  function appendLog(level, message) {
    const entry = {
      time: formatTime(),
      level,
      message: String(message || ""),
    };
    state.logs.unshift(entry);
    if (state.logs.length > MAX_LOG_ENTRIES) {
      state.logs.length = MAX_LOG_ENTRIES;
    }
    renderLogs();
  }

  function renderLogs() {
    const count = state.logs.length;
    els["log-count"].textContent = `${count} 条`;

    if (count === 0) {
      els["log-latest-dot"].className = "status-dot dot-muted";
      els["log-latest-text"].textContent = "暂无操作记录";
      els["log-drawer"].replaceChildren();
      return;
    }

    const latest = state.logs[0];
    const dotClass =
      latest.level === "ok"
        ? "dot-ok"
        : latest.level === "error"
          ? "dot-danger"
          : "dot-cyan";
    els["log-latest-dot"].className = `status-dot ${dotClass}`;
    els["log-latest-text"].textContent = `[${latest.time}] ${latest.message}`;

    const frag = document.createDocumentFragment();
    for (const item of state.logs) {
      const li = document.createElement("li");
      li.className = "log-entry";

      const timeSpan = document.createElement("span");
      timeSpan.className = "log-time";
      timeSpan.textContent = item.time;

      const lvlSpan = document.createElement("span");
      const lvlName =
        item.level === "ok" ? "成功" : item.level === "error" ? "失败" : "信息";
      lvlSpan.className = `log-level log-level-${item.level}`;
      lvlSpan.textContent = lvlName;

      const msgSpan = document.createElement("span");
      msgSpan.className = "log-msg";
      msgSpan.textContent = item.message;

      li.append(timeSpan, lvlSpan, msgSpan);
      frag.append(li);
    }
    els["log-drawer"].replaceChildren(frag);
  }

  /* Toast 通知（弹窗打开期间暂存，避免在 inert 背景下丢失） */
  function notify(level, message, options = {}) {
    const { log = true, durationMs = 4500 } = options;
    if (log) {
      appendLog(level, message);
    }
    if (els["confirm-dialog"] && els["confirm-dialog"].open) {
      state.queuedToasts.push({ level, message, durationMs });
      return;
    }
    showToast(level, message, durationMs);
  }

  function flushQueuedToasts() {
    while (state.queuedToasts.length > 0) {
      const item = state.queuedToasts.shift();
      showToast(item.level, item.message, item.durationMs);
    }
  }

  function showToast(level, message, durationMs) {
    const region = els["toast-region"];
    if (!region) return;

    const item = document.createElement("div");
    item.className = `toast-item toast-${level}`;

    const body = document.createElement("div");
    body.className = "toast-body";

    const prefix = document.createElement("span");
    prefix.className = "toast-prefix";
    prefix.textContent =
      level === "ok" ? "操作成功" : level === "error" ? "操作失败" : "系统提示";

    const text = document.createElement("span");
    text.className = "toast-text";
    text.textContent = String(message || "");

    body.append(prefix, text);

    const closeBtn = document.createElement("button");
    closeBtn.type = "button";
    closeBtn.className = "btn btn-xs btn-ghost";
    closeBtn.textContent = "关闭";
    closeBtn.setAttribute("aria-label", "关闭此通知");

    let timerId = null;
    let paused = false;

    const dismiss = () => {
      clearTimeout(timerId);
      const hadFocus = item.contains(document.activeElement);
      const nextSibling = item.nextElementSibling || item.previousElementSibling;
      item.remove();
      if (hadFocus && nextSibling) {
        const nextBtn = nextSibling.querySelector("button");
        if (nextBtn) nextBtn.focus();
      }
    };

    const scheduleDismiss = () => {
      clearTimeout(timerId);
      if (durationMs > 0 && !paused) {
        timerId = setTimeout(dismiss, durationMs);
      }
    };

    closeBtn.addEventListener("click", dismiss);
    item.addEventListener("mouseenter", () => {
      paused = true;
      clearTimeout(timerId);
    });
    item.addEventListener("mouseleave", () => {
      paused = false;
      scheduleDismiss();
    });
    item.addEventListener("focusin", () => {
      paused = true;
      clearTimeout(timerId);
    });
    item.addEventListener("focusout", () => {
      paused = false;
      scheduleDismiss();
    });

    item.append(body, closeBtn);
    region.append(item);
    announce(message);
    scheduleDismiss();
  }

  /* 原生 <dialog> 确认流 */
  function requestConfirmation({
    badge = "高风险确认",
    badgeTone = "danger",
    title,
    message,
    detail = "",
    confirmLabel = "确认执行",
    confirmTone = "danger",
  }) {
    const dialog = els["confirm-dialog"];
    if (!dialog || typeof dialog.showModal !== "function") {
      return Promise.resolve(false);
    }

    els["confirm-badge"].textContent = badge;
    els["confirm-badge"].className =
      badgeTone === "warn" ? "pill pill-sm pill-warn" : "pill pill-sm pill-danger";
    els["confirm-title"].textContent = title;
    els["confirm-message"].textContent = message;

    if (detail) {
      els["confirm-detail"].textContent = detail;
      els["confirm-detail"].hidden = false;
    } else {
      els["confirm-detail"].textContent = "";
      els["confirm-detail"].hidden = true;
    }

    els["confirm-ok-btn"].textContent = confirmLabel;
    els["confirm-ok-btn"].className =
      confirmTone === "warn" ? "btn btn-warn-outline" : "btn btn-danger";

    dialog.returnValue = "";

    return new Promise((resolve) => {
      state.confirmResolver = resolve;
      dialog.showModal();
      els["confirm-cancel-btn"].focus();
    });
  }

  function setupDialog() {
    const dialog = els["confirm-dialog"];
    if (!dialog) return;

    dialog.addEventListener("close", () => {
      const confirmed = dialog.returnValue === "confirm";
      dialog.returnValue = "";
      const resolver = state.confirmResolver;
      state.confirmResolver = null;
      if (resolver) {
        resolver(confirmed);
      }
      flushQueuedToasts();
    });
  }

  /* 统一 REST 请求封装 */
  async function apiRequest(url, options = {}) {
    const { method = "GET", body = null, timeoutMs = 25000 } = options;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);

    const fetchOptions = {
      method,
      headers: { Accept: "application/json" },
      signal: controller.signal,
    };

    if (body !== null) {
      fetchOptions.headers["Content-Type"] = "application/json";
      fetchOptions.body = JSON.stringify(body);
    }

    try {
      const response = await fetch(url, fetchOptions);
      let data = null;
      const contentType = response.headers.get("content-type") || "";
      if (contentType.includes("application/json")) {
        data = await response.json();
      } else {
        const text = await response.text();
        data = { message: text };
      }

      if (!response.ok) {
        const errMsg =
          (data && (data.message || data.detail)) ||
          `请求失败（HTTP ${response.status}）`;
        throw new Error(String(errMsg));
      }
      if (data && data.ok === false) {
        throw new Error(String(data.message || "操作未成功"));
      }
      return data;
    } catch (err) {
      if (err && err.name === "AbortError") {
        throw new Error("请求超时，请检查本机服务或板端连接");
      }
      throw err;
    } finally {
      clearTimeout(timer);
    }
  }

  /* 渲染本机遥测数据（2s 轮询） */
  function renderTelemetry(data) {
    els["tele-error-banner"].hidden = true;
    els["tele-poll-badge"].className = "pill pill-sm pill-ok";

    const hostLabel = [data.host, data.platform].filter(Boolean).join(" · ");
    els["tele-host-tag"].textContent = hostLabel || "本机";

    // CPU
    const cpu = data.cpu || {};
    const cpuPct = parsePercent(cpu.percent);
    if (cpuPct !== null) {
      const tone = percentTone(cpuPct);
      els["tele-cpu-pct"].textContent = `${Math.round(cpuPct)}%`;
      els["tele-cpu-pct"].className = `tile-value ${tone.text}`;
    } else {
      els["tele-cpu-pct"].textContent = "--%";
      els["tele-cpu-pct"].className = "tile-value tone-neutral";
    }

    const coreCount = cpu.core_count ?? (Array.isArray(cpu.cores) ? cpu.cores.length : null);
    els["tele-cpu-count"].textContent = coreCount ? `${coreCount} 核` : "-- 核";

    if (Array.isArray(cpu.load) && cpu.load.length > 0) {
      const loads = cpu.load.slice(0, 3).map((v) => {
        const n = Number(v);
        return Number.isFinite(n) ? n.toFixed(2) : "--";
      });
      els["tele-cpu-load"].textContent = `Load ${loads.join(" / ")}`;
    } else {
      els["tele-cpu-load"].textContent = "Load --";
    }

    renderCpuCoreBars(Array.isArray(cpu.cores) ? cpu.cores : []);

    // Memory & Swap
    const mem = data.mem || {};
    const memPct = parsePercent(mem.percent);
    setMeter(els["tele-mem-bar"], els["tele-mem-pct"], memPct);
    els["tele-mem-detail"].textContent = `${formatGigabytes(mem.used)} / ${formatGigabytes(mem.total)}`;

    const swapTotal = Number(mem.swap_total || 0);
    const swapUsed = Number(mem.swap_used || 0);
    const swapPct = parsePercent(mem.swap_percent) ?? 0;
    if (swapTotal > 0) {
      els["tele-swap-label"].textContent = `Swap ${formatGigabytes(swapUsed)} / ${formatGigabytes(swapTotal)} (${Math.round(swapPct)}%)`;
      els["tele-swap-bar"].style.width = `${clampPercent(swapPct).toFixed(1)}%`;
    } else {
      els["tele-swap-label"].textContent = "Swap 未启用";
      els["tele-swap-bar"].style.width = "0%";
    }

    // Network
    const net = data.net || {};
    const interfaces = net.interfaces || {};
    const primaryName = net.primary || Object.keys(interfaces)[0] || "";
    const nicInfo = primaryName ? interfaces[primaryName] : null;
    els["tele-net-nic"].textContent = primaryName || "无活跃网卡";
    if (nicInfo) {
      els["tele-net-tx"].textContent = formatRate(nicInfo.speed_tx);
      els["tele-net-rx"].textContent = formatRate(nicInfo.speed_rx);
      els["tele-net-ip"].textContent = nicInfo.ip ? `IP ${nicInfo.ip}` : "IP 未分配";
    } else {
      els["tele-net-tx"].textContent = "0 B/s";
      els["tele-net-rx"].textContent = "0 B/s";
      els["tele-net-ip"].textContent = "IP --";
    }

    // Disk & Battery
    const disk = data.disk || {};
    const diskPct = parsePercent(disk.percent);
    els["tele-disk-title"].textContent = disk.mount ? `磁盘 (${disk.mount}) & 电池` : "磁盘 & 电池";
    setMeter(els["tele-disk-bar"], els["tele-disk-pct"], diskPct);
    els["tele-disk-free"].textContent = `剩余 ${formatGigabytes(disk.free)}`;
    els["tele-disk-total"].textContent = `共 ${formatGigabytes(disk.total)}`;

    const battery = data.battery || {};
    if (battery.present) {
      const pctText =
        battery.percent !== null && battery.percent !== undefined
          ? `${Math.round(Number(battery.percent))}%`
          : "--%";
      const chargeText = battery.plugged === true ? "充电中" : battery.plugged === false ? "电池供电" : "";
      els["tele-battery"].textContent = chargeText ? `${pctText} · ${chargeText}` : pctText;
    } else {
      els["tele-battery"].textContent = "外接电源";
    }

    // 可选温度与 GPU 摘要（Linux / 带独显主机自动展示）
    const extraParts = [];
    const temps = data.temp && Array.isArray(data.temp.cpu) ? data.temp.cpu : [];
    const firstTemp = temps.length > 0 ? toFiniteNumber(temps[0]) : null;
    if (firstTemp !== null) {
      extraParts.push(`CPU ${firstTemp.toFixed(1)}°C`);
    }
    if (Array.isArray(data.gpu) && data.gpu.length > 0) {
      const firstGpu = data.gpu[0];
      if (firstGpu && typeof firstGpu === "object") {
        const gpuUtil = toFiniteNumber(
          firstGpu.util_percent ?? firstGpu.percent ?? firstGpu.utilization ?? firstGpu.load,
        );
        const gpuTemp = toFiniteNumber(firstGpu.temp_c ?? firstGpu.temp ?? firstGpu.temperature);
        const memUsed = toFiniteNumber(firstGpu.mem_used_mb ?? firstGpu.mem_used ?? firstGpu.memory_used);
        const memTotal = toFiniteNumber(firstGpu.mem_total_mb ?? firstGpu.mem_total ?? firstGpu.memory_total);
        const gpuName = String(firstGpu.name || "GPU");
        const gpuMetrics = [];
        if (gpuUtil !== null) {
          gpuMetrics.push(`${Math.round(gpuUtil)}%`);
        }
        if (memUsed !== null && memTotal !== null && memTotal > 0) {
          const divisor = memTotal >= 10_000_000 ? 1024 ** 3 : 1024;
          gpuMetrics.push(`${(memUsed / divisor).toFixed(1)}/${(memTotal / divisor).toFixed(1)} GB`);
        }
        if (gpuTemp !== null) {
          gpuMetrics.push(`${Math.round(gpuTemp)}°C`);
        }
        extraParts.push(gpuMetrics.length > 0 ? `${gpuName} ${gpuMetrics.join(" ")}` : gpuName);
      }
    }
    if (extraParts.length > 0) {
      els["tele-extra-text"].textContent = extraParts.join(" · ");
      els["tele-extra-row"].hidden = false;
    } else {
      els["tele-extra-text"].textContent = "";
      els["tele-extra-row"].hidden = true;
    }
  }

  function renderCpuCoreBars(cores) {
    const container = els["tele-cpu-cores"];
    if (!container) return;

    if (!cores || cores.length === 0) {
      container.replaceChildren();
      return;
    }

    // 尽量复用现有柱子节点，避免每 2 秒重建 DOM 造成抖动
    if (container.childElementCount !== cores.length) {
      const frag = document.createDocumentFragment();
      for (let i = 0; i < cores.length; i += 1) {
        const col = document.createElement("div");
        col.className = "core-col";
        const fill = document.createElement("div");
        fill.className = "core-col-fill";
        col.append(fill);
        frag.append(col);
      }
      container.replaceChildren(frag);
    }

    const cols = container.children;
    for (let i = 0; i < cores.length; i += 1) {
      const pct = clampPercent(cores[i]);
      const col = cols[i];
      const fill = col.firstElementChild;
      col.title = `核心 ${i}: ${Math.round(pct)}%`;
      fill.style.height = `${Math.max(4, pct).toFixed(0)}%`;
      const tone = percentTone(pct);
      fill.className = tone.fill ? `core-col-fill ${tone.fill}` : "core-col-fill";
    }
  }

  function renderTelemetryError(err) {
    els["tele-poll-badge"].className = "pill pill-sm pill-warn";
    els["tele-error-banner"].hidden = false;
    els["tele-error-text"].textContent = err ? err.message : "遥测接口暂时不可用";
  }

  /* 渲染松果 CAM 状态与采集地址 */
  function renderBoardStatus(data) {
    state.boardStatus = data;
    state.boardOnline = Boolean(data && data.online);
    els["board-sync-time"].textContent = formatTime();

    const linkType = (data && data.link_type) || (state.boardOnline ? "usb" : "offline");
    const activeHost = (data && data.active_host) || "";

    if (state.boardOnline) {
      if (linkType === "usb") {
        els["board-conn-badge"].className = "pill pill-ok";
        els["board-conn-text"].textContent = activeHost ? `USB 直连 · ${activeHost}` : "USB 直连";
        els["board-link-tag"].textContent = activeHost ? `USB · ${activeHost}` : "USB 直连";
      } else {
        els["board-conn-badge"].className = "pill pill-cyan";
        els["board-conn-text"].textContent = activeHost ? `Wi-Fi · ${activeHost}` : "Wi-Fi 已连接";
        els["board-link-tag"].textContent = activeHost ? `Wi-Fi · ${activeHost}` : "Wi-Fi";
      }
      els["board-offline-banner"].hidden = true;
    } else {
      els["board-conn-badge"].className = "pill pill-danger";
      els["board-conn-text"].textContent = activeHost ? `离线 · ${activeHost}` : "板端离线";
      els["board-link-tag"].textContent = "离线";
      els["board-offline-banner"].hidden = false;
      els["board-offline-reason"].textContent =
        (data && data.error) || "未检测到在线松果 CAM，请确认 USB 数据线或 Wi-Fi 链路可用。";
    }

    // 采集地址（即使板子暂时离线，本机地址也可供扫码/配置使用）
    const endpoints = (data && data.server_endpoints) || {};
    els["endpoint-usb"].textContent = endpoints.usb || "未检测到 USB 网卡地址";
    els["endpoint-lan"].textContent = endpoints.lan || "未检测到局域网地址";

    const health = (data && data.health) || null;
    if (!state.boardOnline || !health) {
      els["board-fg-app"].textContent = "--";
      setMeter(els["board-os-mem-bar"], els["board-os-mem-pct"], null);
      els["board-os-mem-detail"].textContent = "-- / -- MB";
      els["board-os-mem-avail"].textContent = "可用 -- MB";

      setMeter(els["board-cmm-bar"], els["board-cmm-pct"], null, { cyanDefault: true });
      els["board-cmm-detail"].textContent = "-- / -- MB";
      els["board-cmm-free"].textContent = "空闲 -- MB";

      els["board-temp-value"].textContent = "-- °C";
      els["board-temp-value"].className = "tile-value tone-neutral";
      els["board-busy-badge"].textContent = "未知";
      els["board-busy-badge"].className = "pill pill-sm pill-muted";

      setMeter(els["board-disk-bar"], els["board-disk-pct"], null);
      els["board-disk-avail"].textContent = "剩余 --";
      els["board-disk-detail"].textContent = "-- / --";
      updateActionAvailability();
      return;
    }

    // 前台应用
    const fgApp = health.foreground_app || "launcher";
    els["board-fg-app"].textContent = fgApp;

    // OS 内存
    const osUsed = toFiniteNumber(health.os_mem_used_mb);
    const osTotal = toFiniteNumber(health.os_mem_total_mb);
    const osAvail = toFiniteNumber(health.os_mem_avail_mb);
    const osPct = osTotal !== null && osTotal > 0 && osUsed !== null ? (osUsed / osTotal) * 100 : null;
    setMeter(els["board-os-mem-bar"], els["board-os-mem-pct"], osPct);
    els["board-os-mem-detail"].textContent =
      osUsed !== null && osTotal !== null && osTotal > 0
        ? `${Math.round(osUsed)} / ${Math.round(osTotal)} MB`
        : "-- / -- MB";
    els["board-os-mem-avail"].textContent =
      osAvail !== null && osTotal !== null && osTotal > 0
        ? `可用 ${Math.round(osAvail)} MB`
        : "可用 -- MB";

    // CMM 池
    const cmmUsed = toFiniteNumber(health.cmm_used_mb);
    const cmmTotal = toFiniteNumber(health.cmm_total_mb);
    const cmmFree = toFiniteNumber(health.cmm_free_mb);
    const cmmPct = cmmTotal !== null && cmmTotal > 0 && cmmUsed !== null ? (cmmUsed / cmmTotal) * 100 : null;
    setMeter(els["board-cmm-bar"], els["board-cmm-pct"], cmmPct, { cyanDefault: true });
    els["board-cmm-detail"].textContent =
      cmmUsed !== null && cmmTotal !== null && cmmTotal > 0
        ? `${Math.round(cmmUsed)} / ${Math.round(cmmTotal)} MB`
        : "-- / -- MB";
    els["board-cmm-free"].textContent =
      cmmFree !== null && cmmTotal !== null && cmmTotal > 0
        ? `空闲 ${Math.round(cmmFree)} MB`
        : "空闲 -- MB";

    // 芯片温度与忙锁
    const tempVal = toFiniteNumber(health.cpu_temp_c);
    if (tempVal !== null) {
      els["board-temp-value"].textContent = `${tempVal.toFixed(1)} °C`;
      els["board-temp-value"].className = `tile-value ${tempTone(tempVal)}`;
    } else {
      els["board-temp-value"].textContent = "-- °C";
      els["board-temp-value"].className = "tile-value tone-neutral";
    }

    const busyLock = health.busy_lock || {};
    if (busyLock.exists && busyLock.alive) {
      els["board-busy-badge"].textContent = busyLock.pid ? `占用中 · PID ${busyLock.pid}` : "占用中";
      els["board-busy-badge"].className = "pill pill-sm pill-warn";
    } else if (busyLock.exists && !busyLock.alive) {
      els["board-busy-badge"].textContent = busyLock.pid ? `残留锁 · PID ${busyLock.pid}` : "残留锁";
      els["board-busy-badge"].className = "pill pill-sm pill-danger";
    } else {
      els["board-busy-badge"].textContent = "空闲无锁";
      els["board-busy-badge"].className = "pill pill-sm pill-ok";
    }

    // 板载存储
    const diskPct = parsePercent(health.disk_percent);
    setMeter(els["board-disk-bar"], els["board-disk-pct"], diskPct);
    els["board-disk-avail"].textContent = health.disk_avail ? `剩余 ${health.disk_avail}` : "剩余 --";
    els["board-disk-detail"].textContent =
      health.disk_used && health.disk_total ? `${health.disk_used} / ${health.disk_total}` : "-- / --";

    updateActionAvailability();
  }

  /* 渲染板端应用管理台 */
  function renderBoardApps(data) {
    state.boardApps = data;
    const groups = (data && data.groups) || {};
    const customList = Array.isArray(groups.custom) ? groups.custom : [];
    const modelbestList = Array.isArray(groups.modelbest) ? groups.modelbest : [];
    const sipeedList = Array.isArray(groups.sipeed) ? groups.sipeed : [];

    els["count-custom"].textContent = String(customList.length);
    els["count-modelbest"].textContent = String(modelbestList.length);
    els["count-sipeed"].textContent = String(sipeedList.length);

    const totalApps = customList.length + modelbestList.length + sipeedList.length;
    if (data && data.online) {
      els["apps-summary-chip"].textContent = `共 ${totalApps} 个应用 · 自建 ${customList.length} 个`;
    } else {
      els["apps-summary-chip"].textContent = "板端离线，无法读取应用列表";
    }

    renderExternalProjects(Array.isArray(data && data.external_projects) ? data.external_projects : []);

    renderAppGroup("custom", customList, data);
    renderAppGroup("modelbest", modelbestList, data);
    renderAppGroup("sipeed", sipeedList, data);

    updateActionAvailability();
  }

  function renderExternalProjects(projects) {
    const bar = els["external-projects-bar"];
    if (!bar) return;

    if (!projects || projects.length === 0) {
      bar.replaceChildren();
      bar.hidden = true;
      return;
    }

    const frag = document.createDocumentFragment();
    for (const proj of projects) {
      if (!proj || !proj.id) continue;
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "btn btn-external";
      btn.dataset.externalId = String(proj.id);
      btn.dataset.available = proj.available === false ? "false" : "true";
      btn.textContent = `部署 ${proj.name || proj.id}`;
      if (proj.description) {
        btn.title = String(proj.description);
      }
      if (proj.available === false || state.busyAction) {
        btn.disabled = true;
      }
      btn.addEventListener("click", () => handleDeployExternal(proj));
      frag.append(btn);
    }

    bar.replaceChildren(frag);
    bar.hidden = bar.childElementCount === 0;
  }

  function matchesSearch(app, query) {
    if (!query) return true;
    const needle = query.toLowerCase();
    const fields = [app.name_zh, app.name, app.id, app.author, app.desc, app.version];
    return fields.some((f) => f && String(f).toLowerCase().includes(needle));
  }

  function renderAppGroup(groupKey, apps, payload) {
    const grid = els[`grid-${groupKey}`];
    if (!grid) return;

    if (!payload || !payload.online) {
      const empty = document.createElement("div");
      empty.className = "empty-state";
      empty.textContent = "板端当前离线，待恢复连接后点击「刷新状态」即可加载应用列表。";
      grid.replaceChildren(empty);
      return;
    }

    const filtered = apps.filter((app) => matchesSearch(app, state.searchQuery));
    if (filtered.length === 0) {
      const empty = document.createElement("div");
      empty.className = "empty-state";
      if (state.searchQuery) {
        empty.textContent = `当前分组中没有匹配「${state.searchQuery}」的应用。`;
      } else if (groupKey === "custom") {
        empty.textContent = "当前没有自建应用。可点击上方「一键部署并启动 Pinea Deck 副屏」直接安装。";
      } else {
        empty.textContent = "该分组下暂无应用。";
      }
      grid.replaceChildren(empty);
      return;
    }

    const fgId = payload.foreground_app || "";
    const frag = document.createDocumentFragment();

    for (const app of filtered) {
      const isRunning = Boolean(app.running) || (fgId && app.id === fgId);
      const isRemovable = app.removable === true && app.group === "custom";

      const card = document.createElement("article");
      card.className = isRunning ? "app-card is-running" : "app-card";

      const head = document.createElement("div");
      head.className = "app-card-head";

      const nameBlock = document.createElement("div");
      nameBlock.className = "app-name-block";

      const titleEl = document.createElement("h3");
      titleEl.className = "app-title";
      const displayName = app.name_zh || app.name || app.id;
      titleEl.textContent = displayName;
      titleEl.title = displayName;
      nameBlock.append(titleEl);

      if (app.name && app.name_zh && app.name !== app.name_zh) {
        const subEl = document.createElement("span");
        subEl.className = "app-subname";
        subEl.textContent = app.name;
        nameBlock.append(subEl);
      }

      const statusBadge = document.createElement("span");
      statusBadge.className = isRunning ? "pill pill-sm pill-ok" : "pill pill-sm pill-muted";
      if (isRunning) {
        const dot = document.createElement("span");
        dot.className = "status-dot";
        dot.setAttribute("aria-hidden", "true");
        const label = document.createElement("span");
        label.textContent = "运行中";
        statusBadge.append(dot, label);
      } else {
        statusBadge.textContent = "已安装";
      }

      head.append(nameBlock, statusBadge);

      const metaRow = document.createElement("div");
      metaRow.className = "app-meta-row";

      const idCode = document.createElement("code");
      idCode.className = "app-id-code";
      idCode.textContent = String(app.id || "");
      metaRow.append(idCode);

      if (app.version) {
        const ver = document.createElement("span");
        ver.textContent = `v${app.version}`;
        metaRow.append(ver);
      }

      if (app.author) {
        const author = document.createElement("span");
        author.textContent = `· ${app.author}`;
        metaRow.append(author);
      }

      const desc = document.createElement("p");
      desc.className = "app-desc";
      const descText = app.desc || "暂无应用说明";
      desc.textContent = descText;
      desc.title = descText;

      const actions = document.createElement("div");
      actions.className = "app-card-actions";

      const launchBtn = document.createElement("button");
      launchBtn.type = "button";
      launchBtn.className = isRunning ? "btn btn-sm btn-secondary" : "btn btn-sm btn-primary";
      launchBtn.textContent = isRunning ? "重新拉起" : "一键启动";
      launchBtn.disabled = state.busyAction || !state.boardOnline;
      launchBtn.dataset.action = "launch";
      launchBtn.addEventListener("click", () => handleLaunchApp(app));
      actions.append(launchBtn);

      if (isRemovable) {
        const removeBtn = document.createElement("button");
        removeBtn.type = "button";
        removeBtn.className = "btn btn-sm btn-danger-outline";
        removeBtn.textContent = "卸载";
        removeBtn.disabled = state.busyAction || !state.boardOnline;
        removeBtn.dataset.action = "remove";
        removeBtn.addEventListener("click", () => handleUninstallApp(app));
        actions.append(removeBtn);
      } else {
        const roBadge = document.createElement("span");
        roBadge.className = "readonly-badge";
        roBadge.textContent = "只读保护";
        actions.append(roBadge);
      }

      card.append(head, metaRow, desc, actions);
      frag.append(card);
    }

    grid.replaceChildren(frag);
  }

  function updateActionAvailability() {
    const online = state.boardOnline;
    const busy = state.busyAction;

    els["btn-refresh"].disabled = busy;
    els["btn-reboot"].disabled = busy || !online;
    els["btn-poweroff"].disabled = busy || !online;
    els["btn-deploy-deck"].disabled = busy || !online;

    const fgApp =
      (state.boardStatus && state.boardStatus.health && state.boardStatus.health.foreground_app) ||
      "";
    const onLauncher = !fgApp || fgApp === "launcher";
    els["btn-stop-fg"].disabled = busy || !online || onLauncher;

    const customApps =
      (state.boardApps && state.boardApps.groups && state.boardApps.groups.custom) || [];
    els["btn-cleanup-custom"].disabled = busy || !online || customApps.length === 0;

    for (const btn of els["external-projects-bar"].querySelectorAll("button")) {
      const avail = btn.dataset.available !== "false";
      btn.disabled = busy || !avail;
    }

    for (const btn of document.querySelectorAll(".app-card button[data-action]")) {
      btn.disabled = busy || !online;
    }
  }

  async function withBoardAction(label, fn) {
    if (state.busyAction) return;
    state.busyAction = true;
    updateActionAvailability();
    appendLog("info", `开始执行：${label}`);
    try {
      await fn();
    } catch (err) {
      notify("error", `${label}失败：${err.message || err}`);
    } finally {
      state.busyAction = false;
      updateActionAvailability();
    }
  }

  /* 动作处理器 */
  async function handleLaunchApp(app) {
    const displayName = app.name_zh || app.name || app.id;
    await withBoardAction(`启动应用 ${displayName}`, async () => {
      const res = await apiRequest(`/api/board/apps/${encodeURIComponent(app.id)}/launch`, {
        method: "POST",
      });
      notify("ok", res.message || `已启动 ${displayName}`);
      await refreshBoardAll();
    });
  }

  async function handleStopForeground() {
    await withBoardAction("停止前台应用并回到桌面", async () => {
      const res = await apiRequest("/api/board/apps/stop", { method: "POST" });
      notify("ok", res.message || "已返回开发板桌面");
      await refreshBoardAll();
    });
  }

  async function handleDeployPineaDeck() {
    await withBoardAction("部署并启动 Pinea Deck 副屏", async () => {
      const res = await apiRequest("/api/board/deploy/pinea_deck", {
        method: "POST",
        body: { launch: true },
        timeoutMs: 60000,
      });
      const detail = res.telemetry_url ? `（采集地址：${res.telemetry_url}）` : "";
      notify("ok", (res.message || "Pinea Deck 副屏部署并启动完成") + detail);
      await refreshBoardAll();
    });
  }

  async function handleDeployExternal(project) {
    const label = project.name || project.id;
    await withBoardAction(`部署外部项目 ${label}`, async () => {
      const res = await apiRequest(`/api/board/deploy/external/${encodeURIComponent(project.id)}`, {
        method: "POST",
        timeoutMs: 120000,
      });
      notify("ok", res.message || `外部项目 ${label} 部署完成`);
      await refreshBoardAll();
    });
  }

  async function handleUninstallApp(app) {
    const displayName = app.name_zh || app.name || app.id;
    const confirmed = await requestConfirmation({
      badge: "卸载确认",
      badgeTone: "danger",
      title: `卸载自建应用「${displayName}」？`,
      message: "卸载后将删除该应用在开发板上的安装目录并刷新应用索引，此操作不可撤销。",
      detail: `目标应用 ID：${app.id}（仅自建应用可卸载，面壁套件与 Sipeed 预装应用受只读保护）`,
      confirmLabel: "确认卸载",
      confirmTone: "danger",
    });
    if (!confirmed) return;

    await withBoardAction(`卸载应用 ${displayName}`, async () => {
      const res = await apiRequest(`/api/board/apps/${encodeURIComponent(app.id)}`, {
        method: "DELETE",
      });
      notify("ok", res.message || `已卸载 ${displayName}`);
      await refreshBoardAll();
    });
  }

  async function handleCleanupCustom() {
    const customApps =
      (state.boardApps && state.boardApps.groups && state.boardApps.groups.custom) || [];
    const names = customApps.map((a) => a.name_zh || a.name || a.id).join("、");
    const confirmed = await requestConfirmation({
      badge: "归还前清理",
      badgeTone: "danger",
      title: `一键清理全部 ${customApps.length} 个自建应用？`,
      message: "将移除开发板中全部自建应用并自动刷新桌面索引；面壁套件与 Sipeed 预装应用保持只读不受影响。",
      detail: names ? `待清理清单：${names}` : "将清理所有标记为 custom 的自建应用。",
      confirmLabel: "确认全部清理",
      confirmTone: "danger",
    });
    if (!confirmed) return;

    await withBoardAction("归还前一键清理自建应用", async () => {
      const res = await apiRequest("/api/board/cleanup", { method: "POST" });
      const removed = Array.isArray(res.removed) ? res.removed.length : 0;
      notify("ok", res.message || `已清理 ${removed} 个自建应用`);
      await refreshBoardAll();
    });
  }

  async function handlePowerAction(action) {
    const isReboot = action === "reboot";
    const confirmed = await requestConfirmation({
      badge: isReboot ? "安全重启确认" : "软关机确认",
      badgeTone: isReboot ? "warn" : "danger",
      title: isReboot ? "安全重启松果 CAM？" : "安全软关机松果 CAM？",
      message: isReboot
        ? "系统将先执行磁盘同步（sync）再重启开发板，避免直接拔电造成文件系统损坏。"
        : "系统将先执行磁盘同步（sync）再软关机。请等待屏幕熄灭且状态灯完全停止后再拔除电源，防止硬断电伤盘。",
      detail: isReboot
        ? "重启期间 SSH 与副屏连接会短暂断开，通常约 20–30 秒后自动恢复。"
        : "软关机后开发板将断开 SSH 连接，需重新上电或按电源键唤醒。",
      confirmLabel: isReboot ? "确认安全重启" : "确认软关机",
      confirmTone: isReboot ? "warn" : "danger",
    });
    if (!confirmed) return;

    const label = isReboot ? "安全重启开发板" : "软关机开发板";
    await withBoardAction(label, async () => {
      const res = await apiRequest(`/api/board/power/${encodeURIComponent(action)}`, {
        method: "POST",
      });
      notify("ok", res.message || (isReboot ? "已发送安全重启指令" : "已发送软关机指令，请勿立即硬断电"));
      setTimeout(() => {
        refreshBoardStatus({ syncAppsOnChange: true });
      }, 2500);
    });
  }

  /* 轮询与数据同步 */
  async function fetchTelemetryOnce() {
    try {
      const data = await apiRequest("/api/telemetry", { timeoutMs: 4000 });
      renderTelemetry(data);
    } catch (err) {
      renderTelemetryError(err);
    }
  }

  function scheduleTelemetryLoop() {
    clearTimeout(state.telemetryTimer);
    state.telemetryTimer = setTimeout(async () => {
      await fetchTelemetryOnce();
      scheduleTelemetryLoop();
    }, TELEMETRY_INTERVAL_MS);
  }

  async function refreshBoardStatus(options = {}) {
    const { syncAppsOnChange = false } = options;
    const prevOnline = state.boardOnline;
    const prevFgApp =
      (state.boardStatus && state.boardStatus.health && state.boardStatus.health.foreground_app) ||
      "";
    try {
      const data = await apiRequest("/api/board/status", { timeoutMs: 12000 });
      renderBoardStatus(data);
      const nextOnline = Boolean(data && data.online);
      const nextFgApp = (data && data.health && data.health.foreground_app) || "";
      const appsStaleOffline = !(state.boardApps && state.boardApps.online);
      if (
        syncAppsOnChange
        && !state.busyAction
        && nextOnline
        && (!prevOnline || nextFgApp !== prevFgApp || appsStaleOffline)
      ) {
        await refreshBoardApps();
      }
    } catch (err) {
      renderBoardStatus({
        online: false,
        link_type: "offline",
        error: err.message || "无法获取板端状态",
        server_endpoints: (state.boardStatus && state.boardStatus.server_endpoints) || {},
      });
    }
  }

  async function refreshBoardApps() {
    try {
      const data = await apiRequest("/api/board/apps", { timeoutMs: 12000 });
      renderBoardApps(data);
    } catch (err) {
      renderBoardApps({
        online: false,
        groups: { custom: [], modelbest: [], sipeed: [] },
        external_projects: [],
      });
      appendLog("error", `读取应用列表失败：${err.message || err}`);
    }
  }

  async function refreshBoardAll() {
    await Promise.all([refreshBoardStatus(), refreshBoardApps()]);
  }

  function scheduleBoardLoop() {
    clearTimeout(state.boardTimer);
    state.boardTimer = setTimeout(async () => {
      if (!state.busyAction) {
        await refreshBoardStatus({ syncAppsOnChange: true });
      }
      scheduleBoardLoop();
    }, BOARD_POLL_INTERVAL_MS);
  }

  /* 分组标签页（支持键盘方向键与 Home/End，选中即切换） */
  function selectGroup(groupKey, options = {}) {
    const { focusTab = false } = options;
    if (!GROUPS.includes(groupKey)) return;
    state.activeGroup = groupKey;

    const tabButtons = els["app-tablist"].querySelectorAll('[role="tab"]');
    for (const btn of tabButtons) {
      const selected = btn.dataset.group === groupKey;
      btn.setAttribute("aria-selected", selected ? "true" : "false");
      btn.tabIndex = selected ? 0 : -1;
      if (selected && focusTab) {
        btn.focus();
        if (typeof btn.scrollIntoView === "function") {
          btn.scrollIntoView({ block: "nearest", inline: "nearest" });
        }
      }
    }

    for (const key of GROUPS) {
      const panel = els[`panel-${key}`];
      if (panel) {
        panel.hidden = key !== groupKey;
      }
    }
  }

  function setupTabs() {
    const tablist = els["app-tablist"];
    if (!tablist) return;
    const tabs = Array.from(tablist.querySelectorAll('[role="tab"]'));

    for (const tab of tabs) {
      tab.addEventListener("click", () => {
        selectGroup(tab.dataset.group);
      });
    }

    tablist.addEventListener("keydown", (event) => {
      const idx = tabs.indexOf(document.activeElement);
      if (idx === -1) return;

      let nextIdx = idx;
      if (event.key === "ArrowRight") {
        nextIdx = (idx + 1) % tabs.length;
      } else if (event.key === "ArrowLeft") {
        nextIdx = (idx - 1 + tabs.length) % tabs.length;
      } else if (event.key === "Home") {
        nextIdx = 0;
      } else if (event.key === "End") {
        nextIdx = tabs.length - 1;
      } else {
        return;
      }
      event.preventDefault();
      selectGroup(tabs[nextIdx].dataset.group, { focusTab: true });
    });
  }

  /* 一键复制采集地址（Async Clipboard + 安全回退 + live status 气泡） */
  function legacyCopy(text) {
    const previousFocus = document.activeElement;
    const field = document.createElement("textarea");
    field.value = text;
    field.setAttribute("readonly", "");
    field.style.position = "fixed";
    field.style.insetBlockStart = "0";
    field.style.opacity = "0";
    document.body.append(field);
    field.select();
    try {
      return document.execCommand("copy");
    } finally {
      field.remove();
      if (previousFocus && typeof previousFocus.focus === "function") {
        previousFocus.focus({ preventScroll: true });
      }
    }
  }

  function reportCopy(button, ok, customMsg = "") {
    const tip = button.nextElementSibling;
    clearTimeout(copyTimers.get(button));
    button.removeAttribute("data-copied");
    button.removeAttribute("data-failed");

    let msg = customMsg || (ok ? "已复制" : "复制失败");
    if (tip) {
      if (msg === state.lastAnnounced) {
        msg += "\u00A0";
      }
      state.lastAnnounced = msg;
      tip.textContent = "";
      void button.offsetWidth;
      button.setAttribute(ok ? "data-copied" : "data-failed", "");
      requestAnimationFrame(() => {
        tip.textContent = msg;
      });
    }

    copyTimers.set(
      button,
      setTimeout(() => {
        button.removeAttribute("data-copied");
        button.removeAttribute("data-failed");
        if (tip) tip.textContent = "";
      }, 2000),
    );
  }

  async function handleCopyButton(button) {
    const targetId = button.dataset.copyTarget;
    const target = targetId ? byId(targetId) : null;
    const text = target ? target.textContent.trim() : "";
    if (!text || !text.startsWith("http")) {
      reportCopy(button, false, "地址不可用");
      return;
    }

    try {
      if (navigator.clipboard && typeof navigator.clipboard.writeText === "function") {
        await navigator.clipboard.writeText(text);
      } else if (!legacyCopy(text)) {
        throw new Error("clipboard unavailable");
      }
      reportCopy(button, true, "已复制");
      appendLog("info", `已复制采集地址：${text}`);
    } catch {
      if (legacyCopy(text)) {
        reportCopy(button, true, "已复制");
        appendLog("info", `已复制采集地址：${text}`);
      } else {
        reportCopy(button, false, "复制失败");
      }
    }
  }

  function bindEvents() {
    els["btn-refresh"].addEventListener("click", async () => {
      await withBoardAction("刷新板端状态与应用列表", async () => {
        await Promise.all([fetchTelemetryOnce(), refreshBoardAll()]);
        notify("info", "状态与板端应用列表已刷新");
      });
    });

    els["btn-reboot"].addEventListener("click", () => handlePowerAction("reboot"));
    els["btn-poweroff"].addEventListener("click", () => handlePowerAction("poweroff"));
    els["btn-stop-fg"].addEventListener("click", handleStopForeground);
    els["btn-deploy-deck"].addEventListener("click", handleDeployPineaDeck);
    els["btn-cleanup-custom"].addEventListener("click", handleCleanupCustom);

    els["app-search-input"].addEventListener("input", (event) => {
      state.searchQuery = event.target.value.trim();
      if (state.boardApps) {
        renderBoardApps(state.boardApps);
      }
    });

    els["btn-toggle-log"].addEventListener("click", () => {
      const isHidden = els["log-drawer"].hidden;
      els["log-drawer"].hidden = !isHidden;
      els["btn-toggle-log"].setAttribute("aria-expanded", isHidden ? "true" : "false");
      els["btn-toggle-log"].textContent = isHidden ? "收起日志" : "展开日志";
    });

    els["btn-clear-log"].addEventListener("click", () => {
      state.logs = [];
      renderLogs();
    });

    for (const btn of document.querySelectorAll(".copy-btn")) {
      btn.addEventListener("click", () => handleCopyButton(btn));
    }
  }

  async function bootstrap() {
    initDomRefs();
    setupDialog();
    setupTabs();
    bindEvents();

    appendLog("info", "Pinea Deck 管控工作台初始化中…");
    await Promise.all([fetchTelemetryOnce(), refreshBoardAll()]);
    scheduleTelemetryLoop();
    scheduleBoardLoop();
  }

  document.addEventListener("DOMContentLoaded", bootstrap);
})();
