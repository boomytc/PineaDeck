(() => {
  "use strict";

  const TELEMETRY_INTERVAL_MS = 2000;
  const BOARD_POLL_INTERVAL_MS = 10000;
  const MIRROR_MOVE_THROTTLE_MS = 33;
  const MIRROR_HIDDEN_SLEEP_MS = 5000;
  const MIRROR_RECONNECT_DELAYS_MS = [1000, 2000, 4000, 8000, 8000];
  const CONVERGENCE_DELAYS_MS = [800, 1800, 3200, 5000];
  const FUNC_ARM_TIMEOUT_MS = 3500;
  const FUNC_HOLD_DURATION_MS = 2100;
  const FX_MAX_TRAIL_POINTS = 18;
  const FX_LONG_PRESS_MS = 350;
  const FX_FADE_OUT_MS = 250;
  const TOAST_MAX_VISIBLE = 3;
  const TOAST_DEDUP_MS = 2000;
  const REBOOT_PROBE_INTERVAL_MS = 3000;
  const REBOOT_PROBE_DURATION_MS = 45000;
  const MAX_LOG_ENTRIES = 30;
  const GROUPS = ["custom", "modelbest", "sipeed"];
  const ALL_TABS = ["custom", "modelbest", "sipeed", "desktop"];
  const DESKTOP_FIRST_SCREEN_COUNT = 6;
  const STORAGE_KEY_AUTO_OPEN = "pinea_deck.mirror_auto_open";
  const STORAGE_KEY_PRESET = "pinea_deck.mirror_preset";

  const state = {
    activeGroup: "custom",
    preSearchGroup: null,
    searchQuery: "",
    boardOnline: false,
    boardStatus: null,
    boardApps: null,
    busyAction: false,
    logs: [],
    queuedToasts: [],
    recentToasts: new Map(),
    lastAnnounced: "",
    telemetryTimer: null,
    boardTimer: null,
    confirmResolver: null,
    convergenceToken: 0,
    convergenceTimers: [],
    rebootProbeTimer: null,
    rebootProbeStartedAt: 0,
    rebootSawOffline: false,
    pairingChannel: "usb",
    mirror: {
      expanded: false,
      autoOpen: true,
      zoom: 1,
      ws: null,
      connected: false,
      sleeping: false,
      manualDisconnect: false,
      reconnectAttempts: 0,
      reconnectTimer: null,
      lastServerState: "idle",
      switchSyncTimer: null,
      focusPulseTimer: null,
      fps: 10,
      quality: 75,
      lastBlob: null,
      rendering: false,
      pendingBlob: null,
      pointerActive: false,
      pointerId: null,
      lastMoveTs: 0,
      lastMoveX: -1,
      lastMoveY: -1,
      hiddenTimer: null,
      funcBusy: false,
      snapshotBusy: false,
      funcLongPhase: "idle",
      funcArmTimer: null,
      funcArmTickTimer: null,
      funcArmEndsAt: 0,
      funcHoldRaf: 0,
      funcHoldFinishTimer: null,
    },
    fx: {
      rafId: 0,
      pointerDown: false,
      downTs: 0,
      x: 0,
      y: 0,
      ripples: [],
      trail: [],
      fadeOutStartTs: 0,
    },
    icons: {
      jsonCache: new Map(),
      lottieEntries: new Map(),
      observer: null,
      fgKey: "",
      fgAnim: null,
    },
    desktop: {
      boardOrder: [],
      draftOrder: [],
      savedOrder: [],
      orderDrifted: false,
      dirty: false,
      dragAppId: "",
    },
  };

  const copyTimers = new WeakMap();
  const els = {};

  function byId(id) {
    return document.getElementById(id);
  }

  function pickEl(...ids) {
    for (const id of ids) {
      if (els[id]) return els[id];
    }
    return null;
  }

  function initDomRefs() {
    const ids = [
      "board-conn-badge",
      "board-conn-text",
      "last-sync-text",
      "board-sync-time",
      "btn-refresh",
      "btn-reboot",
      "btn-poweroff",
      "btn-open-pairing",
      "btn-open-shortcuts",
      "board-health-card",
      "board-host-tag",
      "board-link-tag",
      "board-fg-app",
      "board-fg-icon",
      "board-fg-app-text",
      "btn-stop-fg",
      "board-offline-banner",
      "board-offline-reason",
      "btn-offline-retry",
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
      "board-busy-path",
      "board-disk-pct",
      "board-disk-bar",
      "board-disk-avail",
      "board-disk-detail",
      "telemetry-card",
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
      "command-deck",
      "mirror-section",
      "apps-section",
      "mirror-state-pill",
      "mirror-meta-chip",
      "mirror-metrics-chip",
      "btn-mirror-snapshot",
      "btn-mirror-toggle",
      "mirror-panel-body",
      "mirror-stage-wrap",
      "mirror-live-dot",
      "mirror-hud-stats",
      "mirror-osd-badge",
      "mirror-osd-tag",
      "mirror-viewers-badge",
      "mirror-viewers-tag",
      "btn-mirror-zoom-1x",
      "btn-mirror-zoom-15x",
      "btn-mirror-fullscreen",
      "mirror-canvas",
      "mirror-fx-canvas",
      "mirror-switch-banner",
      "mirror-switch-text",
      "mirror-overlay",
      "mirror-overlay-text",
      "btn-mirror-reconnect-overlay",
      "btn-mirror-resume",
      "mirror-coord-text",
      "mirror-pointer-pos",
      "mirror-hint",
      "mirror-status-msg",
      "btn-func-short",
      "btn-func-long",
      "btn-mirror-home",
      "btn-mirror-reconnect",
      "btn-mirror-close",
      "mirror-preset-group",
      "chk-mirror-auto-open",
      "apps-summary-badge",
      "apps-summary-chip",
      "btn-deploy-deck",
      "external-projects-bar",
      "btn-cleanup-custom",
      "app-tablist",
      "tab-custom",
      "tab-modelbest",
      "tab-sipeed",
      "tab-desktop",
      "desktop-dirty-dot",
      "app-search-input",
      "btn-search-clear",
      "count-custom",
      "count-modelbest",
      "count-sipeed",
      "count-desktop",
      "panel-custom",
      "panel-modelbest",
      "panel-sipeed",
      "panel-desktop",
      "desktop-drift-banner",
      "desktop-drift-text",
      "btn-desktop-reapply",
      "desktop-order-toolbar",
      "desktop-order-status",
      "btn-desktop-pin-custom",
      "btn-desktop-discard",
      "btn-desktop-reset",
      "btn-desktop-save",
      "grid-custom",
      "grid-modelbest",
      "grid-sipeed",
      "grid-desktop",
      "log-latest-dot",
      "log-latest",
      "log-latest-text",
      "log-count",
      "btn-log-toggle",
      "btn-toggle-log",
      "btn-log-clear",
      "btn-clear-log",
      "log-drawer",
      "log-list",
      "toast-region",
      "sr-status",
      "sr-announcer",
      "confirm-dialog",
      "confirm-badge",
      "confirm-title",
      "confirm-message",
      "confirm-detail",
      "confirm-cancel-btn",
      "confirm-ok-btn",
      "pairing-dialog",
      "btn-pairing-usb",
      "btn-pairing-lan",
      "pairing-qr-canvas",
      "shortcut-dialog",
    ];
    for (const id of ids) {
      els[id] = byId(id);
    }
  }

  function prefersReducedMotion() {
    return (
      typeof window.matchMedia === "function"
      && window.matchMedia("(prefers-reduced-motion: reduce)").matches
    );
  }

  function storageGet(key) {
    try {
      return window.localStorage.getItem(key);
    } catch {
      return null;
    }
  }

  function storageSet(key, value) {
    try {
      window.localStorage.setItem(key, value);
    } catch {
      // 隐私模式或存储受限时静默忽略
    }
  }

  function loadPersistedPreferences() {
    const savedAutoOpen = storageGet(STORAGE_KEY_AUTO_OPEN);
    if (savedAutoOpen === "false") {
      state.mirror.autoOpen = false;
    } else if (savedAutoOpen === "true") {
      state.mirror.autoOpen = true;
    }
    if (els["chk-mirror-auto-open"]) {
      els["chk-mirror-auto-open"].checked = state.mirror.autoOpen;
    }

    const savedPreset = storageGet(STORAGE_KEY_PRESET);
    if (savedPreset) {
      try {
        const parsed = JSON.parse(savedPreset);
        const fps = toFiniteNumber(parsed && parsed.fps);
        const quality = toFiniteNumber(parsed && parsed.quality);
        if (fps !== null && quality !== null && fps >= 1 && fps <= 30 && quality >= 30 && quality <= 95) {
          state.mirror.fps = fps;
          state.mirror.quality = quality;
        }
      } catch {
        // 忽略损坏的本地缓存
      }
    }
  }

  function saveMirrorPreset(fps, quality) {
    storageSet(STORAGE_KEY_PRESET, JSON.stringify({ fps, quality }));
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

  function formatCompactGigabytes(bytes) {
    const num = toFiniteNumber(bytes);
    if (num === null || num < 0) return "--";
    return (num / (1024 ** 3)).toFixed(1);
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

  function getCurrentForegroundApp() {
    return (
      (state.boardStatus && state.boardStatus.health && state.boardStatus.health.foreground_app)
      || (state.boardApps && state.boardApps.foreground_app)
      || ""
    );
  }

  function setMeter(barEl, valueEl, pct, options = {}) {
    if (!barEl || !valueEl) return;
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
    const liveRegion = pickEl("sr-status", "sr-announcer");
    if (liveRegion) {
      liveRegion.textContent = "";
      requestAnimationFrame(() => {
        liveRegion.textContent = text;
      });
    }
  }

  function anyModalOpen() {
    return Boolean(
      (els["confirm-dialog"] && els["confirm-dialog"].open)
      || (els["pairing-dialog"] && els["pairing-dialog"].open)
      || (els["shortcut-dialog"] && els["shortcut-dialog"].open),
    );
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
    const latestEl = pickEl("log-latest", "log-latest-text");
    const listEl = pickEl("log-list", "log-drawer");

    if (els["log-count"]) {
      els["log-count"].textContent = `${count} 条`;
    }

    if (count === 0) {
      if (els["log-latest-dot"]) {
        els["log-latest-dot"].className = "status-dot dot-muted";
      }
      if (latestEl) {
        latestEl.textContent = "暂无操作记录";
      }
      if (listEl) {
        listEl.replaceChildren();
      }
      return;
    }

    const latest = state.logs[0];
    const dotClass =
      latest.level === "ok"
        ? "dot-ok"
        : latest.level === "error"
          ? "dot-danger"
          : "dot-cyan";
    if (els["log-latest-dot"]) {
      els["log-latest-dot"].className = `status-dot ${dotClass}`;
    }
    if (latestEl) {
      latestEl.textContent = `[${latest.time}] ${latest.message}`;
    }

    if (!listEl) return;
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
    listEl.replaceChildren(frag);
  }

  /* Toast 通知（弹窗打开期间暂存；2s 内同文案去重；最多同屏 3 条） */
  function notify(level, message, options = {}) {
    const { log = true, durationMs = 4500 } = options;
    if (log) {
      appendLog(level, message);
    }
    if (anyModalOpen()) {
      state.queuedToasts.push({ level, message, durationMs });
      return;
    }
    showToast(level, message, durationMs);
  }

  function flushQueuedToasts() {
    if (anyModalOpen()) return;
    while (state.queuedToasts.length > 0) {
      const item = state.queuedToasts.shift();
      showToast(item.level, item.message, item.durationMs);
    }
  }

  function showToast(level, message, durationMs) {
    const region = els["toast-region"];
    if (!region) return;

    const textStr = String(message || "").trim();
    if (!textStr) return;

    // 2 秒内同级别同文案去重，避免轮询或连点刷屏
    const now = Date.now();
    const dedupKey = `${level}:${textStr}`;
    const lastTs = state.recentToasts.get(dedupKey) || 0;
    if (now - lastTs < TOAST_DEDUP_MS) {
      return;
    }
    state.recentToasts.set(dedupKey, now);
    if (state.recentToasts.size > 24) {
      for (const [k, ts] of state.recentToasts.entries()) {
        if (now - ts >= TOAST_DEDUP_MS) {
          state.recentToasts.delete(k);
        }
      }
    }

    // 限制最多同屏 3 条，超出时淘汰最早一条
    while (region.childElementCount >= TOAST_MAX_VISIBLE && region.firstElementChild) {
      region.firstElementChild.remove();
    }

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
    text.textContent = textStr;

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
    announce(textStr);
    scheduleDismiss();
  }

  /* 原生 <dialog> 确认流与配对/快捷键弹窗 */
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

    if (els["confirm-badge"]) {
      els["confirm-badge"].textContent = badge;
      els["confirm-badge"].className =
        badgeTone === "warn" ? "pill pill-sm pill-warn" : "pill pill-sm pill-danger";
    }
    if (els["confirm-title"]) els["confirm-title"].textContent = title;
    if (els["confirm-message"]) els["confirm-message"].textContent = message;

    if (els["confirm-detail"]) {
      if (detail) {
        els["confirm-detail"].textContent = detail;
        els["confirm-detail"].hidden = false;
      } else {
        els["confirm-detail"].textContent = "";
        els["confirm-detail"].hidden = true;
      }
    }

    if (els["confirm-ok-btn"]) {
      els["confirm-ok-btn"].textContent = confirmLabel;
      els["confirm-ok-btn"].className =
        confirmTone === "warn" ? "btn btn-warn-outline" : "btn btn-danger";
    }

    dialog.returnValue = "";

    return new Promise((resolve) => {
      state.confirmResolver = resolve;
      dialog.showModal();
      if (els["confirm-cancel-btn"]) els["confirm-cancel-btn"].focus();
    });
  }

  function renderPairingQr() {
    const canvas = els["pairing-qr-canvas"];
    if (!canvas) return;

    const usbBtn = els["btn-pairing-usb"];
    const lanBtn = els["btn-pairing-lan"];
    const isUsb = state.pairingChannel === "usb";

    if (usbBtn) {
      usbBtn.setAttribute("aria-pressed", isUsb ? "true" : "false");
      usbBtn.classList.toggle("is-active", isUsb);
    }
    if (lanBtn) {
      lanBtn.setAttribute("aria-pressed", !isUsb ? "true" : "false");
      lanBtn.classList.toggle("is-active", !isUsb);
    }

    const urlEl = isUsb ? els["endpoint-usb"] : els["endpoint-lan"];
    const url = urlEl ? urlEl.textContent.trim() : "";

    if (url.startsWith("http") && window.PineaQR && typeof window.PineaQR.renderToCanvas === "function") {
      try {
        window.PineaQR.renderToCanvas(canvas, url, { quietZone: 4 });
        canvas.setAttribute("aria-label", `配对二维码：${url}`);
        return;
      } catch (err) {
        appendLog("error", `二维码生成失败：${err.message || err}`);
      }
    }

    const ctx = canvas.getContext("2d");
    if (!ctx) return;
    const w = canvas.width || 220;
    const h = canvas.height || 220;
    ctx.fillStyle = "#FFFFFF";
    ctx.fillRect(0, 0, w, h);
    ctx.fillStyle = "#475569";
    ctx.font = "600 13px -apple-system, BlinkMacSystemFont, sans-serif";
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    ctx.fillText(isUsb ? "未检测到 USB 采集地址" : "未检测到局域网采集地址", w / 2, h / 2);
  }

  function openPairingDialog() {
    const dialog = els["pairing-dialog"];
    if (!dialog || typeof dialog.showModal !== "function") return;
    const usbText = els["endpoint-usb"] ? els["endpoint-usb"].textContent.trim() : "";
    const lanText = els["endpoint-lan"] ? els["endpoint-lan"].textContent.trim() : "";
    if (!usbText.startsWith("http") && lanText.startsWith("http")) {
      state.pairingChannel = "lan";
    } else if (usbText.startsWith("http")) {
      state.pairingChannel = "usb";
    }
    renderPairingQr();
    if (!dialog.open) {
      dialog.showModal();
    }
  }

  function toggleShortcutDialog() {
    const dialog = els["shortcut-dialog"];
    if (!dialog || typeof dialog.showModal !== "function") return;
    if (dialog.open) {
      dialog.close();
    } else {
      dialog.showModal();
    }
  }

  function setupDialogs() {
    const confirmDialog = els["confirm-dialog"];
    if (confirmDialog) {
      confirmDialog.addEventListener("close", () => {
        const confirmed = confirmDialog.returnValue === "confirm";
        confirmDialog.returnValue = "";
        const resolver = state.confirmResolver;
        state.confirmResolver = null;
        if (resolver) {
          resolver(confirmed);
        }
        flushQueuedToasts();
      });
    }

    for (const dialogId of ["pairing-dialog", "shortcut-dialog"]) {
      const dlg = els[dialogId];
      if (!dlg) continue;
      dlg.addEventListener("click", (event) => {
        if (event.target === dlg) {
          dlg.close();
        }
      });
      dlg.addEventListener("close", () => {
        flushQueuedToasts();
      });
    }

    if (els["btn-open-pairing"]) {
      els["btn-open-pairing"].addEventListener("click", openPairingDialog);
    }
    if (els["btn-pairing-usb"]) {
      els["btn-pairing-usb"].addEventListener("click", () => {
        state.pairingChannel = "usb";
        renderPairingQr();
      });
    }
    if (els["btn-pairing-lan"]) {
      els["btn-pairing-lan"].addEventListener("click", () => {
        state.pairingChannel = "lan";
        renderPairingQr();
      });
    }
    if (els["btn-open-shortcuts"]) {
      els["btn-open-shortcuts"].addEventListener("click", toggleShortcutDialog);
    }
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
          (data && (data.message || data.detail))
          || `请求失败（HTTP ${response.status}）`;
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
    if (els["tele-error-banner"]) els["tele-error-banner"].hidden = true;
    if (els["tele-poll-badge"]) els["tele-poll-badge"].className = "pill pill-sm pill-ok";

    const hostLabel = [data.host, data.platform].filter(Boolean).join(" · ");
    if (els["tele-host-tag"]) els["tele-host-tag"].textContent = hostLabel || "本机";

    // CPU
    const cpu = data.cpu || {};
    const cpuPct = parsePercent(cpu.percent);
    if (els["tele-cpu-pct"]) {
      if (cpuPct !== null) {
        const tone = percentTone(cpuPct);
        els["tele-cpu-pct"].textContent = `${Math.round(cpuPct)}%`;
        els["tele-cpu-pct"].className = `tile-value ${tone.text}`;
      } else {
        els["tele-cpu-pct"].textContent = "--%";
        els["tele-cpu-pct"].className = "tile-value tone-neutral";
      }
    }

    const coreCount = cpu.core_count ?? (Array.isArray(cpu.cores) ? cpu.cores.length : null);
    if (els["tele-cpu-count"]) {
      els["tele-cpu-count"].textContent = coreCount ? `${coreCount} 核` : "-- 核";
    }

    if (els["tele-cpu-load"]) {
      if (Array.isArray(cpu.load) && cpu.load.length > 0) {
        const loads = cpu.load.slice(0, 3).map((v) => {
          const n = Number(v);
          return Number.isFinite(n) ? n.toFixed(2) : "--";
        });
        els["tele-cpu-load"].textContent = `Load ${loads.join(" / ")}`;
      } else {
        els["tele-cpu-load"].textContent = "Load --";
      }
    }

    renderCpuCoreBars(Array.isArray(cpu.cores) ? cpu.cores : []);

    // Memory & Swap（紧凑格式避免 1024px 截断）
    const mem = data.mem || {};
    const memPct = parsePercent(mem.percent);
    setMeter(els["tele-mem-bar"], els["tele-mem-pct"], memPct);
    if (els["tele-mem-detail"]) {
      els["tele-mem-detail"].textContent = `${formatGigabytes(mem.used)} / ${formatGigabytes(mem.total)}`;
    }

    const swapTotal = Number(mem.swap_total || 0);
    const swapUsed = Number(mem.swap_used || 0);
    const swapPct = parsePercent(mem.swap_percent) ?? 0;
    if (els["tele-swap-label"] && els["tele-swap-bar"]) {
      if (swapTotal > 0) {
        els["tele-swap-label"].textContent =
          `Swap ${formatCompactGigabytes(swapUsed)}/${formatCompactGigabytes(swapTotal)}G (${Math.round(swapPct)}%)`;
        els["tele-swap-bar"].style.width = `${clampPercent(swapPct).toFixed(1)}%`;
      } else {
        els["tele-swap-label"].textContent = "Swap 未启用";
        els["tele-swap-bar"].style.width = "0%";
      }
    }

    // Network
    const net = data.net || {};
    const interfaces = net.interfaces || {};
    const primaryName = net.primary || Object.keys(interfaces)[0] || "";
    const nicInfo = primaryName ? interfaces[primaryName] : null;
    if (els["tele-net-nic"]) els["tele-net-nic"].textContent = primaryName || "无活跃网卡";
    if (nicInfo) {
      if (els["tele-net-tx"]) els["tele-net-tx"].textContent = formatRate(nicInfo.speed_tx);
      if (els["tele-net-rx"]) els["tele-net-rx"].textContent = formatRate(nicInfo.speed_rx);
      if (els["tele-net-ip"]) els["tele-net-ip"].textContent = nicInfo.ip ? `IP ${nicInfo.ip}` : "IP 未分配";
    } else {
      if (els["tele-net-tx"]) els["tele-net-tx"].textContent = "0 B/s";
      if (els["tele-net-rx"]) els["tele-net-rx"].textContent = "0 B/s";
      if (els["tele-net-ip"]) els["tele-net-ip"].textContent = "IP --";
    }

    // Disk & Battery
    const disk = data.disk || {};
    const diskPct = parsePercent(disk.percent);
    if (els["tele-disk-title"]) {
      els["tele-disk-title"].textContent = disk.mount ? `磁盘 (${disk.mount}) & 电池` : "磁盘 & 电池";
    }
    setMeter(els["tele-disk-bar"], els["tele-disk-pct"], diskPct);
    if (els["tele-disk-free"]) els["tele-disk-free"].textContent = `剩余 ${formatGigabytes(disk.free)}`;
    if (els["tele-disk-total"]) els["tele-disk-total"].textContent = `共 ${formatGigabytes(disk.total)}`;

    const battery = data.battery || {};
    if (els["tele-battery"]) {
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
    if (els["tele-extra-row"] && els["tele-extra-text"]) {
      if (extraParts.length > 0) {
        els["tele-extra-text"].textContent = extraParts.join(" · ");
        els["tele-extra-row"].hidden = false;
      } else {
        els["tele-extra-text"].textContent = "";
        els["tele-extra-row"].hidden = true;
      }
    }
  }

  function renderCpuCoreBars(cores) {
    const container = els["tele-cpu-cores"];
    if (!container) return;

    if (!cores || cores.length === 0) {
      container.replaceChildren();
      return;
    }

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
    if (els["tele-poll-badge"]) els["tele-poll-badge"].className = "pill pill-sm pill-warn";
    if (els["tele-error-banner"]) els["tele-error-banner"].hidden = false;
    if (els["tele-error-text"]) {
      els["tele-error-text"].textContent = err ? err.message : "遥测接口暂时不可用";
    }
  }

  /* 渲染松果 CAM 状态与采集地址 */
  function renderBoardStatus(data) {
    state.boardStatus = data;
    state.boardOnline = Boolean(data && data.online);

    const syncEl = pickEl("last-sync-text", "board-sync-time");
    if (syncEl) syncEl.textContent = formatTime();

    const linkTagEl = pickEl("board-host-tag", "board-link-tag");
    const linkType = (data && data.link_type) || (state.boardOnline ? "usb" : "offline");
    const activeHost = (data && data.active_host) || "";

    if (state.boardOnline) {
      if (linkType === "usb") {
        if (els["board-conn-badge"]) els["board-conn-badge"].className = "pill pill-sm pill-ok";
        if (els["board-conn-text"]) {
          els["board-conn-text"].textContent = activeHost ? `USB 直连 · ${activeHost}` : "USB 直连";
        }
        if (linkTagEl) linkTagEl.textContent = activeHost ? `USB · ${activeHost}` : "USB 直连";
      } else {
        if (els["board-conn-badge"]) els["board-conn-badge"].className = "pill pill-sm pill-cyan";
        if (els["board-conn-text"]) {
          els["board-conn-text"].textContent = activeHost ? `Wi-Fi · ${activeHost}` : "Wi-Fi 已连接";
        }
        if (linkTagEl) linkTagEl.textContent = activeHost ? `Wi-Fi · ${activeHost}` : "Wi-Fi";
      }
      if (els["board-offline-banner"]) els["board-offline-banner"].hidden = true;
    } else {
      if (els["board-conn-badge"]) els["board-conn-badge"].className = "pill pill-sm pill-danger";
      if (els["board-conn-text"]) {
        els["board-conn-text"].textContent = activeHost ? `离线 · ${activeHost}` : "板端离线";
      }
      if (linkTagEl) linkTagEl.textContent = "离线";
      if (els["board-offline-banner"]) els["board-offline-banner"].hidden = false;
      if (els["board-offline-reason"]) {
        els["board-offline-reason"].textContent =
          (data && data.error) || "未检测到在线松果 CAM，请确认 USB 数据线或 Wi-Fi 链路可用。";
      }
    }

    // 采集地址（即使板子暂时离线，本机地址也可供扫码/配置使用）
    const endpoints = (data && data.server_endpoints) || {};
    if (els["endpoint-usb"]) {
      els["endpoint-usb"].textContent = endpoints.usb || "未检测到 USB 网卡地址";
    }
    if (els["endpoint-lan"]) {
      els["endpoint-lan"].textContent = endpoints.lan || "未检测到局域网地址";
    }
    if (els["pairing-dialog"] && els["pairing-dialog"].open) {
      renderPairingQr();
    }

    const health = (data && data.health) || null;
    if (!state.boardOnline || !health) {
      if (els["board-fg-app-text"]) {
        els["board-fg-app-text"].textContent = "--";
      } else if (els["board-fg-app"]) {
        els["board-fg-app"].textContent = "--";
      }
      if (els["board-fg-app"]) {
        els["board-fg-app"].title = "板端离线";
      }
      renderForegroundAppIcon("");
      setMeter(els["board-os-mem-bar"], els["board-os-mem-pct"], null);
      if (els["board-os-mem-detail"]) els["board-os-mem-detail"].textContent = "-- / -- MB";
      if (els["board-os-mem-avail"]) els["board-os-mem-avail"].textContent = "可用 -- MB";

      setMeter(els["board-cmm-bar"], els["board-cmm-pct"], null, { cyanDefault: true });
      if (els["board-cmm-detail"]) els["board-cmm-detail"].textContent = "-- / -- MB";
      if (els["board-cmm-free"]) els["board-cmm-free"].textContent = "空闲 -- MB";

      if (els["board-temp-value"]) {
        els["board-temp-value"].textContent = "-- °C";
        els["board-temp-value"].className = "tile-value tone-neutral";
      }
      if (els["board-busy-badge"]) {
        els["board-busy-badge"].textContent = "未知";
        els["board-busy-badge"].className = "pill pill-xs pill-muted";
      }

      setMeter(els["board-disk-bar"], els["board-disk-pct"], null);
      if (els["board-disk-avail"]) els["board-disk-avail"].textContent = "剩余 --";
      if (els["board-disk-detail"]) els["board-disk-detail"].textContent = "-- / --";
      updateActionAvailability();
      return;
    }

    // 前台应用（点击可跳转高亮定位）
    const fgApp = health.foreground_app || "launcher";
    if (els["board-fg-app-text"]) {
      els["board-fg-app-text"].textContent = fgApp;
    } else if (els["board-fg-app"]) {
      els["board-fg-app"].textContent = fgApp;
    }
    if (els["board-fg-app"]) {
      els["board-fg-app"].title =
        fgApp === "launcher" ? "当前位于系统桌面" : `点击定位前台应用：${fgApp}`;
    }
    renderForegroundAppIcon(fgApp);

    // OS 内存
    const osUsed = toFiniteNumber(health.os_mem_used_mb);
    const osTotal = toFiniteNumber(health.os_mem_total_mb);
    const osAvail = toFiniteNumber(health.os_mem_avail_mb);
    const osPct = osTotal !== null && osTotal > 0 && osUsed !== null ? (osUsed / osTotal) * 100 : null;
    setMeter(els["board-os-mem-bar"], els["board-os-mem-pct"], osPct);
    if (els["board-os-mem-detail"]) {
      els["board-os-mem-detail"].textContent =
        osUsed !== null && osTotal !== null && osTotal > 0
          ? `${Math.round(osUsed)} / ${Math.round(osTotal)} MB`
          : "-- / -- MB";
    }
    if (els["board-os-mem-avail"]) {
      els["board-os-mem-avail"].textContent =
        osAvail !== null && osTotal !== null && osTotal > 0
          ? `可用 ${Math.round(osAvail)} MB`
          : "可用 -- MB";
    }

    // CMM 池
    const cmmUsed = toFiniteNumber(health.cmm_used_mb);
    const cmmTotal = toFiniteNumber(health.cmm_total_mb);
    const cmmFree = toFiniteNumber(health.cmm_free_mb);
    const cmmPct = cmmTotal !== null && cmmTotal > 0 && cmmUsed !== null ? (cmmUsed / cmmTotal) * 100 : null;
    setMeter(els["board-cmm-bar"], els["board-cmm-pct"], cmmPct, { cyanDefault: true });
    if (els["board-cmm-detail"]) {
      els["board-cmm-detail"].textContent =
        cmmUsed !== null && cmmTotal !== null && cmmTotal > 0
          ? `${Math.round(cmmUsed)} / ${Math.round(cmmTotal)} MB`
          : "-- / -- MB";
    }
    if (els["board-cmm-free"]) {
      els["board-cmm-free"].textContent =
        cmmFree !== null && cmmTotal !== null && cmmTotal > 0
          ? `空闲 ${Math.round(cmmFree)} MB`
          : "空闲 -- MB";
    }

    // 芯片温度与忙锁
    const tempVal = toFiniteNumber(health.cpu_temp_c);
    if (els["board-temp-value"]) {
      if (tempVal !== null) {
        els["board-temp-value"].textContent = `${tempVal.toFixed(1)} °C`;
        els["board-temp-value"].className = `tile-value ${tempTone(tempVal)}`;
      } else {
        els["board-temp-value"].textContent = "-- °C";
        els["board-temp-value"].className = "tile-value tone-neutral";
      }
    }

    const busyLock = health.busy_lock || {};
    if (els["board-busy-badge"]) {
      if (busyLock.exists && busyLock.alive) {
        els["board-busy-badge"].textContent = busyLock.pid ? `占用中 · PID ${busyLock.pid}` : "占用中";
        els["board-busy-badge"].className = "pill pill-xs pill-warn";
      } else if (busyLock.exists && !busyLock.alive) {
        els["board-busy-badge"].textContent = busyLock.pid ? `残留锁 · PID ${busyLock.pid}` : "残留锁";
        els["board-busy-badge"].className = "pill pill-xs pill-danger";
      } else {
        els["board-busy-badge"].textContent = "空闲无锁";
        els["board-busy-badge"].className = "pill pill-xs pill-ok";
      }
    }

    // 板载存储
    const diskPct = parsePercent(health.disk_percent);
    setMeter(els["board-disk-bar"], els["board-disk-pct"], diskPct);
    if (els["board-disk-avail"]) {
      els["board-disk-avail"].textContent = health.disk_avail ? `剩余 ${health.disk_avail}` : "剩余 --";
    }
    if (els["board-disk-detail"]) {
      els["board-disk-detail"].textContent =
        health.disk_used && health.disk_total ? `${health.disk_used} / ${health.disk_total}` : "-- / --";
    }

    updateActionAvailability();
  }

  /* ==================== 板端应用图标与离线 Lottie 渲染引擎 ==================== */
  const SVG_NS = "http://www.w3.org/2000/svg";

  function svgEl(tag, attrs = {}) {
    const node = document.createElementNS(SVG_NS, tag);
    for (const [k, v] of Object.entries(attrs)) {
      node.setAttribute(k, String(v));
    }
    return node;
  }

  function createFallbackIconSvg(appId, group, sizePx = 22) {
    const idLower = String(appId || "").toLowerCase();
    const wrap = document.createElement("span");
    const toneClass =
      group === "custom"
        ? "tone-custom"
        : group === "modelbest"
          ? "tone-modelbest"
          : group === "sipeed"
            ? "tone-sipeed"
            : "";
    wrap.className = toneClass ? `app-icon-fallback ${toneClass}` : "app-icon-fallback";
    wrap.setAttribute("aria-hidden", "true");

    const svg = svgEl("svg", {
      viewBox: "0 0 24 24",
      width: sizePx,
      height: sizePx,
      fill: "none",
      stroke: "currentColor",
      "stroke-width": "1.8",
      "stroke-linecap": "round",
      "stroke-linejoin": "round",
    });

    if (idLower === "launcher") {
      svg.append(
        svgEl("rect", { x: 3.5, y: 3.5, width: 7, height: 7, rx: 1.8 }),
        svgEl("rect", { x: 13.5, y: 3.5, width: 7, height: 7, rx: 1.8 }),
        svgEl("rect", { x: 3.5, y: 13.5, width: 7, height: 7, rx: 1.8 }),
        svgEl("rect", { x: 13.5, y: 13.5, width: 7, height: 7, rx: 1.8 }),
      );
    } else if (idLower.includes("update")) {
      svg.append(
        svgEl("path", { d: "M21 12a9 9 0 1 1-2.64-6.36" }),
        svgEl("polyline", { points: "21 3 21 9 15 9" }),
        svgEl("path", { d: "M12 8v5l3 2" }),
      );
    } else if (group === "custom") {
      svg.append(
        svgEl("rect", { x: 4, y: 4, width: 16, height: 16, rx: 3.5 }),
        svgEl("path", { d: "M9 9h6v6H9z" }),
      );
    } else if (group === "modelbest") {
      svg.append(
        svgEl("circle", { cx: 12, cy: 12, r: 3.2 }),
        svgEl("path", { d: "M12 3v3M12 18v3M3 12h3M18 12h3M5.6 5.6l2.1 2.1M16.3 16.3l2.1 2.1M18.4 5.6l-2.1 2.1M7.7 16.3l-2.1 2.1" }),
      );
    } else {
      svg.append(
        svgEl("rect", { x: 4, y: 4, width: 16, height: 16, rx: 4 }),
        svgEl("circle", { cx: 12, cy: 12, r: 3.5 }),
      );
    }

    wrap.append(svg);
    return wrap;
  }

  function fetchLottieJson(url) {
    if (!url) return Promise.resolve(null);
    if (state.icons.jsonCache.has(url)) {
      return state.icons.jsonCache.get(url);
    }
    const promise = fetch(url, { credentials: "same-origin" })
      .then((res) => (res.ok ? res.json() : null))
      .then((data) => {
        if (!data || typeof data !== "object" || !Array.isArray(data.layers)) {
          state.icons.jsonCache.delete(url);
          return null;
        }
        return data;
      })
      .catch(() => {
        state.icons.jsonCache.delete(url);
        return null;
      });
    state.icons.jsonCache.set(url, promise);
    return promise;
  }

  function cloneLottieData(data) {
    if (typeof structuredClone === "function") {
      return structuredClone(data);
    }
    return JSON.parse(JSON.stringify(data));
  }

  function canvasHasVisiblePixels(hostEl) {
    const canvas = hostEl && hostEl.querySelector("canvas");
    if (!canvas || !canvas.width || !canvas.height) return false;
    try {
      const ctx = canvas.getContext("2d", { willReadFrequently: true });
      if (!ctx) return true;
      const sample = ctx.getImageData(0, 0, canvas.width, canvas.height).data;
      let nonZero = 0;
      const step = Math.max(4, Math.floor(sample.length / 400) * 4);
      for (let i = 3; i < sample.length; i += step) {
        if (sample[i] > 24) {
          nonZero += 1;
          if (nonZero >= 6) return true;
        }
      }
      return false;
    } catch {
      return true;
    }
  }

  function pickNonBlankLottieFrame(anim, hostEl) {
    const total = Math.max(0, Math.floor((anim.totalFrames || 1) - 1));
    const candidates = [
      Math.round(total * 0.5),
      Math.round(total * 0.35),
      0,
      Math.round(total * 0.75),
      total,
    ];
    for (const frame of candidates) {
      try {
        anim.goToAndStop(frame, true);
      } catch {
        return 0;
      }
      if (canvasHasVisiblePixels(hostEl)) {
        return frame;
      }
    }
    try {
      anim.goToAndStop(Math.round(total * 0.5), true);
    } catch {
      // 忽略异常帧
    }
    return Math.round(total * 0.5);
  }

  function syncLottiePlayback(entry) {
    if (!entry || !entry.anim || entry.destroyed) return;
    const panelHidden = Boolean(entry.gridEl && entry.gridEl.closest("[hidden]"));
    const shouldPlay =
      entry.visible &&
      !panelHidden &&
      (entry.hovered || entry.focused) &&
      !prefersReducedMotion() &&
      !document.hidden;
    try {
      if (shouldPlay) {
        entry.anim.play();
      } else {
        entry.anim.goToAndStop(entry.staticFrame, true);
      }
    } catch {
      // 忽略已销毁实例
    }
  }

  async function mountCardLottie(entry) {
    if (!entry || entry.loading || entry.anim || entry.destroyed) return;
    if (typeof window.lottie === "undefined" || typeof window.lottie.loadAnimation !== "function") {
      return;
    }
    entry.loading = true;
    const rawData = await fetchLottieJson(entry.iconUrl);
    entry.loading = false;
    if (entry.destroyed || !entry.slotEl.isConnected || !rawData) return;

    const host = document.createElement("div");
    host.className = "app-icon-lottie";
    entry.slotEl.replaceChildren(host);
    try {
      const anim = window.lottie.loadAnimation({
        container: host,
        renderer: "canvas",
        loop: true,
        autoplay: false,
        animationData: cloneLottieData(rawData),
        rendererSettings: {
          preserveAspectRatio: "xMidYMid meet",
          clearCanvas: true,
          dpr: Math.min(window.devicePixelRatio || 1, 2),
        },
      });
      entry.anim = anim;
      entry.hostEl = host;
      entry.staticFrame = pickNonBlankLottieFrame(anim, host);
      syncLottiePlayback(entry);
    } catch {
      entry.slotEl.replaceChildren(createFallbackIconSvg(entry.appId, entry.group, 22));
    }
  }

  function ensureLottieObserver() {
    if (state.icons.observer || typeof IntersectionObserver !== "function") {
      return state.icons.observer;
    }
    state.icons.observer = new IntersectionObserver(
      (records) => {
        for (const rec of records) {
          const entry = state.icons.lottieEntries.get(rec.target);
          if (!entry || entry.destroyed) continue;
          entry.visible = rec.isIntersecting;
          if (entry.visible) {
            if (!entry.anim) {
              void mountCardLottie(entry);
            } else {
              syncLottiePlayback(entry);
            }
          } else if (entry.anim) {
            syncLottiePlayback(entry);
          }
        }
      },
      { rootMargin: "120px 0px", threshold: 0.01 },
    );
    return state.icons.observer;
  }

  function destroyGridLotties(gridEl) {
    if (!gridEl) return;
    const observer = state.icons.observer;
    for (const [slotEl, entry] of listLottieEntriesForGrid(gridEl)) {
      entry.destroyed = true;
      if (observer) observer.unobserve(slotEl);
      if (entry.anim) {
        try {
          entry.anim.destroy();
        } catch {
          // 忽略
        }
        entry.anim = null;
      }
      state.icons.lottieEntries.delete(slotEl);
    }
  }

  function listLottieEntriesForGrid(gridEl) {
    const matched = [];
    for (const pair of state.icons.lottieEntries.entries()) {
      if (pair[1].gridEl === gridEl) {
        matched.push(pair);
      }
    }
    return matched;
  }

  function pauseAllCardLotties() {
    for (const entry of state.icons.lottieEntries.values()) {
      syncLottiePlayback(entry);
    }
  }

  function createAppIconSlot(app, cardEl, gridEl) {
    const slot = document.createElement("div");
    slot.className = "app-icon-slot";
    const appId = String(app.id || "");
    const group = String(app.group || "");
    const iconType = String(app.icon_type || "none");
    const iconUrl = String(app.icon_url || "");
    slot.dataset.iconType = iconType;

    if (iconType === "image" && iconUrl) {
      const img = document.createElement("img");
      img.className = "app-icon-img";
      img.src = iconUrl;
      img.alt = "";
      img.width = 32;
      img.height = 32;
      img.loading = "lazy";
      img.decoding = "async";
      img.addEventListener("error", () => {
        slot.dataset.iconType = "fallback";
        slot.replaceChildren(createFallbackIconSvg(appId, group, 22));
      });
      slot.append(img);
      return slot;
    }

    if (iconType === "lottie" && iconUrl) {
      // 首屏未加载完成前先展示语义占位，进入可视区后平滑挂载离线 Canvas Lottie
      slot.append(createFallbackIconSvg(appId, group, 22));
      const entry = {
        slotEl: slot,
        cardEl,
        gridEl,
        appId,
        group,
        iconUrl,
        visible: false,
        hovered: false,
        focused: false,
        loading: false,
        destroyed: false,
        anim: null,
        hostEl: null,
        staticFrame: 0,
      };
      state.icons.lottieEntries.set(slot, entry);

      cardEl.addEventListener("mouseenter", () => {
        entry.hovered = true;
        if (!entry.anim && entry.visible) {
          void mountCardLottie(entry);
        } else {
          syncLottiePlayback(entry);
        }
      });
      cardEl.addEventListener("mouseleave", () => {
        entry.hovered = false;
        syncLottiePlayback(entry);
      });
      cardEl.addEventListener("focusin", () => {
        entry.focused = true;
        if (!entry.anim && entry.visible) {
          void mountCardLottie(entry);
        } else {
          syncLottiePlayback(entry);
        }
      });
      cardEl.addEventListener("focusout", (ev) => {
        if (ev.relatedTarget && cardEl.contains(ev.relatedTarget)) return;
        entry.focused = false;
        syncLottiePlayback(entry);
      });

      const observer = ensureLottieObserver();
      if (observer) {
        observer.observe(slot);
      } else {
        entry.visible = true;
        void mountCardLottie(entry);
      }
      return slot;
    }

    slot.append(createFallbackIconSvg(appId, group, 22));
    return slot;
  }

  function findAppMetaById(appId) {
    const groups = state.boardApps && state.boardApps.groups;
    if (!groups || !appId) return null;
    for (const key of GROUPS) {
      const list = Array.isArray(groups[key]) ? groups[key] : [];
      const found = list.find((item) => item && item.id === appId);
      if (found) return found;
    }
    return null;
  }

  function destroyFgLottie() {
    if (state.icons.fgAnim) {
      try {
        state.icons.fgAnim.destroy();
      } catch {
        // 忽略
      }
      state.icons.fgAnim = null;
    }
  }

  function renderForegroundAppIcon(fgAppId) {
    const iconBox = els["board-fg-icon"];
    if (!iconBox) return;
    if (!fgAppId) {
      destroyFgLottie();
      state.icons.fgKey = "";
      iconBox.hidden = true;
      iconBox.replaceChildren();
      return;
    }

    const app = findAppMetaById(fgAppId);
    const iconType = (app && app.icon_type) || "none";
    const iconUrl = (app && app.icon_url) || "";
    const group = (app && app.group) || "";
    const nextKey = `${fgAppId}|${iconType}|${iconUrl}`;
    if (state.icons.fgKey === nextKey && !iconBox.hidden) {
      return;
    }
    state.icons.fgKey = nextKey;
    destroyFgLottie();
    iconBox.hidden = false;

    if (iconType === "image" && iconUrl) {
      const img = document.createElement("img");
      img.className = "fg-app-icon-img";
      img.src = iconUrl;
      img.alt = "";
      img.width = 14;
      img.height = 14;
      img.addEventListener("error", () => {
        if (state.icons.fgKey === nextKey) {
          iconBox.replaceChildren(createFallbackIconSvg(fgAppId, group, 13));
        }
      });
      iconBox.replaceChildren(img);
      return;
    }

    if (iconType === "lottie" && iconUrl && typeof window.lottie !== "undefined") {
      iconBox.replaceChildren(createFallbackIconSvg(fgAppId, group, 13));
      void fetchLottieJson(iconUrl).then((rawData) => {
        if (state.icons.fgKey !== nextKey || !rawData) return;
        const host = document.createElement("div");
        host.className = "fg-app-icon-lottie";
        iconBox.replaceChildren(host);
        try {
          const anim = window.lottie.loadAnimation({
            container: host,
            renderer: "canvas",
            loop: false,
            autoplay: false,
            animationData: cloneLottieData(rawData),
            rendererSettings: {
              preserveAspectRatio: "xMidYMid meet",
              clearCanvas: true,
              dpr: Math.min(window.devicePixelRatio || 1, 2),
            },
          });
          state.icons.fgAnim = anim;
          pickNonBlankLottieFrame(anim, host);
        } catch {
          iconBox.replaceChildren(createFallbackIconSvg(fgAppId, group, 13));
        }
      });
      return;
    }

    iconBox.replaceChildren(createFallbackIconSvg(fgAppId, group, 13));
  }

  /* 渲染板端应用管理台（含跨组搜索可见性与视觉降噪） */
  function matchesSearch(app, query) {
    if (!query) return true;
    const needle = query.toLowerCase();
    const fields = [app.name_zh, app.name, app.id, app.author, app.desc, app.version];
    return fields.some((f) => f && String(f).toLowerCase().includes(needle));
  }

  function getAllAppsMap(payload = state.boardApps) {
    const map = new Map();
    const groups = (payload && payload.groups) || {};
    for (const key of GROUPS) {
      const list = Array.isArray(groups[key]) ? groups[key] : [];
      for (const item of list) {
        if (item && item.id) {
          map.set(item.id, item);
        }
      }
    }
    return map;
  }

  function deriveBoardDesktopOrder(payload) {
    const appMap = getAllAppsMap(payload);
    const rawOrder = Array.isArray(payload && payload.desktop_order) ? payload.desktop_order : [];
    const seen = new Set();
    const order = [];
    for (const aid of rawOrder) {
      if (appMap.has(aid) && !seen.has(aid)) {
        seen.add(aid);
        order.push(aid);
      }
    }
    const leftovers = [];
    for (const [aid, app] of appMap.entries()) {
      if (!seen.has(aid)) {
        leftovers.push(app);
      }
    }
    leftovers.sort((a, b) => {
      const ia = toFiniteNumber(a.desktop_index);
      const ib = toFiniteNumber(b.desktop_index);
      if (ia !== null && ib !== null && ia !== ib) return ia - ib;
      return String(a.id || "").localeCompare(String(b.id || ""));
    });
    for (const app of leftovers) {
      order.push(app.id);
    }
    return order;
  }

  function arraysEqual(a, b) {
    if (a.length !== b.length) return false;
    for (let i = 0; i < a.length; i += 1) {
      if (a[i] !== b[i]) return false;
    }
    return true;
  }

  function countMovedItems(boardOrder, draftOrder) {
    const boardIdx = new Map();
    boardOrder.forEach((id, idx) => boardIdx.set(id, idx));
    let moved = 0;
    draftOrder.forEach((id, idx) => {
      if (boardIdx.get(id) !== idx) moved += 1;
    });
    return moved;
  }

  function syncDesktopOrderState(payload) {
    const online = Boolean(payload && payload.online);
    const nextBoardOrder = online ? deriveBoardDesktopOrder(payload) : [];
    state.desktop.boardOrder = nextBoardOrder;
    state.desktop.savedOrder = Array.isArray(payload && payload.saved_order)
      ? payload.saved_order.filter((id) => typeof id === "string" && id.trim())
      : [];
    state.desktop.orderDrifted = Boolean(online && payload && payload.order_drifted);

    if (!online) {
      state.desktop.draftOrder = [];
      state.desktop.dirty = false;
      return;
    }

    if (!state.desktop.dirty || state.desktop.draftOrder.length === 0) {
      state.desktop.draftOrder = [...nextBoardOrder];
      state.desktop.dirty = false;
      return;
    }

    // 编辑草稿期间被后台轮询刷新时，仅做增删对齐，绝不冲掉未保存拖拽顺序
    const currentSet = new Set(nextBoardOrder);
    const reconciled = [];
    const seen = new Set();
    for (const id of state.desktop.draftOrder) {
      if (currentSet.has(id) && !seen.has(id)) {
        seen.add(id);
        reconciled.push(id);
      }
    }
    for (const id of nextBoardOrder) {
      if (!seen.has(id)) {
        seen.add(id);
        reconciled.push(id);
      }
    }
    state.desktop.draftOrder = reconciled;
    state.desktop.dirty = !arraysEqual(reconciled, nextBoardOrder);
  }

  function setDesktopDraftOrder(nextOrder) {
    state.desktop.draftOrder = [...nextOrder];
    state.desktop.dirty = !arraysEqual(state.desktop.draftOrder, state.desktop.boardOrder);
    renderDesktopOrderPanel(state.boardApps);
    updateActionAvailability();
  }

  function moveDesktopAppToIndex(appId, targetIdx) {
    const list = [...state.desktop.draftOrder];
    const fromIdx = list.indexOf(appId);
    if (fromIdx === -1) return;
    const bounded = Math.max(0, Math.min(list.length - 1, targetIdx));
    if (bounded === fromIdx) return;
    const [item] = list.splice(fromIdx, 1);
    list.splice(bounded, 0, item);
    setDesktopDraftOrder(list);
  }

  function moveDesktopAppRelative(sourceId, targetId, placeAfter) {
    if (!sourceId || !targetId || sourceId === targetId) return;
    const list = [...state.desktop.draftOrder];
    const fromIdx = list.indexOf(sourceId);
    if (fromIdx === -1) return;
    list.splice(fromIdx, 1);
    const targetIdx = list.indexOf(targetId);
    if (targetIdx === -1) return;
    const insertIdx = placeAfter ? targetIdx + 1 : targetIdx;
    list.splice(insertIdx, 0, sourceId);
    setDesktopDraftOrder(list);
  }

  function pinCustomAppsToFront() {
    if (!state.boardOnline || state.busyAction) return;
    const appMap = getAllAppsMap();
    const customIds = [];
    const others = [];
    for (const id of state.desktop.draftOrder) {
      const app = appMap.get(id);
      if (app && app.group === "custom") {
        customIds.push(id);
      } else {
        others.push(id);
      }
    }
    if (customIds.length === 0) {
      notify("info", "当前没有可置顶的自建应用", { log: false, durationMs: 2600 });
      return;
    }
    const nextOrder = [...customIds, ...others];
    if (arraysEqual(nextOrder, state.desktop.draftOrder)) {
      notify("info", "自建应用已处于板端桌面最前面", { log: false, durationMs: 2400 });
      return;
    }
    setDesktopDraftOrder(nextOrder);
    notify("info", `已将 ${customIds.length} 个自建应用调整至首屏最前（点击「应用到板端」生效）`, {
      log: false,
      durationMs: 3200,
    });
  }

  function discardDesktopDraft() {
    if (!state.desktop.dirty) return;
    state.desktop.draftOrder = [...state.desktop.boardOrder];
    state.desktop.dirty = false;
    renderDesktopOrderPanel(state.boardApps);
    updateActionAvailability();
    notify("info", "已放弃未保存的桌面顺序草稿", { log: false, durationMs: 2200 });
  }

  function clearDesktopDropIndicators() {
    const grid = els["grid-desktop"];
    if (!grid) return;
    for (const tile of grid.querySelectorAll(".desktop-tile")) {
      tile.classList.remove("is-drop-before", "is-drop-after", "is-dragging");
    }
  }

  function renderDesktopOrderPanel(payload) {
    const grid = els["grid-desktop"];
    if (!grid) return;

    destroyGridLotties(grid);

    const online = Boolean(payload && payload.online);
    const isSearching = Boolean(state.searchQuery);
    const appMap = getAllAppsMap(payload);
    const orderedIds = state.desktop.draftOrder;
    const filteredIds = isSearching
      ? orderedIds.filter((id) => {
        const app = appMap.get(id);
        return app ? matchesSearch(app, state.searchQuery) : false;
      })
      : orderedIds;

    if (els["count-desktop"]) {
      els["count-desktop"].textContent = String(filteredIds.length);
    }
    if (els["tab-desktop"]) {
      if (isSearching) {
        els["tab-desktop"].title = `匹配 ${filteredIds.length} / 共 ${orderedIds.length}`;
        els["tab-desktop"].classList.toggle("is-dimmed", filteredIds.length === 0);
      } else {
        els["tab-desktop"].removeAttribute("title");
        els["tab-desktop"].classList.remove("is-dimmed");
      }
    }
    if (els["desktop-dirty-dot"]) {
      els["desktop-dirty-dot"].hidden = !state.desktop.dirty;
    }

    if (els["desktop-drift-banner"]) {
      const showDrift = online && state.desktop.orderDrifted && !state.desktop.dirty;
      els["desktop-drift-banner"].hidden = !showDrift;
    }

    const toolbar = els["desktop-order-toolbar"];
    if (toolbar) {
      toolbar.classList.toggle("is-dirty", state.desktop.dirty);
    }
    if (els["desktop-order-status"]) {
      if (!online) {
        els["desktop-order-status"].textContent = "板端离线，恢复连接后可调整板端桌面图标顺序。";
      } else if (isSearching) {
        els["desktop-order-status"].textContent = "搜索过滤中已锁定拖拽排序，清空搜索后可自由调整顺序。";
      } else if (state.desktop.dirty) {
        const movedCount = countMovedItems(state.desktop.boardOrder, state.desktop.draftOrder);
        els["desktop-order-status"].textContent =
          `已调整 ${movedCount} 项位置（草稿未同步）· 点击「应用到板端」立即写入`;
      } else {
        els["desktop-order-status"].textContent =
          "拖拽图标或使用下方快捷按钮编排顺序 · 前 6 格对应板端 2.4″ 首屏（3×2）";
      }
    }

    if (!online) {
      const empty = document.createElement("div");
      empty.className = "empty-state";
      empty.textContent = "板端当前离线，待恢复连接后即可编排板端桌面图标顺序。";
      grid.replaceChildren(empty);
      return;
    }

    if (filteredIds.length === 0) {
      const empty = document.createElement("div");
      empty.className = "empty-state";
      empty.textContent = isSearching
        ? `板端桌面中没有匹配「${state.searchQuery}」的应用。`
        : "暂未读取到板端桌面应用列表。";
      grid.replaceChildren(empty);
      return;
    }

    const boardPosMap = new Map();
    state.desktop.boardOrder.forEach((id, idx) => boardPosMap.set(id, idx + 1));
    const fgId = (payload && payload.foreground_app) || "";
    const canReorder = online && !isSearching && !state.busyAction;
    const frag = document.createDocumentFragment();

    const groupLabelMap = {
      custom: "自建",
      modelbest: "面壁",
      sipeed: "Sipeed",
    };

    filteredIds.forEach((appId, visibleIdx) => {
      const app = appMap.get(appId);
      if (!app) return;

      const draftRank = state.desktop.draftOrder.indexOf(appId) + 1;
      const origRank = boardPosMap.get(appId) || draftRank;
      const isMoved = state.desktop.dirty && draftRank !== origRank;
      const isFirstScreen = draftRank <= DESKTOP_FIRST_SCREEN_COUNT;
      const isRunning = Boolean(app.running) || (fgId && app.id === fgId);

      // 非搜索态在第 6 格与第 7 格之间绘制板端首屏分界线（3 列 × 2 行）
      if (!isSearching && visibleIdx === DESKTOP_FIRST_SCREEN_COUNT) {
        const divider = document.createElement("div");
        divider.className = "desktop-fold-divider";
        divider.setAttribute("role", "separator");
        divider.textContent = "以上 6 格为板端 2.4″ 首屏可见区（3×2）· 以下需向下滑动";
        frag.append(divider);
      }

      const tile = document.createElement("article");
      const tileClasses = ["desktop-tile"];
      if (isFirstScreen) tileClasses.push("is-first-screen");
      if (isRunning) tileClasses.push("is-running");
      if (isMoved) tileClasses.push("is-moved");
      tile.className = tileClasses.join(" ");
      tile.dataset.appId = appId;
      tile.draggable = canReorder;

      // 顶行：序号 + 移动差值 + 分组标签 + 运行绿点
      const topRow = document.createElement("div");
      topRow.className = "desktop-tile-top";

      const rankEl = document.createElement("span");
      rankEl.className = "desktop-tile-rank";
      rankEl.textContent = `#${draftRank}`;
      if (isMoved) {
        const deltaEl = document.createElement("span");
        deltaEl.className = "desktop-rank-delta";
        deltaEl.textContent = `← #${origRank}`;
        rankEl.append(deltaEl);
      }
      topRow.append(rankEl);

      const badges = document.createElement("div");
      badges.className = "desktop-tile-badges";

      if (isRunning) {
        const runDot = document.createElement("span");
        runDot.className = "status-dot dot-ok";
        runDot.title = "当前前台运行中";
        runDot.setAttribute("aria-label", "当前前台运行中");
        badges.append(runDot);
      }

      const groupTag = document.createElement("span");
      const groupKey = String(app.group || "sipeed");
      groupTag.className = `desktop-group-tag tag-${groupKey}`;
      groupTag.textContent = groupLabelMap[groupKey] || groupKey;
      badges.append(groupTag);

      topRow.append(badges);

      // 主体：真实图标 + 名称 + ID
      const bodyRow = document.createElement("div");
      bodyRow.className = "desktop-tile-body";

      const iconSlot = createAppIconSlot(app, tile, grid);

      const metaCol = document.createElement("div");
      metaCol.className = "desktop-tile-meta";

      const titleEl = document.createElement("h3");
      titleEl.className = "desktop-tile-title";
      const displayName = app.name_zh || app.name || app.id;
      titleEl.textContent = displayName;
      titleEl.title = displayName;

      const idEl = document.createElement("span");
      idEl.className = "desktop-tile-id";
      idEl.textContent = appId;
      idEl.title = appId;

      metaCol.append(titleEl, idEl);
      bodyRow.append(iconSlot, metaCol);

      // 底部快捷操控条（置顶 / 前移 / 后移 / 启动）
      const actionsRow = document.createElement("div");
      actionsRow.className = "desktop-tile-actions";

      const moveGroup = document.createElement("div");
      moveGroup.className = "desktop-move-group";

      const pinBtn = document.createElement("button");
      pinBtn.type = "button";
      pinBtn.className = "btn btn-xs btn-ghost desktop-move-btn";
      pinBtn.textContent = "置顶";
      pinBtn.title = "移至板端桌面第 1 位";
      pinBtn.dataset.desktopAction = "pin";
      pinBtn.disabled = !canReorder || draftRank === 1;
      pinBtn.addEventListener("click", () => moveDesktopAppToIndex(appId, 0));

      const prevBtn = document.createElement("button");
      prevBtn.type = "button";
      prevBtn.className = "btn btn-xs btn-ghost desktop-move-btn";
      prevBtn.textContent = "←";
      prevBtn.title = "向前移动 1 位";
      prevBtn.setAttribute("aria-label", `将 ${displayName} 向前移动 1 位`);
      prevBtn.dataset.desktopAction = "prev";
      prevBtn.disabled = !canReorder || draftRank === 1;
      prevBtn.addEventListener("click", () => moveDesktopAppToIndex(appId, draftRank - 2));

      const nextBtn = document.createElement("button");
      nextBtn.type = "button";
      nextBtn.className = "btn btn-xs btn-ghost desktop-move-btn";
      nextBtn.textContent = "→";
      nextBtn.title = "向后移动 1 位";
      nextBtn.setAttribute("aria-label", `将 ${displayName} 向后移动 1 位`);
      nextBtn.dataset.desktopAction = "next";
      nextBtn.disabled = !canReorder || draftRank === state.desktop.draftOrder.length;
      nextBtn.addEventListener("click", () => moveDesktopAppToIndex(appId, draftRank));

      moveGroup.append(pinBtn, prevBtn, nextBtn);

      const launchBtn = document.createElement("button");
      launchBtn.type = "button";
      launchBtn.className = "btn btn-xs btn-secondary";
      launchBtn.textContent = isRunning ? "重拉" : "启动";
      launchBtn.title = isRunning ? `重新拉起 ${displayName}` : `启动 ${displayName}`;
      launchBtn.dataset.desktopAction = "launch";
      launchBtn.disabled = state.busyAction || !state.boardOnline;
      launchBtn.addEventListener("click", () => handleLaunchApp(app, launchBtn));

      actionsRow.append(moveGroup, launchBtn);

      if (canReorder) {
        tile.addEventListener("dragstart", (event) => {
          state.desktop.dragAppId = appId;
          tile.classList.add("is-dragging");
          if (event.dataTransfer) {
            event.dataTransfer.effectAllowed = "move";
            try {
              event.dataTransfer.setData("text/plain", appId);
            } catch {
              // 忽略受限环境
            }
          }
        });

        tile.addEventListener("dragover", (event) => {
          const sourceId = state.desktop.dragAppId;
          if (!sourceId || sourceId === appId) return;
          event.preventDefault();
          if (event.dataTransfer) {
            event.dataTransfer.dropEffect = "move";
          }
          const rect = tile.getBoundingClientRect();
          const placeAfter = event.clientX - rect.left > rect.width / 2;
          tile.classList.toggle("is-drop-before", !placeAfter);
          tile.classList.toggle("is-drop-after", placeAfter);
        });

        tile.addEventListener("dragleave", (event) => {
          if (event.relatedTarget && tile.contains(event.relatedTarget)) return;
          tile.classList.remove("is-drop-before", "is-drop-after");
        });

        tile.addEventListener("drop", (event) => {
          event.preventDefault();
          const sourceId =
            state.desktop.dragAppId
            || (event.dataTransfer && event.dataTransfer.getData("text/plain"))
            || "";
          const rect = tile.getBoundingClientRect();
          const placeAfter = event.clientX - rect.left > rect.width / 2;
          state.desktop.dragAppId = "";
          clearDesktopDropIndicators();
          if (sourceId && sourceId !== appId) {
            moveDesktopAppRelative(sourceId, appId, placeAfter);
          }
        });

        tile.addEventListener("dragend", () => {
          state.desktop.dragAppId = "";
          clearDesktopDropIndicators();
        });
      }

      tile.append(topRow, bodyRow, actionsRow);
      frag.append(tile);
    });

    grid.replaceChildren(frag);
  }

  function renderBoardApps(data) {
    state.boardApps = data;
    syncDesktopOrderState(data);
    const groups = (data && data.groups) || {};
    const lists = {
      custom: Array.isArray(groups.custom) ? groups.custom : [],
      modelbest: Array.isArray(groups.modelbest) ? groups.modelbest : [],
      sipeed: Array.isArray(groups.sipeed) ? groups.sipeed : [],
    };

    const isSearching = Boolean(state.searchQuery);
    const filteredMap = {};
    for (const key of GROUPS) {
      filteredMap[key] = isSearching
        ? lists[key].filter((app) => matchesSearch(app, state.searchQuery))
        : lists[key];
      const countEl = els[`count-${key}`];
      const tabEl = els[`tab-${key}`];
      if (countEl) {
        countEl.textContent = String(filteredMap[key].length);
      }
      if (tabEl) {
        if (isSearching) {
          tabEl.title = `匹配 ${filteredMap[key].length} / 共 ${lists[key].length}`;
          tabEl.classList.toggle("is-dimmed", filteredMap[key].length === 0);
        } else {
          tabEl.removeAttribute("title");
          tabEl.classList.remove("is-dimmed");
        }
      }
    }

    // 跨组搜索自动跳转：仅在三分组下当前组 0 命中且其他组有命中时，自动切换到首个命中组
    if (isSearching && GROUPS.includes(state.activeGroup) && filteredMap[state.activeGroup].length === 0) {
      const firstHit = GROUPS.find((key) => filteredMap[key].length > 0);
      if (firstHit) {
        selectGroup(firstHit);
      }
    }

    const totalApps = lists.custom.length + lists.modelbest.length + lists.sipeed.length;
    const summaryEl = pickEl("apps-summary-badge", "apps-summary-chip");
    if (summaryEl) {
      if (data && data.online) {
        if (isSearching) {
          const hitTotal =
            filteredMap.custom.length + filteredMap.modelbest.length + filteredMap.sipeed.length;
          summaryEl.textContent = `匹配 ${hitTotal} / 共 ${totalApps} 个应用`;
        } else {
          summaryEl.textContent = `共 ${totalApps} 个应用 · 自建 ${lists.custom.length} 个`;
        }
      } else {
        summaryEl.textContent = "板端离线，无法读取应用列表";
      }
    }

    renderExternalProjects(Array.isArray(data && data.external_projects) ? data.external_projects : []);

    for (const key of GROUPS) {
      renderAppGroup(key, filteredMap[key], data);
    }
    renderDesktopOrderPanel(data);

    const currentFg =
      (state.boardStatus && state.boardStatus.health && state.boardStatus.health.foreground_app) ||
      (data && data.foreground_app) ||
      "";
    if (state.boardOnline && currentFg) {
      renderForegroundAppIcon(currentFg);
    }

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
      btn.addEventListener("click", () => handleDeployExternal(proj, btn));
      frag.append(btn);
    }

    bar.replaceChildren(frag);
    bar.hidden = bar.childElementCount === 0;
  }

  function renderAppGroup(groupKey, filtered, payload) {
    const grid = els[`grid-${groupKey}`];
    if (!grid) return;

    destroyGridLotties(grid);

    if (!payload || !payload.online) {
      const empty = document.createElement("div");
      empty.className = "empty-state";
      empty.textContent = "板端当前离线，待恢复连接后点击「刷新状态」即可加载应用列表。";
      grid.replaceChildren(empty);
      return;
    }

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
      card.dataset.appId = String(app.id || "");

      const head = document.createElement("div");
      head.className = "app-card-head";

      const headMain = document.createElement("div");
      headMain.className = "app-head-main";

      const iconSlot = createAppIconSlot(app, card, grid);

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

      headMain.append(iconSlot, nameBlock);
      head.append(headMain);

      // 视觉降噪：仅运行中卡片显示绿色「运行中」胶囊，移除非运行态冗余「已安装」胶囊
      if (isRunning) {
        const statusBadge = document.createElement("span");
        statusBadge.className = "pill pill-sm pill-ok";
        const dot = document.createElement("span");
        dot.className = "status-dot";
        dot.setAttribute("aria-hidden", "true");
        const label = document.createElement("span");
        label.textContent = "运行中";
        statusBadge.append(dot, label);
        head.append(statusBadge);
      }

      const metaRow = document.createElement("div");
      metaRow.className = "app-meta-row";

      const desktopIdx = toFiniteNumber(app.desktop_index);
      if (desktopIdx !== null && desktopIdx > 0) {
        const rankBadge = document.createElement("span");
        rankBadge.className =
          desktopIdx <= DESKTOP_FIRST_SCREEN_COUNT
            ? "desktop-rank-badge is-first-screen"
            : "desktop-rank-badge";
        rankBadge.textContent = `#${desktopIdx}`;
        rankBadge.title =
          desktopIdx <= DESKTOP_FIRST_SCREEN_COUNT
            ? `板端桌面第 ${desktopIdx} 位（首屏可见）`
            : `板端桌面第 ${desktopIdx} 位`;
        metaRow.append(rankBadge);
      }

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

      // 普通卡片启动按钮统一使用次级风格（hover 转青），主 CTA 留给部署按钮
      const launchBtn = document.createElement("button");
      launchBtn.type = "button";
      launchBtn.className = "btn btn-sm btn-secondary";
      launchBtn.textContent = isRunning ? "重新拉起" : "一键启动";
      launchBtn.disabled = state.busyAction || !state.boardOnline;
      launchBtn.dataset.action = "launch";
      launchBtn.addEventListener("click", () => handleLaunchApp(app, launchBtn));
      actions.append(launchBtn);

      if (isRemovable) {
        const removeBtn = document.createElement("button");
        removeBtn.type = "button";
        removeBtn.className = "btn btn-sm btn-danger-outline";
        removeBtn.textContent = "卸载";
        removeBtn.disabled = state.busyAction || !state.boardOnline;
        removeBtn.dataset.action = "remove";
        removeBtn.addEventListener("click", () => handleUninstallApp(app, removeBtn));
        actions.append(removeBtn);
      } else {
        const roMeta = document.createElement("span");
        roMeta.className = "readonly-meta";
        roMeta.textContent = "只读保护";
        actions.append(roMeta);
      }

      card.append(head, metaRow, desc, actions);
      frag.append(card);
    }

    grid.replaceChildren(frag);
  }

  function jumpToForegroundAppCard() {
    const fgId = getCurrentForegroundApp();
    if (!fgId || fgId === "launcher") {
      notify("info", "当前位于开发板系统桌面（launcher）", { log: false, durationMs: 2500 });
      return;
    }
    const groups = (state.boardApps && state.boardApps.groups) || {};
    let targetGroup = "";
    for (const key of GROUPS) {
      const list = Array.isArray(groups[key]) ? groups[key] : [];
      if (list.some((a) => a && a.id === fgId)) {
        targetGroup = key;
        break;
      }
    }
    if (!targetGroup) {
      notify("info", `未在应用列表中找到前台应用「${fgId}」`, { log: false, durationMs: 2800 });
      return;
    }

    // 若当前搜索词过滤掉了前台应用，自动清空搜索以便直达
    if (state.searchQuery) {
      const targetApp = groups[targetGroup].find((a) => a && a.id === fgId);
      if (targetApp && !matchesSearch(targetApp, state.searchQuery)) {
        clearSearch({ restoreGroup: false });
      }
    }

    selectGroup(targetGroup);
    const grid = els[`grid-${targetGroup}`];
    if (!grid) return;
    const cards = grid.querySelectorAll(".app-card");
    let matchedCard = null;
    for (const card of cards) {
      if (card.dataset.appId === fgId) {
        matchedCard = card;
        break;
      }
    }
    if (!matchedCard) return;

    matchedCard.scrollIntoView({
      behavior: prefersReducedMotion() ? "auto" : "smooth",
      block: "center",
    });
    matchedCard.classList.remove("is-focus-pulse");
    void matchedCard.offsetWidth;
    matchedCard.classList.add("is-focus-pulse");
    setTimeout(() => matchedCard.classList.remove("is-focus-pulse"), 1000);
  }

  function updateActionAvailability() {
    const online = state.boardOnline;
    const busy = state.busyAction;

    if (els["btn-refresh"]) els["btn-refresh"].disabled = busy;
    if (els["btn-reboot"]) els["btn-reboot"].disabled = busy || !online;
    if (els["btn-poweroff"]) els["btn-poweroff"].disabled = busy || !online;
    if (els["btn-deploy-deck"]) els["btn-deploy-deck"].disabled = busy || !online;

    const fgApp = getCurrentForegroundApp();
    const onLauncher = !fgApp || fgApp === "launcher";
    if (els["btn-stop-fg"]) els["btn-stop-fg"].disabled = busy || !online || onLauncher;
    if (els["btn-mirror-home"]) els["btn-mirror-home"].disabled = busy || !online || onLauncher;

    // 同步管控远程操控与截图按钮的离线/忙碌禁用态
    if (els["btn-func-short"]) {
      els["btn-func-short"].disabled = !online || state.mirror.funcBusy;
    }
    if (els["btn-func-long"]) {
      els["btn-func-long"].disabled = !online || state.mirror.funcBusy;
    }
    if (els["btn-mirror-snapshot"]) {
      els["btn-mirror-snapshot"].disabled = !online || state.mirror.snapshotBusy;
    }
    if (!online && state.mirror.funcLongPhase === "armed") {
      resetFuncLongArm();
    }

    const customApps =
      (state.boardApps && state.boardApps.groups && state.boardApps.groups.custom) || [];
    if (els["btn-cleanup-custom"]) {
      els["btn-cleanup-custom"].disabled = busy || !online || customApps.length === 0;
    }

    if (els["external-projects-bar"]) {
      for (const btn of els["external-projects-bar"].querySelectorAll("button")) {
        const avail = btn.dataset.available !== "false";
        btn.disabled = busy || !avail;
      }
    }

    for (const btn of document.querySelectorAll(".app-card button[data-action]")) {
      btn.disabled = busy || !online;
    }

    const hasDesktopApps = state.desktop.draftOrder.length > 0;
    const isSearching = Boolean(state.searchQuery);
    const canReorder = online && !busy && !isSearching && hasDesktopApps;
    if (els["btn-desktop-pin-custom"]) {
      els["btn-desktop-pin-custom"].disabled = !canReorder || customApps.length === 0;
    }
    if (els["btn-desktop-discard"]) {
      els["btn-desktop-discard"].disabled = busy || !state.desktop.dirty;
    }
    if (els["btn-desktop-reset"]) {
      els["btn-desktop-reset"].disabled = busy || !online || !hasDesktopApps;
    }
    if (els["btn-desktop-save"]) {
      els["btn-desktop-save"].disabled = busy || !online || !state.desktop.dirty || !hasDesktopApps;
    }
    if (els["btn-desktop-reapply"]) {
      els["btn-desktop-reapply"].disabled = busy || !online || state.desktop.savedOrder.length === 0;
    }
    for (const btn of document.querySelectorAll(".desktop-tile button[data-desktop-action]")) {
      const act = btn.dataset.desktopAction;
      if (act === "launch") {
        btn.disabled = busy || !online;
        continue;
      }
      if (!canReorder) {
        btn.disabled = true;
        continue;
      }
      const tile = btn.closest(".desktop-tile");
      const aid = tile ? tile.dataset.appId : "";
      const idx = state.desktop.draftOrder.indexOf(aid);
      if (act === "pin" || act === "prev") {
        btn.disabled = idx <= 0;
      } else if (act === "next") {
        btn.disabled = idx < 0 || idx >= state.desktop.draftOrder.length - 1;
      }
    }
  }

  function beginButtonBusy(btn, busyText) {
    if (!btn) return () => {};
    const savedNodes = Array.from(btn.childNodes).map((n) => n.cloneNode(true));
    btn.classList.add("is-busy");
    btn.setAttribute("aria-busy", "true");
    if (busyText) {
      btn.textContent = busyText;
    }
    return () => {
      btn.classList.remove("is-busy");
      btn.removeAttribute("aria-busy");
      if (busyText) {
        btn.replaceChildren(...savedNodes);
      }
    };
  }

  async function withBoardAction(label, fn, options = {}) {
    if (state.busyAction) return;
    const { triggerBtn = null, busyText = "" } = options;
    state.busyAction = true;
    const restoreBtn = beginButtonBusy(triggerBtn, busyText);
    updateActionAvailability();
    appendLog("info", `开始执行：${label}`);
    try {
      await fn();
    } catch (err) {
      notify("error", `${label}失败：${err.message || err}`);
    } finally {
      restoreBtn();
      state.busyAction = false;
      updateActionAvailability();
    }
  }

  /* ==================== 前台收敛轮询 & 应用↔投屏双向联动 ==================== */
  function showMirrorSwitchBanner(text) {
    if (els["mirror-switch-text"] && text) {
      els["mirror-switch-text"].textContent = text;
    }
    if (els["mirror-switch-banner"]) {
      els["mirror-switch-banner"].hidden = false;
    }
  }

  function hideMirrorSwitchBanner() {
    if (els["mirror-switch-banner"]) {
      els["mirror-switch-banner"].hidden = true;
    }
  }

  function cancelForegroundConvergence() {
    state.convergenceToken += 1;
    for (const tid of state.convergenceTimers) {
      clearTimeout(tid);
    }
    state.convergenceTimers = [];
  }

  function waitForForegroundConvergence(expectedAppId) {
    cancelForegroundConvergence();
    const token = state.convergenceToken;

    CONVERGENCE_DELAYS_MS.forEach((delayMs, idx) => {
      const tid = setTimeout(async () => {
        if (token !== state.convergenceToken) return;
        await refreshBoardStatus({ syncAppsOnChange: true });
        if (token !== state.convergenceToken) return;

        const currentFg = getCurrentForegroundApp();
        const matched =
          expectedAppId === "launcher"
            ? !currentFg || currentFg === "launcher"
            : currentFg === expectedAppId;

        if (matched) {
          cancelForegroundConvergence();
          if (state.mirror.lastServerState !== "switching") {
            hideMirrorSwitchBanner();
          }
          // 确保应用卡片高亮立即同步到已收敛的前台应用
          const appsFg = (state.boardApps && state.boardApps.foreground_app) || "";
          if (appsFg !== currentFg) {
            await refreshBoardApps();
          }
          return;
        }

        if (idx === CONVERGENCE_DELAYS_MS.length - 1 && state.mirror.lastServerState !== "switching") {
          hideMirrorSwitchBanner();
        }
      }, delayMs);
      state.convergenceTimers.push(tid);
    });
  }

  function pulseMirrorBezel() {
    const bezel = els["mirror-section"] && els["mirror-section"].querySelector(".mirror-bezel");
    if (!bezel) return;
    clearTimeout(state.mirror.focusPulseTimer);
    bezel.classList.remove("is-focus-pulse");
    void bezel.offsetWidth;
    bezel.classList.add("is-focus-pulse");
    state.mirror.focusPulseTimer = setTimeout(() => {
      bezel.classList.remove("is-focus-pulse");
      state.mirror.focusPulseTimer = null;
    }, 600);
  }

  function focusMirrorForAppSwitch(displayName, expectedAppId) {
    if (state.mirror.autoOpen) {
      if (!state.mirror.expanded) {
        setMirrorExpanded(true);
      }
      if (els["mirror-section"] && typeof els["mirror-section"].scrollIntoView === "function") {
        els["mirror-section"].scrollIntoView({
          behavior: prefersReducedMotion() ? "auto" : "smooth",
          block: "nearest",
        });
      }
      pulseMirrorBezel();
    }
    if (state.mirror.expanded) {
      showMirrorSwitchBanner(`正在切换至 ${displayName}…`);
    }
    waitForForegroundConvergence(expectedAppId);
  }

  /* 电源重启恢复探测（45s 内每 3s 查一次上线） */
  function stopRebootRecoveryProbe() {
    clearTimeout(state.rebootProbeTimer);
    state.rebootProbeTimer = null;
    state.rebootProbeStartedAt = 0;
    state.rebootSawOffline = false;
  }

  function startRebootRecoveryProbe() {
    stopRebootRecoveryProbe();
    state.rebootProbeStartedAt = Date.now();
    state.rebootSawOffline = false;

    const tick = async () => {
      const elapsed = Date.now() - state.rebootProbeStartedAt;
      if (elapsed > REBOOT_PROBE_DURATION_MS) {
        stopRebootRecoveryProbe();
        notify("info", "重启恢复探测已结束，如仍离线请稍后手动刷新状态", { durationMs: 4000 });
        return;
      }
      await refreshBoardStatus({ syncAppsOnChange: false });
      if (!state.boardOnline) {
        state.rebootSawOffline = true;
      } else if (state.rebootSawOffline || elapsed >= 8000) {
        stopRebootRecoveryProbe();
        await refreshBoardApps();
        notify("ok", "松果 CAM 已重启并重新上线");
        return;
      }
      state.rebootProbeTimer = setTimeout(tick, REBOOT_PROBE_INTERVAL_MS);
    };

    state.rebootProbeTimer = setTimeout(tick, REBOOT_PROBE_INTERVAL_MS);
  }

  /* 动作处理器 */
  async function handleLaunchApp(app, triggerBtn = null) {
    const displayName = app.name_zh || app.name || app.id;
    await withBoardAction(
      `启动应用 ${displayName}`,
      async () => {
        const res = await apiRequest(`/api/board/apps/${encodeURIComponent(app.id)}/launch`, {
          method: "POST",
        });
        notify("ok", res.message || `已启动 ${displayName}`);
        focusMirrorForAppSwitch(displayName, app.id);
        await refreshBoardAll();
      },
      { triggerBtn, busyText: "启动中…" },
    );
  }

  async function handleStopForeground(triggerBtn = null) {
    const btn = triggerBtn || els["btn-stop-fg"];
    await withBoardAction(
      "停止前台应用并回到桌面",
      async () => {
        const res = await apiRequest("/api/board/apps/stop", { method: "POST" });
        notify("ok", res.message || "已返回开发板桌面");
        focusMirrorForAppSwitch("开发板桌面", "launcher");
        await refreshBoardAll();
      },
      { triggerBtn: btn, busyText: "返回中…" },
    );
  }

  async function handleDeployPineaDeck(triggerBtn = null) {
    const btn = triggerBtn || els["btn-deploy-deck"];
    await withBoardAction(
      "部署并启动 Pinea Deck 副屏",
      async () => {
        const res = await apiRequest("/api/board/deploy/pinea_deck", {
          method: "POST",
          body: { launch: true },
          timeoutMs: 60000,
        });
        const detail = res.telemetry_url ? `（采集地址：${res.telemetry_url}）` : "";
        notify("ok", (res.message || "Pinea Deck 副屏部署并启动完成") + detail);
        focusMirrorForAppSwitch("Pinea Deck 副屏", "pinea_deck");
        await refreshBoardAll();
      },
      { triggerBtn: btn, busyText: "部署中…" },
    );
  }

  async function handleDeployExternal(project, triggerBtn = null) {
    const label = project.name || project.id;
    await withBoardAction(
      `部署外部项目 ${label}`,
      async () => {
        const res = await apiRequest(`/api/board/deploy/external/${encodeURIComponent(project.id)}`, {
          method: "POST",
          timeoutMs: 120000,
        });
        notify("ok", res.message || `外部项目 ${label} 部署完成`);
        await refreshBoardAll();
      },
      { triggerBtn, busyText: "部署中…" },
    );
  }

  async function handleUninstallApp(app, triggerBtn = null) {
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

    await withBoardAction(
      `卸载应用 ${displayName}`,
      async () => {
        const res = await apiRequest(`/api/board/apps/${encodeURIComponent(app.id)}`, {
          method: "DELETE",
        });
        notify("ok", res.message || `已卸载 ${displayName}`);
        await refreshBoardAll();
      },
      { triggerBtn, busyText: "卸载中…" },
    );
  }

  async function handleCleanupCustom(triggerBtn = null) {
    const btn = triggerBtn || els["btn-cleanup-custom"];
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

    await withBoardAction(
      "归还前一键清理自建应用",
      async () => {
        const res = await apiRequest("/api/board/cleanup", { method: "POST" });
        const removed = Array.isArray(res.removed) ? res.removed.length : 0;
        notify("ok", res.message || `已清理 ${removed} 个自建应用`);
        await refreshBoardAll();
      },
      { triggerBtn: btn, busyText: "清理中…" },
    );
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
    const triggerBtn = isReboot ? els["btn-reboot"] : els["btn-poweroff"];
    await withBoardAction(
      label,
      async () => {
        const res = await apiRequest(`/api/board/power/${encodeURIComponent(action)}`, {
          method: "POST",
        });
        if (!isReboot) {
          stopRebootRecoveryProbe();
          if (state.mirror.expanded) {
            setMirrorExpanded(false);
          }
          notify("ok", res.message || "已发送软关机指令，已断开远程屏幕，请勿立即硬断电");
          setTimeout(() => {
            refreshBoardStatus({ syncAppsOnChange: true });
          }, 2500);
        } else {
          if (state.mirror.expanded) {
            disconnectMirror("开发板正在重启，待恢复上线后可重新连接", { markSleeping: false });
          }
          notify("ok", res.message || "已发送安全重启指令，正在后台监测上线恢复（最长 45s）");
          startRebootRecoveryProbe();
        }
      },
      { triggerBtn, busyText: isReboot ? "重启中…" : "关机中…" },
    );
  }

  async function handleSaveDesktopOrder(triggerBtn = null, overrideOrder = null) {
    const targetOrder = Array.isArray(overrideOrder) && overrideOrder.length > 0
      ? overrideOrder
      : state.desktop.draftOrder;
    if (!targetOrder || targetOrder.length === 0) return;

    const btn = triggerBtn || els["btn-desktop-save"];
    const label = overrideOrder ? "恢复已保存的板端桌面顺序" : "同步板端桌面图标顺序";
    await withBoardAction(
      label,
      async () => {
        const res = await apiRequest("/api/board/apps/order", {
          method: "POST",
          body: { order: targetOrder, reload_launcher: true },
          timeoutMs: 25000,
        });
        state.desktop.dirty = false;
        if (Array.isArray(res.order) && res.order.length > 0) {
          state.desktop.boardOrder = [...res.order];
          state.desktop.draftOrder = [...res.order];
        }
        notify("ok", res.message || "板端桌面图标顺序已同步");
        if (res.launcher_reloaded && state.mirror.expanded) {
          showMirrorSwitchBanner("板端桌面顺序已更新，正在重载桌面…");
          waitForForegroundConvergence("launcher");
        }
        await refreshBoardAll();
      },
      { triggerBtn: btn, busyText: "同步中…" },
    );
  }

  async function handleResetDesktopOrder(triggerBtn = null) {
    const confirmed = await requestConfirmation({
      badge: "恢复默认顺序",
      badgeTone: "warn",
      title: "恢复板端默认桌面图标顺序？",
      message: "将调用板端系统脚本重新生成默认图标顺序，并清除本地保存的自定义排序记忆。",
      detail: "此操作仅调整图标排列顺序，不会卸载或修改任何应用数据。",
      confirmLabel: "确认恢复默认",
      confirmTone: "warn",
    });
    if (!confirmed) return;

    const btn = triggerBtn || els["btn-desktop-reset"];
    await withBoardAction(
      "恢复板端默认图标顺序",
      async () => {
        const res = await apiRequest("/api/board/apps/order/reset", {
          method: "POST",
          body: { reload_launcher: true },
          timeoutMs: 25000,
        });
        state.desktop.dirty = false;
        state.desktop.orderDrifted = false;
        state.desktop.savedOrder = [];
        notify("ok", res.message || "已恢复板端默认图标顺序");
        if (res.launcher_reloaded && state.mirror.expanded) {
          showMirrorSwitchBanner("正在恢复并重载板端桌面…");
          waitForForegroundConvergence("launcher");
        }
        await refreshBoardAll();
      },
      { triggerBtn: btn, busyText: "恢复中…" },
    );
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
      (state.boardStatus && state.boardStatus.health && state.boardStatus.health.foreground_app)
      || "";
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

  /* 分组标签页与跨组搜索 */
  function selectGroup(groupKey, options = {}) {
    const { focusTab = false } = options;
    if (!ALL_TABS.includes(groupKey)) return;
    state.activeGroup = groupKey;

    if (els["app-tablist"]) {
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
    }

    for (const key of ALL_TABS) {
      const panel = els[`panel-${key}`];
      if (panel) {
        panel.hidden = key !== groupKey;
      }
    }
    pauseAllCardLotties();
  }

  function clearSearch(options = {}) {
    const { restoreGroup = true, focusInput = false } = options;
    if (els["app-search-input"]) {
      els["app-search-input"].value = "";
    }
    state.searchQuery = "";
    if (els["btn-search-clear"]) {
      els["btn-search-clear"].hidden = true;
    }
    if (restoreGroup && state.preSearchGroup) {
      const prev = state.preSearchGroup;
      state.preSearchGroup = null;
      selectGroup(prev);
    } else {
      state.preSearchGroup = null;
    }
    if (state.boardApps) {
      renderBoardApps(state.boardApps);
    }
    if (focusInput && els["app-search-input"]) {
      els["app-search-input"].focus();
    }
  }

  function setupTabs() {
    const tablist = els["app-tablist"];
    if (!tablist) return;
    const tabs = Array.from(tablist.querySelectorAll('[role="tab"]'));

    for (const tab of tabs) {
      tab.addEventListener("click", () => {
        if (!state.searchQuery) {
          state.preSearchGroup = null;
        }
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

  /* ==================== 画布触控微交互叠层（#mirror-fx-canvas） ==================== */
  function getPineaDeckHotspotHint(x, y) {
    if (getCurrentForegroundApp() !== "pinea_deck") return "";
    if (y < 48 && x < 588) return "顶栏切视图";
    if (x >= 588 && y < 48) return "设置齿轮";
    if (x >= 10 && x <= 314 && y >= 270 && y <= 468) return "切换网卡";
    return "";
  }

  function updateCoordHud(prefix, x, y) {
    const coordEl = pickEl("mirror-coord-text", "mirror-pointer-pos");
    if (!coordEl) return;
    if (x === null || y === null) {
      coordEl.textContent = prefix;
      return;
    }
    const hotspot = getPineaDeckHotspotHint(x, y);
    coordEl.textContent = hotspot
      ? `${prefix} ${x}, ${y} · ${hotspot}`
      : `${prefix} ${x}, ${y}`;
  }

  function clearFxCanvas() {
    const fxCanvas = els["mirror-fx-canvas"];
    if (!fxCanvas) return;
    const ctx = fxCanvas.getContext("2d");
    if (ctx) {
      ctx.clearRect(0, 0, fxCanvas.width, fxCanvas.height);
    }
  }

  function stopFxLoop() {
    if (state.fx.rafId) {
      cancelAnimationFrame(state.fx.rafId);
      state.fx.rafId = 0;
    }
    state.fx.pointerDown = false;
    state.fx.ripples = [];
    state.fx.trail = [];
    state.fx.fadeOutStartTs = 0;
    clearFxCanvas();
  }

  function renderFxFrame(now) {
    const fxCanvas = els["mirror-fx-canvas"];
    if (!fxCanvas) {
      state.fx.rafId = 0;
      return;
    }
    const ctx = fxCanvas.getContext("2d");
    if (!ctx) {
      state.fx.rafId = 0;
      return;
    }

    ctx.clearRect(0, 0, fxCanvas.width, fxCanvas.height);
    const fx = state.fx;
    const reduced = prefersReducedMotion();

    if (reduced) {
      if (fx.pointerDown) {
        const heldMs = now - fx.downTs;
        const isLong = heldMs >= FX_LONG_PRESS_MS;
        ctx.beginPath();
        ctx.arc(fx.x, fx.y, isLong ? 12 : 8, 0, Math.PI * 2);
        ctx.fillStyle = isLong ? "rgba(251, 191, 36, 0.38)" : "rgba(56, 189, 248, 0.38)";
        ctx.fill();
        ctx.lineWidth = 2;
        ctx.strokeStyle = isLong ? "#FBBF24" : "#38BDF8";
        ctx.stroke();
        fx.rafId = requestAnimationFrame(renderFxFrame);
      } else {
        fx.rafId = 0;
      }
      return;
    }

    let fadeFactor = 1;
    if (!fx.pointerDown && fx.fadeOutStartTs > 0) {
      const elapsed = now - fx.fadeOutStartTs;
      if (elapsed >= FX_FADE_OUT_MS) {
        fx.trail = [];
        fx.fadeOutStartTs = 0;
        fadeFactor = 0;
      } else {
        fadeFactor = 1 - elapsed / FX_FADE_OUT_MS;
      }
    }

    // 拖拽 18 点渐隐轨迹
    if (fx.trail.length >= 2 && fadeFactor > 0) {
      ctx.lineCap = "round";
      ctx.lineJoin = "round";
      for (let i = 1; i < fx.trail.length; i += 1) {
        const p0 = fx.trail[i - 1];
        const p1 = fx.trail[i];
        const ageAlpha = Math.max(0, 1 - (now - p1.ts) / 420);
        const posRatio = i / fx.trail.length;
        const alpha = ageAlpha * posRatio * 0.72 * fadeFactor;
        if (alpha <= 0.02) continue;
        ctx.beginPath();
        ctx.moveTo(p0.x, p0.y);
        ctx.lineTo(p1.x, p1.y);
        ctx.lineWidth = 2 + posRatio * 3.5;
        ctx.strokeStyle = `rgba(56, 189, 248, ${alpha.toFixed(3)})`;
        ctx.stroke();
      }
    }

    // 点击青色扩散涟漪
    const nextRipples = [];
    for (const r of fx.ripples) {
      const progress = (now - r.startTs) / r.durationMs;
      if (progress >= 1) continue;
      nextRipples.push(r);
      const radius = 8 + progress * 34;
      const alpha = (1 - progress) * 0.78;
      ctx.beginPath();
      ctx.arc(r.x, r.y, radius, 0, Math.PI * 2);
      ctx.lineWidth = 2.2 * (1 - progress * 0.4);
      ctx.strokeStyle = `rgba(56, 189, 248, ${alpha.toFixed(3)})`;
      ctx.stroke();
    }
    fx.ripples = nextRipples;

    // 按住中心点与 >350ms 琥珀色长按光环
    if (fx.pointerDown || (fx.fadeOutStartTs > 0 && fadeFactor > 0)) {
      const heldMs = now - fx.downTs;
      const isLong = fx.pointerDown && heldMs >= FX_LONG_PRESS_MS;
      const baseAlpha = fx.pointerDown ? 1 : fadeFactor;

      if (isLong) {
        const pulse = 0.5 + 0.5 * Math.sin((heldMs - FX_LONG_PRESS_MS) / 140);
        ctx.beginPath();
        ctx.arc(fx.x, fx.y, 20 + pulse * 5, 0, Math.PI * 2);
        ctx.lineWidth = 2.5;
        ctx.strokeStyle = `rgba(251, 191, 36, ${(0.88 * baseAlpha).toFixed(3)})`;
        ctx.stroke();

        ctx.beginPath();
        ctx.arc(fx.x, fx.y, 12, 0, Math.PI * 2);
        ctx.fillStyle = `rgba(251, 191, 36, ${(0.24 * baseAlpha).toFixed(3)})`;
        ctx.fill();
      }

      ctx.beginPath();
      ctx.arc(fx.x, fx.y, 6, 0, Math.PI * 2);
      ctx.fillStyle = isLong
        ? `rgba(251, 191, 36, ${(0.95 * baseAlpha).toFixed(3)})`
        : `rgba(56, 189, 248, ${(0.92 * baseAlpha).toFixed(3)})`;
      ctx.fill();
    }

    const stillActive =
      fx.pointerDown || fx.ripples.length > 0 || (fx.fadeOutStartTs > 0 && fadeFactor > 0);
    if (stillActive) {
      fx.rafId = requestAnimationFrame(renderFxFrame);
    } else {
      fx.rafId = 0;
      ctx.clearRect(0, 0, fxCanvas.width, fxCanvas.height);
    }
  }

  function ensureFxLoop() {
    if (!state.fx.rafId && els["mirror-fx-canvas"]) {
      state.fx.rafId = requestAnimationFrame(renderFxFrame);
    }
  }

  function fxPointerDown(x, y) {
    const now = performance.now();
    state.fx.pointerDown = true;
    state.fx.downTs = now;
    state.fx.fadeOutStartTs = 0;
    state.fx.x = x;
    state.fx.y = y;
    state.fx.trail = [{ x, y, ts: now }];
    if (!prefersReducedMotion()) {
      state.fx.ripples.push({ x, y, startTs: now, durationMs: 420 });
    }
    ensureFxLoop();
  }

  function fxPointerMove(x, y) {
    if (!state.fx.pointerDown) return;
    const now = performance.now();
    state.fx.x = x;
    state.fx.y = y;
    state.fx.trail.push({ x, y, ts: now });
    if (state.fx.trail.length > FX_MAX_TRAIL_POINTS) {
      state.fx.trail.shift();
    }
    ensureFxLoop();
  }

  function fxPointerUp() {
    if (!state.fx.pointerDown) return;
    state.fx.pointerDown = false;
    state.fx.fadeOutStartTs = prefersReducedMotion() ? 0 : performance.now();
    ensureFxLoop();
  }

  /* ==================== 远程实时屏幕与浏览器触控 ==================== */
  function setMirrorPill(tone, text) {
    const pill = els["mirror-state-pill"];
    if (!pill) return;
    pill.className = `pill pill-sm ${tone}`;
    pill.textContent = text;
  }

  function setMirrorLiveDot(mode) {
    const dot = els["mirror-live-dot"];
    if (!dot) return;
    dot.className = `live-dot ${mode}`;
  }

  function setMirrorStatsText(text) {
    const metaChip = pickEl("mirror-meta-chip", "mirror-metrics-chip");
    if (metaChip) metaChip.textContent = text;
    if (els["mirror-hud-stats"]) els["mirror-hud-stats"].textContent = text;
  }

  function showMirrorOverlay(text, showReconnectBtn = false) {
    if (els["mirror-overlay"]) els["mirror-overlay"].hidden = false;
    if (els["mirror-overlay-text"]) els["mirror-overlay-text"].textContent = text;
    const retryBtn = pickEl("btn-mirror-reconnect-overlay", "btn-mirror-resume");
    if (retryBtn) retryBtn.hidden = !showReconnectBtn;
  }

  function hideMirrorOverlay() {
    if (els["mirror-overlay"]) els["mirror-overlay"].hidden = true;
  }

  function getMirrorPresetButtons() {
    const newBtns = document.querySelectorAll("button[data-mirror-fps][data-mirror-quality]");
    if (newBtns.length > 0) return Array.from(newBtns);
    const group = els["mirror-preset-group"];
    if (group) return Array.from(group.querySelectorAll(".mirror-preset-btn"));
    return [];
  }

  function readPresetButtonValues(btn) {
    const fps = Number(btn.dataset.mirrorFps ?? btn.dataset.fps);
    const quality = Number(btn.dataset.mirrorQuality ?? btn.dataset.quality);
    return { fps, quality };
  }

  function updateMirrorPresetButtons() {
    for (const btn of getMirrorPresetButtons()) {
      const { fps, quality } = readPresetButtonValues(btn);
      const active = fps === state.mirror.fps && quality === state.mirror.quality;
      btn.classList.toggle("is-active", active);
      btn.setAttribute("aria-pressed", active ? "true" : "false");
    }
  }

  function updateMirrorZoomUI() {
    const zoomed = state.mirror.zoom === 1.5;
    if (els["command-deck"]) {
      els["command-deck"].classList.toggle("is-mirror-zoomed", zoomed);
    }
    const btn1x = els["btn-mirror-zoom-1x"];
    const btn15x = els["btn-mirror-zoom-15x"];
    if (btn1x) {
      btn1x.setAttribute("aria-pressed", !zoomed ? "true" : "false");
      btn1x.classList.toggle("is-active", !zoomed);
    }
    if (btn15x) {
      btn15x.setAttribute("aria-pressed", zoomed ? "true" : "false");
      btn15x.classList.toggle("is-active", zoomed);
    }
  }

  function isMirrorFullscreen() {
    const wrap = els["mirror-stage-wrap"];
    if (!wrap) return false;
    return (
      document.fullscreenElement === wrap
      || wrap.classList.contains("is-fullscreen-fallback")
    );
  }

  function syncFullscreenButtonState() {
    const btn = els["btn-mirror-fullscreen"];
    if (!btn) return;
    const active = isMirrorFullscreen();
    btn.setAttribute("aria-pressed", active ? "true" : "false");
    btn.classList.toggle("is-active", active);
    btn.textContent = active ? "退出全屏" : "全屏";
  }

  async function exitMirrorFullscreen() {
    const wrap = els["mirror-stage-wrap"];
    if (!wrap) return;
    if (document.fullscreenElement === wrap && typeof document.exitFullscreen === "function") {
      try {
        await document.exitFullscreen();
      } catch {
        // 忽略退出异常
      }
    }
    wrap.classList.remove("is-fullscreen-fallback");
    syncFullscreenButtonState();
  }

  async function toggleMirrorFullscreen() {
    const wrap = els["mirror-stage-wrap"];
    if (!wrap) return;
    if (isMirrorFullscreen()) {
      await exitMirrorFullscreen();
      return;
    }
    if (typeof wrap.requestFullscreen === "function") {
      try {
        await wrap.requestFullscreen();
        syncFullscreenButtonState();
        return;
      } catch {
        // 回退至 CSS 全屏沉浸态
      }
    }
    wrap.classList.add("is-fullscreen-fallback");
    syncFullscreenButtonState();
  }

  function buildMirrorWsUrl() {
    const proto = window.location.protocol === "https:" ? "wss:" : "ws:";
    return `${proto}//${window.location.host}/api/board/mirror/ws`;
  }

  function sendMirrorWsJson(payload) {
    const ws = state.mirror.ws;
    if (!ws || ws.readyState !== 1) return false;
    try {
      ws.send(JSON.stringify(payload));
      return true;
    } catch {
      return false;
    }
  }

  async function drawMirrorBlob(blob, activeWs) {
    const canvas = els["mirror-canvas"];
    if (!canvas) return;
    if (state.mirror.ws !== activeWs || !state.mirror.connected) return;

    state.mirror.lastBlob = blob;
    if (state.mirror.rendering) {
      state.mirror.pendingBlob = blob;
      return;
    }
    state.mirror.rendering = true;
    try {
      const ctx = canvas.getContext("2d");
      if (!ctx) return;
      if (typeof createImageBitmap === "function") {
        const bitmap = await createImageBitmap(blob);
        try {
          // 断连竞态防线：异步解码完成后再次校验当前连接仍然有效
          if (state.mirror.ws !== activeWs || !state.mirror.connected) return;
          ctx.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
        } finally {
          if (typeof bitmap.close === "function") bitmap.close();
        }
      }
      if (state.mirror.ws === activeWs && state.mirror.connected) {
        hideMirrorOverlay();
      }
    } catch {
      // 忽略偶发损坏帧，等待下一帧覆盖
    } finally {
      state.mirror.rendering = false;
      if (state.mirror.pendingBlob && state.mirror.ws === activeWs && state.mirror.connected) {
        const nextBlob = state.mirror.pendingBlob;
        state.mirror.pendingBlob = null;
        void drawMirrorBlob(nextBlob, activeWs);
      } else {
        state.mirror.pendingBlob = null;
      }
    }
  }

  function handleMirrorStatusMessage(msg) {
    const prevState = state.mirror.lastServerState;
    const st = String(msg.state || "idle");
    state.mirror.lastServerState = st;

    const fps = toFiniteNumber(msg.fps) ?? 0;
    const kbps = toFiniteNumber(msg.kbps) ?? 0;
    const viewers = toFiniteNumber(msg.viewers) ?? 0;
    const osdActive = Boolean(msg.osd_active);
    const text = String(msg.message || "");

    // 多标签档位双向同步
    const serverFps = toFiniteNumber(msg.target_fps);
    const serverQuality = toFiniteNumber(msg.quality);
    if (
      serverFps !== null
      && serverQuality !== null
      && (serverFps !== state.mirror.fps || serverQuality !== state.mirror.quality)
    ) {
      state.mirror.fps = serverFps;
      state.mirror.quality = serverQuality;
      updateMirrorPresetButtons();
      saveMirrorPreset(serverFps, serverQuality);
    }
    const targetFps = serverFps ?? state.mirror.fps;

    const hintEl = pickEl("mirror-hint", "mirror-status-msg");
    if (hintEl && text) {
      hintEl.textContent = text;
    }
    const osdEl = pickEl("mirror-osd-badge", "mirror-osd-tag");
    if (osdEl) {
      osdEl.textContent = osdActive ? "OSD 层：已叠加" : "OSD 层：未激活";
    }
    const viewersEl = pickEl("mirror-viewers-badge", "mirror-viewers-tag");
    if (viewersEl) {
      viewersEl.textContent = `观看端：${viewers}`;
    }

    if (st === "streaming") {
      const staticIdle = Boolean(msg.static_idle) || (fps === 0 && kbps === 0);
      if (staticIdle) {
        setMirrorPill("pill-cyan", "已连接 · 静止省流");
        setMirrorLiveDot("dot-cyan");
        setMirrorStatsText(`静止省流 · 0 KB/s · ${targetFps}fps 档`);
      } else {
        setMirrorPill("pill-ok", "投屏中");
        setMirrorLiveDot("dot-ok");
        setMirrorStatsText(`${fps.toFixed(1)} FPS · ${kbps.toFixed(0)} KB/s · ${targetFps}fps 档`);
      }
      if (state.mirror.lastBlob) {
        hideMirrorOverlay();
      }
      if (prevState === "switching") {
        hideMirrorSwitchBanner();
        // 反向联动：投屏侦测到应用切换完成后防抖 600ms 刷新前台状态与应用高亮
        clearTimeout(state.mirror.switchSyncTimer);
        state.mirror.switchSyncTimer = setTimeout(() => {
          state.mirror.switchSyncTimer = null;
          if (!state.busyAction) {
            void refreshBoardStatus({ syncAppsOnChange: true });
          }
        }, 600);
      }
    } else if (st === "switching") {
      setMirrorPill("pill-warn", "切换中");
      setMirrorLiveDot("dot-warn");
      setMirrorStatsText("板端应用切换中…");
      // 保留最后一帧画面不黑屏遮罩，仅顶部浮现非阻塞切换横幅
      showMirrorSwitchBanner(text || "板端应用切换中…");
    } else if (st === "connecting" || st === "reconnecting") {
      setMirrorPill("pill-warn", st === "connecting" ? "连接中" : "重连中");
      setMirrorLiveDot("dot-warn");
      showMirrorOverlay(text || "正在连接松果 CAM 屏幕流…", false);
    } else if (st === "error") {
      setMirrorPill("pill-danger", "连接异常");
      setMirrorLiveDot("dot-danger");
      showMirrorOverlay(text || "投屏连接异常，请检查板端状态", true);
    }
  }

  function clearMirrorReconnectTimer() {
    clearTimeout(state.mirror.reconnectTimer);
    state.mirror.reconnectTimer = null;
  }

  function disconnectMirror(reasonText = "已关闭", { markSleeping = false, manual = true } = {}) {
    clearTimeout(state.mirror.hiddenTimer);
    state.mirror.hiddenTimer = null;
    clearMirrorReconnectTimer();
    clearTimeout(state.mirror.switchSyncTimer);
    state.mirror.switchSyncTimer = null;
    stopFxLoop();

    if (state.mirror.pointerActive) {
      sendMirrorWsJson({ type: "touch", action: "up" });
      state.mirror.pointerActive = false;
      state.mirror.pointerId = null;
    }

    state.mirror.manualDisconnect = manual;
    const ws = state.mirror.ws;
    state.mirror.ws = null;
    state.mirror.connected = false;
    state.mirror.sleeping = markSleeping;
    state.mirror.lastServerState = "idle";
    state.mirror.pendingBlob = null;
    hideMirrorSwitchBanner();

    if (ws) {
      try {
        ws.onopen = null;
        ws.onmessage = null;
        ws.onerror = null;
        ws.onclose = null;
        ws.close();
      } catch {
        // 忽略关闭阶段异常
      }
    }

    const viewersEl = pickEl("mirror-viewers-badge", "mirror-viewers-tag");
    if (markSleeping) {
      setMirrorPill("pill-warn", "已休眠");
      setMirrorLiveDot("dot-warn");
      setMirrorStatsText("后台已休眠 · 0% 板端开销");
      showMirrorOverlay(reasonText || "标签页切到后台已自动休眠，切回前台自动唤醒", true);
    } else {
      setMirrorPill("pill-muted", "已关闭");
      setMirrorLiveDot("dot-muted");
      setMirrorStatsText("按需开启 · 零常驻开销");
      if (viewersEl) viewersEl.textContent = "观看端：0";
      showMirrorOverlay(reasonText || "远程屏幕已断开", true);
    }
  }

  function connectMirror({ isRetry = false } = {}) {
    if (!state.mirror.expanded) return;
    if (!isRetry) {
      state.mirror.reconnectAttempts = 0;
    }
    disconnectMirror("正在建立投屏连接…", { markSleeping: false, manual: false });
    // 清空历史帧缓存，避免重连首帧到达前截图下载过期旧帧
    state.mirror.lastBlob = null;
    state.mirror.pendingBlob = null;
    state.mirror.sleeping = false;
    state.mirror.manualDisconnect = false;

    setMirrorPill("pill-warn", isRetry ? "重连中" : "连接中");
    setMirrorLiveDot("dot-warn");
    showMirrorOverlay(
      isRetry
        ? `正在自动重连松果 CAM 屏幕流（第 ${state.mirror.reconnectAttempts}/${MIRROR_RECONNECT_DELAYS_MS.length} 次）…`
        : "正在通过本机 SSH 拉起板端屏幕流…",
      false,
    );

    let ws;
    try {
      ws = new WebSocket(buildMirrorWsUrl());
    } catch (err) {
      setMirrorPill("pill-danger", "连接失败");
      setMirrorLiveDot("dot-danger");
      showMirrorOverlay(`无法创建 WebSocket：${err.message || err}`, true);
      return;
    }

    ws.binaryType = "blob";
    state.mirror.ws = ws;

    ws.onopen = () => {
      if (state.mirror.ws !== ws) return;
      state.mirror.connected = true;
      state.mirror.reconnectAttempts = 0;
      clearMirrorReconnectTimer();
      sendMirrorWsJson({
        type: "config",
        fps: state.mirror.fps,
        quality: state.mirror.quality,
      });
      appendLog("info", `已建立松果 CAM 远程屏幕流（${state.mirror.fps}fps / Q${state.mirror.quality}）`);
    };

    ws.onmessage = (event) => {
      if (state.mirror.ws !== ws) return;
      if (event.data instanceof Blob) {
        void drawMirrorBlob(event.data, ws);
        return;
      }
      if (typeof event.data === "string") {
        try {
          const msg = JSON.parse(event.data);
          if (msg.type === "status") {
            handleMirrorStatusMessage(msg);
          } else if (msg.type === "error" && msg.message) {
            notify("error", msg.message);
          }
        } catch {
          // 忽略非 JSON 消息
        }
      }
    };

    ws.onerror = () => {
      if (state.mirror.ws !== ws) return;
      setMirrorPill("pill-danger", "连接异常");
      setMirrorLiveDot("dot-danger");
    };

    ws.onclose = (event) => {
      if (state.mirror.ws !== ws) return;
      state.mirror.ws = null;
      state.mirror.connected = false;
      state.mirror.pointerActive = false;
      state.mirror.pointerId = null;
      state.mirror.pendingBlob = null;
      stopFxLoop();

      if (!state.mirror.expanded || state.mirror.sleeping || state.mirror.manualDisconnect) return;

      if (event.code === 1013) {
        setMirrorPill("pill-warn", "观众已满");
        setMirrorLiveDot("dot-warn");
        showMirrorOverlay("远程屏幕观看人数已达上限，请关闭多余标签页后重试", true);
        return;
      }
      if (event.code === 1008) {
        setMirrorPill("pill-danger", "校验拒绝");
        setMirrorLiveDot("dot-danger");
        showMirrorOverlay("安全校验未通过，请通过本机回环地址访问工作台", true);
        return;
      }

      if (state.mirror.reconnectAttempts < MIRROR_RECONNECT_DELAYS_MS.length) {
        const delayMs = MIRROR_RECONNECT_DELAYS_MS[state.mirror.reconnectAttempts];
        state.mirror.reconnectAttempts += 1;
        setMirrorPill("pill-warn", "等待重连");
        setMirrorLiveDot("dot-warn");
        showMirrorOverlay(
          `投屏通道已断开，${Math.round(delayMs / 1000)}s 后自动重连（第 ${state.mirror.reconnectAttempts}/${MIRROR_RECONNECT_DELAYS_MS.length} 次）…`,
          true,
        );
        clearMirrorReconnectTimer();
        state.mirror.reconnectTimer = setTimeout(() => {
          state.mirror.reconnectTimer = null;
          if (state.mirror.expanded && !state.mirror.sleeping && !state.mirror.manualDisconnect) {
            connectMirror({ isRetry: true });
          }
        }, delayMs);
        return;
      }

      setMirrorPill("pill-danger", "已断开");
      setMirrorLiveDot("dot-danger");
      showMirrorOverlay("多次自动重连未成功，请确认松果 CAM 在线后点击重连", true);
    };
  }

  function setMirrorExpanded(expanded) {
    state.mirror.expanded = expanded;
    if (els["mirror-panel-body"]) els["mirror-panel-body"].hidden = !expanded;
    if (els["command-deck"]) {
      els["command-deck"].classList.toggle("is-mirror-open", expanded);
    }
    if (els["btn-mirror-toggle"]) {
      els["btn-mirror-toggle"].setAttribute("aria-expanded", expanded ? "true" : "false");
      els["btn-mirror-toggle"].textContent = expanded ? "收起远程屏幕" : "展开远程屏幕";
    }
    if (expanded) {
      updateMirrorPresetButtons();
      updateMirrorZoomUI();
      connectMirror();
    } else {
      if (isMirrorFullscreen()) {
        void exitMirrorFullscreen();
      }
      resetFuncLongArm();
      disconnectMirror("已收起远程屏幕", { markSleeping: false, manual: true });
    }
  }

  function canvasEventToLogicalCoords(event) {
    const canvas = els["mirror-canvas"];
    const rect = canvas.getBoundingClientRect();
    if (!rect.width || !rect.height) return { x: 0, y: 0 };
    const x = Math.max(0, Math.min(639, Math.floor(((event.clientX - rect.left) / rect.width) * 640)));
    const y = Math.max(0, Math.min(479, Math.floor(((event.clientY - rect.top) / rect.height) * 480)));
    return { x, y };
  }

  function triggerBlobDownload(blob) {
    const now = new Date();
    const pad = (n) => String(n).padStart(2, "0");
    const stamp =
      `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}`
      + `-${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
    const url = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.href = url;
    link.download = `pinea-screen-${stamp}.jpg`;
    document.body.append(link);
    link.click();
    link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  async function handleMirrorSnapshot() {
    if (!state.boardOnline || state.mirror.snapshotBusy) return;
    if (state.mirror.connected && state.mirror.lastBlob) {
      triggerBlobDownload(state.mirror.lastBlob);
      notify("ok", "已保存当前实时屏幕截图");
      return;
    }
    const btn = els["btn-mirror-snapshot"];
    state.mirror.snapshotBusy = true;
    const restoreBtn = beginButtonBusy(btn, "截图中…");
    updateActionAvailability();
    try {
      const resp = await fetch("/api/board/mirror/snapshot?quality=80", {
        headers: { Accept: "image/jpeg" },
      });
      if (!resp.ok) {
        let detail = `HTTP ${resp.status}`;
        try {
          const data = await resp.json();
          if (data && data.detail) detail = data.detail;
        } catch {
          // 忽略非 JSON 错误体
        }
        throw new Error(detail);
      }
      const blob = await resp.blob();
      triggerBlobDownload(blob);
      notify("ok", "已抓取并保存板端屏幕截图");
    } catch (err) {
      notify("error", `截屏失败：${err.message || err}`);
    } finally {
      restoreBtn();
      state.mirror.snapshotBusy = false;
      updateActionAvailability();
    }
  }

  /* ==================== Func 按键：短按 + 长按两段确认与 2.1s 进度条 ==================== */
  function setFuncLongLabel(text, kbdText = "") {
    const btn = els["btn-func-long"];
    if (!btn) return;
    const labelSpan = document.createElement("span");
    labelSpan.textContent = text;
    if (kbdText) {
      const kbd = document.createElement("kbd");
      kbd.textContent = kbdText;
      btn.replaceChildren(labelSpan, kbd);
    } else {
      btn.replaceChildren(labelSpan);
    }
  }

  function resetFuncLongArm() {
    clearTimeout(state.mirror.funcArmTimer);
    clearInterval(state.mirror.funcArmTickTimer);
    state.mirror.funcArmTimer = null;
    state.mirror.funcArmTickTimer = null;
    state.mirror.funcArmEndsAt = 0;

    if (state.mirror.funcLongPhase === "armed") {
      state.mirror.funcLongPhase = "idle";
      const btn = els["btn-func-long"];
      if (btn) {
        btn.classList.remove("is-armed");
        setFuncLongLabel("Func 长按退出", "⇧F");
      }
    }
  }

  function armFuncLong() {
    const btn = els["btn-func-long"];
    if (!btn || !state.boardOnline || state.mirror.funcBusy) return;
    resetFuncLongArm();

    state.mirror.funcLongPhase = "armed";
    state.mirror.funcArmEndsAt = Date.now() + FUNC_ARM_TIMEOUT_MS;
    btn.classList.add("is-armed");

    const updateCountdown = () => {
      const remMs = Math.max(0, state.mirror.funcArmEndsAt - Date.now());
      const sec = Math.max(1, Math.ceil(remMs / 1000));
      setFuncLongLabel(`再次点击确认退出 (${sec}s)`);
    };
    updateCountdown();
    announce("已进入 Func 长按确认态，3.5 秒内再次点击确认退出当前应用");

    state.mirror.funcArmTickTimer = setInterval(updateCountdown, 250);
    state.mirror.funcArmTimer = setTimeout(() => {
      resetFuncLongArm();
    }, FUNC_ARM_TIMEOUT_MS);
  }

  async function executeFuncLongHold() {
    const btn = els["btn-func-long"];
    clearTimeout(state.mirror.funcArmTimer);
    clearInterval(state.mirror.funcArmTickTimer);
    state.mirror.funcArmTimer = null;
    state.mirror.funcArmTickTimer = null;
    state.mirror.funcLongPhase = "holding";
    state.mirror.funcBusy = true;

    if (btn) {
      btn.classList.remove("is-armed");
      btn.classList.add("is-holding");
      btn.style.setProperty("--hold-progress", "0%");
    }
    updateActionAvailability();

    const startTs = performance.now();
    const animateHold = (now) => {
      if (state.mirror.funcLongPhase !== "holding") return;
      const elapsed = now - startTs;
      const ratio = Math.min(1, elapsed / FUNC_HOLD_DURATION_MS);
      const remSec = Math.max(0, (FUNC_HOLD_DURATION_MS - elapsed) / 1000);
      if (btn) {
        btn.style.setProperty("--hold-progress", `${(ratio * 100).toFixed(1)}%`);
        setFuncLongLabel(`长按 Func 中… ${remSec.toFixed(1)}s`);
      }
      if (ratio < 1) {
        state.mirror.funcHoldRaf = requestAnimationFrame(animateHold);
      } else {
        state.mirror.funcHoldRaf = 0;
      }
    };
    state.mirror.funcHoldRaf = requestAnimationFrame(animateHold);

    let sendOk = false;
    try {
      if (state.mirror.connected && sendMirrorWsJson({ type: "key", mode: "long" })) {
        appendLog("info", "已发送 Func 长按（2.1s 退出）");
        sendOk = true;
      } else {
        await apiRequest("/api/board/input/key", {
          method: "POST",
          body: { mode: "long" },
          timeoutMs: 12000,
        });
        appendLog("info", "已发送 Func 长按（单次注入）");
        sendOk = true;
      }
    } catch (err) {
      notify("error", `Func 按键注入失败：${err.message || err}`);
    }

    const remainingHoldMs = Math.max(0, FUNC_HOLD_DURATION_MS - (performance.now() - startTs));
    clearTimeout(state.mirror.funcHoldFinishTimer);
    state.mirror.funcHoldFinishTimer = setTimeout(() => {
      if (state.mirror.funcHoldRaf) {
        cancelAnimationFrame(state.mirror.funcHoldRaf);
        state.mirror.funcHoldRaf = 0;
      }
      state.mirror.funcLongPhase = "idle";
      state.mirror.funcBusy = false;
      if (btn) {
        btn.classList.remove("is-holding");
        btn.style.setProperty("--hold-progress", "0%");
        setFuncLongLabel("Func 长按退出", "⇧F");
      }
      updateActionAvailability();

      if (sendOk) {
        setTimeout(() => {
          waitForForegroundConvergence("launcher");
        }, 800);
      }
    }, remainingHoldMs + 150);
  }

  function handleFuncLongClick() {
    if (!state.boardOnline || state.mirror.funcBusy) return;
    if (state.mirror.funcLongPhase === "armed") {
      void executeFuncLongHold();
    } else if (state.mirror.funcLongPhase === "idle") {
      armFuncLong();
    }
  }

  async function handleFuncKey(mode) {
    if (mode === "long") {
      handleFuncLongClick();
      return;
    }
    if (!state.boardOnline || state.mirror.funcBusy) return;
    state.mirror.funcBusy = true;
    updateActionAvailability();
    try {
      if (state.mirror.connected && sendMirrorWsJson({ type: "key", mode: "short" })) {
        appendLog("info", "已发送 Func 短按");
      } else {
        await apiRequest("/api/board/input/key", {
          method: "POST",
          body: { mode: "short" },
          timeoutMs: 12000,
        });
        appendLog("info", "已发送 Func 短按（单次注入）");
      }
    } catch (err) {
      notify("error", `Func 按键注入失败：${err.message || err}`);
    } finally {
      setTimeout(() => {
        state.mirror.funcBusy = false;
        updateActionAvailability();
      }, 250);
    }
  }

  function setupMirrorControls() {
    const canvas = els["mirror-canvas"];
    if (!canvas) return;

    if (els["btn-mirror-toggle"]) {
      els["btn-mirror-toggle"].addEventListener("click", () => {
        setMirrorExpanded(!state.mirror.expanded);
      });
    }
    if (els["btn-mirror-close"]) {
      els["btn-mirror-close"].addEventListener("click", () => {
        setMirrorExpanded(false);
      });
    }
    if (els["btn-mirror-reconnect"]) {
      els["btn-mirror-reconnect"].addEventListener("click", () => {
        connectMirror({ isRetry: false });
      });
    }
    const overlayReconnectBtn = pickEl("btn-mirror-reconnect-overlay", "btn-mirror-resume");
    if (overlayReconnectBtn) {
      overlayReconnectBtn.addEventListener("click", () => {
        connectMirror({ isRetry: false });
      });
    }
    if (els["btn-mirror-snapshot"]) {
      els["btn-mirror-snapshot"].addEventListener("click", () => {
        void handleMirrorSnapshot();
      });
    }
    if (els["btn-func-short"]) {
      els["btn-func-short"].addEventListener("click", () => {
        void handleFuncKey("short");
      });
    }
    if (els["btn-func-long"]) {
      els["btn-func-long"].addEventListener("click", () => {
        handleFuncLongClick();
      });
    }
    if (els["btn-mirror-home"]) {
      els["btn-mirror-home"].addEventListener("click", () => {
        void handleStopForeground(els["btn-mirror-home"]);
      });
    }
    if (els["chk-mirror-auto-open"]) {
      els["chk-mirror-auto-open"].addEventListener("change", (event) => {
        state.mirror.autoOpen = Boolean(event.target.checked);
        storageSet(STORAGE_KEY_AUTO_OPEN, state.mirror.autoOpen ? "true" : "false");
      });
    }

    // 画幅缩放（1x / 1.5x）与全屏切换
    if (els["btn-mirror-zoom-1x"]) {
      els["btn-mirror-zoom-1x"].addEventListener("click", () => {
        state.mirror.zoom = 1;
        updateMirrorZoomUI();
      });
    }
    if (els["btn-mirror-zoom-15x"]) {
      els["btn-mirror-zoom-15x"].addEventListener("click", () => {
        state.mirror.zoom = 1.5;
        updateMirrorZoomUI();
      });
    }
    if (els["btn-mirror-fullscreen"]) {
      els["btn-mirror-fullscreen"].addEventListener("click", () => {
        void toggleMirrorFullscreen();
      });
    }
    document.addEventListener("fullscreenchange", syncFullscreenButtonState);

    // 点击页面他处时自动复位 Func 长按武装态
    document.addEventListener("pointerdown", (event) => {
      if (state.mirror.funcLongPhase === "armed") {
        const longBtn = els["btn-func-long"];
        if (longBtn && !longBtn.contains(event.target)) {
          resetFuncLongArm();
        }
      }
    });

    // 帧率与画质档位热切换 + 本地记忆
    for (const btn of getMirrorPresetButtons()) {
      btn.addEventListener("click", () => {
        const { fps, quality } = readPresetButtonValues(btn);
        if (!Number.isFinite(fps) || !Number.isFinite(quality)) return;
        state.mirror.fps = fps;
        state.mirror.quality = quality;
        saveMirrorPreset(fps, quality);
        updateMirrorPresetButtons();
        if (state.mirror.connected) {
          sendMirrorWsJson({ type: "config", fps, quality });
          appendLog("info", `已切换远程屏幕档位：${fps}fps / Q${quality}`);
        }
      });
    }

    canvas.addEventListener("pointerdown", (event) => {
      if (event.button !== 0 || !state.mirror.connected) return;
      event.preventDefault();
      const { x, y } = canvasEventToLogicalCoords(event);
      state.mirror.pointerActive = true;
      state.mirror.pointerId = event.pointerId;
      state.mirror.lastMoveTs = performance.now();
      state.mirror.lastMoveX = x;
      state.mirror.lastMoveY = y;
      if (typeof canvas.setPointerCapture === "function") {
        try {
          canvas.setPointerCapture(event.pointerId);
        } catch {
          // 忽略非标准捕获环境
        }
      }
      fxPointerDown(x, y);
      updateCoordHud("按下", x, y);
      sendMirrorWsJson({ type: "touch", action: "down", x, y });
    });

    canvas.addEventListener("pointermove", (event) => {
      const { x, y } = canvasEventToLogicalCoords(event);
      updateCoordHud(state.mirror.pointerActive ? "拖拽" : "坐标", x, y);
      if (!state.mirror.pointerActive || event.pointerId !== state.mirror.pointerId) return;
      fxPointerMove(x, y);
      const now = performance.now();
      if (x === state.mirror.lastMoveX && y === state.mirror.lastMoveY) return;
      if (now - state.mirror.lastMoveTs < MIRROR_MOVE_THROTTLE_MS) return;
      state.mirror.lastMoveTs = now;
      state.mirror.lastMoveX = x;
      state.mirror.lastMoveY = y;
      sendMirrorWsJson({ type: "touch", action: "move", x, y });
    });

    const releasePointer = (event) => {
      if (!state.mirror.pointerActive) return;
      if (event && state.mirror.pointerId !== null && event.pointerId !== state.mirror.pointerId) return;
      state.mirror.pointerActive = false;
      state.mirror.pointerId = null;
      fxPointerUp();
      sendMirrorWsJson({ type: "touch", action: "up" });
      updateCoordHud("已抬起", null, null);
    };

    canvas.addEventListener("pointerup", releasePointer);
    canvas.addEventListener("pointercancel", releasePointer);
    canvas.addEventListener("lostpointercapture", releasePointer);

    // 后台 5s 自动休眠 + 切回前台自动唤醒（同时暂停离屏 Lottie）
    document.addEventListener("visibilitychange", () => {
      pauseAllCardLotties();
      if (!state.mirror.expanded) return;
      if (document.hidden) {
        clearTimeout(state.mirror.hiddenTimer);
        state.mirror.hiddenTimer = setTimeout(() => {
          if (document.hidden && state.mirror.ws) {
            disconnectMirror("标签页在后台已自动休眠，切回前台将自动恢复", {
              markSleeping: true,
              manual: true,
            });
          }
        }, MIRROR_HIDDEN_SLEEP_MS);
      } else {
        clearTimeout(state.mirror.hiddenTimer);
        state.mirror.hiddenTimer = null;
        if (state.mirror.sleeping && state.boardOnline) {
          state.mirror.sleeping = false;
          connectMirror({ isRetry: false });
          notify("info", "已自动唤醒远程屏幕", { durationMs: 2500 });
        }
      }
    });

    window.addEventListener("beforeunload", () => {
      destroyFgLottie();
      for (const key of ALL_TABS) {
        destroyGridLotties(els[`grid-${key}`]);
      }
      if (state.mirror.ws) {
        disconnectMirror("页面关闭", { markSleeping: false, manual: true });
      }
    });
  }

  /* ==================== 全局键盘快捷键（严格输入态防拦截） ==================== */
  function isEditableTarget(target) {
    if (!target || typeof target !== "object") return false;
    const tag = String(target.tagName || "").toUpperCase();
    if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return true;
    return Boolean(target.isContentEditable);
  }

  function toggleLogDrawer(forceOpen = null) {
    const drawer = els["log-drawer"];
    const toggleBtn = pickEl("btn-log-toggle", "btn-toggle-log");
    if (!drawer || !toggleBtn) return;
    const shouldOpen = forceOpen === null ? drawer.hidden : Boolean(forceOpen);
    drawer.hidden = !shouldOpen;
    toggleBtn.setAttribute("aria-expanded", shouldOpen ? "true" : "false");
    toggleBtn.textContent = shouldOpen ? "收起日志" : "展开日志";
  }

  function setupGlobalShortcuts() {
    document.addEventListener("keydown", (event) => {
      if (event.ctrlKey || event.metaKey || event.altKey) return;

      // 搜索框内按 Esc 清空搜索并失焦
      if (event.target === els["app-search-input"] && event.key === "Escape") {
        event.preventDefault();
        clearSearch({ restoreGroup: true });
        els["app-search-input"].blur();
        return;
      }

      // 弹窗打开时只响应 ? 开关快捷键速查表，其余交由原生 dialog 处理
      if (anyModalOpen()) {
        if (event.key === "?" && els["shortcut-dialog"] && els["shortcut-dialog"].open) {
          event.preventDefault();
          els["shortcut-dialog"].close();
        }
        return;
      }

      if (isEditableTarget(event.target)) return;

      if (event.key === "Escape") {
        if (isMirrorFullscreen()) {
          event.preventDefault();
          void exitMirrorFullscreen();
          return;
        }
        if (state.mirror.funcLongPhase === "armed") {
          event.preventDefault();
          resetFuncLongArm();
          return;
        }
        if (state.searchQuery) {
          event.preventDefault();
          clearSearch({ restoreGroup: true });
          return;
        }
        if (els["log-drawer"] && !els["log-drawer"].hidden) {
          event.preventDefault();
          toggleLogDrawer(false);
        }
        return;
      }

      if (event.key === "?") {
        event.preventDefault();
        toggleShortcutDialog();
        return;
      }

      if (event.key === "/" && !event.shiftKey) {
        if (els["app-search-input"]) {
          event.preventDefault();
          els["app-search-input"].focus();
          els["app-search-input"].select();
        }
        return;
      }

      const lower = event.key.toLowerCase();
      if (lower === "m" && !event.shiftKey) {
        event.preventDefault();
        setMirrorExpanded(!state.mirror.expanded);
        return;
      }

      if (lower === "f" && event.shiftKey) {
        if (state.boardOnline) {
          event.preventDefault();
          handleFuncLongClick();
        }
        return;
      }

      if (lower === "f" && !event.shiftKey) {
        if (state.mirror.expanded && state.mirror.connected && state.boardOnline) {
          event.preventDefault();
          void handleFuncKey("short");
        }
        return;
      }

      if (lower === "s" && !event.shiftKey) {
        if (state.boardOnline) {
          event.preventDefault();
          void handleMirrorSnapshot();
        }
        return;
      }

      if (lower === "r" && !event.shiftKey) {
        event.preventDefault();
        void handleManualRefresh(els["btn-refresh"]);
      }
    });
  }

  async function handleManualRefresh(triggerBtn = null) {
    await withBoardAction(
      "刷新板端状态与应用列表",
      async () => {
        await Promise.all([fetchTelemetryOnce(), refreshBoardAll()]);
        notify("info", "状态与板端应用列表已刷新");
      },
      { triggerBtn, busyText: "刷新中…" },
    );
  }

  function bindEvents() {
    if (els["btn-refresh"]) {
      els["btn-refresh"].addEventListener("click", () => {
        void handleManualRefresh(els["btn-refresh"]);
      });
    }
    if (els["btn-offline-retry"]) {
      els["btn-offline-retry"].addEventListener("click", () => {
        void handleManualRefresh(els["btn-offline-retry"]);
      });
    }
    if (els["btn-reboot"]) {
      els["btn-reboot"].addEventListener("click", () => handlePowerAction("reboot"));
    }
    if (els["btn-poweroff"]) {
      els["btn-poweroff"].addEventListener("click", () => handlePowerAction("poweroff"));
    }
    if (els["btn-stop-fg"]) {
      els["btn-stop-fg"].addEventListener("click", () => {
        void handleStopForeground(els["btn-stop-fg"]);
      });
    }
    if (els["board-fg-app"]) {
      els["board-fg-app"].addEventListener("click", jumpToForegroundAppCard);
    }
    if (els["btn-deploy-deck"]) {
      els["btn-deploy-deck"].addEventListener("click", () => {
        void handleDeployPineaDeck(els["btn-deploy-deck"]);
      });
    }
    if (els["btn-cleanup-custom"]) {
      els["btn-cleanup-custom"].addEventListener("click", () => {
        void handleCleanupCustom(els["btn-cleanup-custom"]);
      });
    }
    if (els["btn-desktop-pin-custom"]) {
      els["btn-desktop-pin-custom"].addEventListener("click", () => {
        pinCustomAppsToFront();
      });
    }
    if (els["btn-desktop-discard"]) {
      els["btn-desktop-discard"].addEventListener("click", () => {
        discardDesktopDraft();
      });
    }
    if (els["btn-desktop-reset"]) {
      els["btn-desktop-reset"].addEventListener("click", () => {
        void handleResetDesktopOrder(els["btn-desktop-reset"]);
      });
    }
    if (els["btn-desktop-save"]) {
      els["btn-desktop-save"].addEventListener("click", () => {
        void handleSaveDesktopOrder(els["btn-desktop-save"]);
      });
    }
    if (els["btn-desktop-reapply"]) {
      els["btn-desktop-reapply"].addEventListener("click", () => {
        void handleSaveDesktopOrder(els["btn-desktop-reapply"], state.desktop.savedOrder);
      });
    }

    if (els["app-search-input"]) {
      els["app-search-input"].addEventListener("input", (event) => {
        const nextQuery = event.target.value.trim();
        const wasEmpty = !state.searchQuery;
        state.searchQuery = nextQuery;

        if (els["btn-search-clear"]) {
          els["btn-search-clear"].hidden = !nextQuery;
        }

        if (wasEmpty && nextQuery) {
          state.preSearchGroup = state.activeGroup;
        } else if (!nextQuery && state.preSearchGroup) {
          const prev = state.preSearchGroup;
          state.preSearchGroup = null;
          selectGroup(prev);
        }

        if (state.boardApps) {
          renderBoardApps(state.boardApps);
        }
      });
    }

    if (els["btn-search-clear"]) {
      els["btn-search-clear"].addEventListener("click", () => {
        clearSearch({ restoreGroup: true, focusInput: true });
      });
    }

    const logToggleBtn = pickEl("btn-log-toggle", "btn-toggle-log");
    if (logToggleBtn) {
      logToggleBtn.addEventListener("click", () => toggleLogDrawer());
    }

    const logClearBtn = pickEl("btn-log-clear", "btn-clear-log");
    if (logClearBtn) {
      logClearBtn.addEventListener("click", () => {
        state.logs = [];
        renderLogs();
      });
    }

    for (const btn of document.querySelectorAll(".copy-btn")) {
      btn.addEventListener("click", () => handleCopyButton(btn));
    }
  }

  async function bootstrap() {
    initDomRefs();
    loadPersistedPreferences();
    setupDialogs();
    setupTabs();
    setupMirrorControls();
    setupGlobalShortcuts();
    bindEvents();
    updateMirrorPresetButtons();
    updateMirrorZoomUI();
    syncFullscreenButtonState();

    appendLog("info", "Pinea Deck 管控工作台初始化中…");
    await Promise.all([fetchTelemetryOnce(), refreshBoardAll()]);
    scheduleTelemetryLoop();
    scheduleBoardLoop();
  }

  document.addEventListener("DOMContentLoaded", bootstrap);
})();
