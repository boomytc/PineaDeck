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
  const MAX_LOG_ENTRIES = 40;
  const GROUPS = ["custom", "modelbest", "sipeed"];
  const ALL_TABS = ["custom", "modelbest", "sipeed", "desktop"];
  const DESKTOP_FIRST_SCREEN_COUNT = 6;
  const STORAGE_KEY_AUTO_OPEN = "pinea_deck.mirror_auto_open";
  const STORAGE_KEY_PRESET = "pinea_deck.mirror_preset";
  const STORAGE_KEY_THEME = "pinea_deck.theme";
  const SVG_NS = "http://www.w3.org/2000/svg";

  const state = {
    theme: "dark",
    telemetryExpanded: false,
    activeMenu: "",
    activeGroup: "custom",
    preSearchGroup: null,
    searchQuery: "",
    boardOnline: false,
    boardStatus: null,
    boardApps: null,
    plugins: [],
    activeSettingsPluginId: "",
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
    connection: {
      authMode: "key",
      hasPassword: false,
      localPublicKeys: [],
      busy: false,
    },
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

  function svgEl(tag, attrs = {}) {
    const node = document.createElementNS(SVG_NS, tag);
    for (const [k, v] of Object.entries(attrs)) {
      node.setAttribute(k, String(v));
    }
    return node;
  }

  function initDomRefs() {
    const ids = [
      "app-shell",
      "board-conn-badge",
      "board-conn-text",
      "btn-mirror-toggle",
      "btn-mirror-label",
      "btn-deploy-menu",
      "deploy-menu",
      "plugins-menu-list",
      "btn-theme-toggle",
      "icon-theme-sun",
      "icon-theme-moon",
      "btn-more-menu",
      "more-menu",
      "btn-open-connection",
      "btn-open-pairing",
      "btn-refresh",
      "btn-open-activity",
      "log-count",
      "btn-open-shortcuts",
      "btn-reboot",
      "btn-poweroff",
      "btn-cleanup-custom",
      "board-fg-app",
      "board-fg-icon",
      "board-fg-app-text",
      "btn-stop-fg",
      "btn-telemetry-summary",
      "strip-temp",
      "strip-board-mem",
      "strip-cmm",
      "strip-host-cpu",
      "strip-host-net",
      "board-offline-banner",
      "board-offline-reason",
      "btn-offline-connect",
      "btn-offline-retry",
      "telemetry-drawer",
      "board-host-tag",
      "board-os-mem-detail",
      "board-os-mem-pct",
      "board-os-mem-bar",
      "board-cmm-detail",
      "board-cmm-pct",
      "board-cmm-bar",
      "board-disk-detail",
      "board-disk-pct",
      "board-disk-bar",
      "board-temp-value",
      "board-busy-badge",
      "tele-host-tag",
      "tele-error-banner",
      "tele-error-text",
      "tele-cpu-load",
      "tele-cpu-pct",
      "tele-cpu-cores",
      "tele-mem-detail",
      "tele-mem-pct",
      "tele-mem-bar",
      "tele-disk-detail",
      "tele-disk-pct",
      "tele-disk-bar",
      "tele-net-nic",
      "tele-net-summary",
      "tele-battery",
      "tele-extra-row",
      "tele-extra-text",
      "command-deck",
      "mirror-section",
      "mirror-stage-wrap",
      "mirror-canvas",
      "mirror-fx-canvas",
      "mirror-live-dot",
      "mirror-hud-stats",
      "btn-mirror-snapshot",
      "btn-mirror-zoom-toggle",
      "btn-mirror-fullscreen",
      "btn-mirror-close",
      "mirror-switch-banner",
      "mirror-switch-text",
      "mirror-coord-text",
      "mirror-overlay",
      "mirror-overlay-text",
      "btn-mirror-reconnect-overlay",
      "btn-func-short",
      "btn-func-long",
      "btn-mirror-home",
      "mirror-preset-group",
      "chk-mirror-auto-open",
      "apps-section",
      "app-tablist",
      "tab-indicator",
      "tab-custom",
      "tab-modelbest",
      "tab-sipeed",
      "tab-desktop",
      "count-custom",
      "count-modelbest",
      "count-sipeed",
      "count-desktop",
      "desktop-dirty-dot",
      "app-search-input",
      "btn-search-clear",
      "panel-custom",
      "panel-modelbest",
      "panel-sipeed",
      "panel-desktop",
      "grid-custom",
      "grid-modelbest",
      "grid-sipeed",
      "grid-desktop",
      "desktop-drift-banner",
      "btn-desktop-reapply",
      "desktop-order-toolbar",
      "desktop-order-status",
      "btn-desktop-pin-custom",
      "btn-desktop-reset",
      "btn-desktop-discard",
      "btn-desktop-save",
      "toast-region",
      "sr-status",
      "confirm-dialog",
      "confirm-title",
      "confirm-message",
      "confirm-detail",
      "confirm-cancel-btn",
      "confirm-ok-btn",
      "connection-dialog",
      "connection-form",
      "conn-dialog-state",
      "conn-host",
      "conn-port",
      "conn-usb-first",
      "conn-user",
      "btn-auth-key",
      "btn-auth-password",
      "conn-key-panel",
      "conn-ssh-key",
      "conn-password-panel",
      "conn-password",
      "btn-toggle-password",
      "conn-install-key-row",
      "conn-install-key",
      "conn-install-key-label",
      "conn-feedback",
      "btn-conn-test",
      "btn-conn-cancel",
      "btn-conn-save",
      "pairing-dialog",
      "btn-pairing-usb",
      "btn-pairing-lan",
      "pairing-qr-canvas",
      "endpoint-usb",
      "endpoint-lan",
      "activity-dialog",
      "btn-log-clear",
      "log-drawer",
      "log-list",
      "plugin-settings-dialog",
      "plugin-settings-form",
      "plugin-settings-title",
      "plugin-settings-version",
      "plugin-settings-fields",
      "plugin-settings-feedback",
      "btn-plugin-settings-cancel",
      "btn-plugin-settings-save",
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
      // 忽略隐私模式限制
    }
  }

  /* ==================== 外观主题（炭黑 / 白昼） ==================== */
  function applyTheme(nextTheme) {
    const dark = nextTheme !== "light";
    state.theme = dark ? "dark" : "light";
    document.documentElement.classList.toggle("dark", dark);
    if (els["icon-theme-sun"]) els["icon-theme-sun"].hidden = !dark;
    if (els["icon-theme-moon"]) els["icon-theme-moon"].hidden = dark;
    storageSet(STORAGE_KEY_THEME, state.theme);
  }

  function loadPersistedPreferences() {
    const savedTheme = storageGet(STORAGE_KEY_THEME);
    applyTheme(savedTheme === "light" ? "light" : "dark");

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
        // 忽略损坏缓存
      }
    }
  }

  function saveMirrorPreset(fps, quality) {
    storageSet(STORAGE_KEY_PRESET, JSON.stringify({ fps, quality }));
  }

  /* ==================== 通用格式化与数值辅助 ==================== */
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
    if (typeof value === "number" && Number.isFinite(value)) return clampPercent(value);
    if (typeof value === "string") {
      const parsed = Number.parseFloat(value.replace("%", "").trim());
      if (Number.isFinite(parsed)) return clampPercent(parsed);
    }
    return null;
  }

  function formatGigabytes(bytes) {
    const num = toFiniteNumber(bytes);
    if (num === null || num < 0) return "--";
    return `${(num / (1024 ** 3)).toFixed(1)} GB`;
  }

  function formatCompactRate(bytesPerSec) {
    const num = toFiniteNumber(bytesPerSec);
    if (num === null || num < 0) return "0B";
    if (num < 1024) return `${Math.round(num)}B`;
    if (num < 1024 ** 2) return `${Math.round(num / 1024)}K`;
    return `${(num / (1024 ** 2)).toFixed(1)}M`;
  }

  function formatRate(bytesPerSec) {
    const num = toFiniteNumber(bytesPerSec);
    if (num === null || num < 0) return "--";
    if (num < 1024) return `${Math.round(num)} B/s`;
    if (num < 1024 ** 2) return `${(num / 1024).toFixed(1)} KB/s`;
    return `${(num / (1024 ** 2)).toFixed(1)} MB/s`;
  }

  function percentTone(pct) {
    if (pct >= 85) return { text: "tone-danger", fill: "fill-danger" };
    if (pct >= 65) return { text: "tone-warn", fill: "fill-warn" };
    return { text: "", fill: "" };
  }

  function tempTone(tempC) {
    if (!Number.isFinite(tempC)) return "tone-muted";
    if (tempC >= 75) return "tone-danger";
    if (tempC >= 60) return "tone-warn";
    return "";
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
    const { accentDefault = false } = options;
    if (pct === null || pct === undefined || !Number.isFinite(pct)) {
      barEl.style.width = "0%";
      barEl.className = accentDefault ? "meter-fill fill-accent" : "meter-fill";
      valueEl.textContent = "--%";
      valueEl.className = "metric-pct tone-muted";
      return;
    }
    const clamped = clampPercent(pct);
    barEl.style.width = `${clamped.toFixed(1)}%`;
    valueEl.textContent = `${Math.round(clamped)}%`;
    if (accentDefault && clamped < 65) {
      barEl.className = "meter-fill fill-accent";
      valueEl.className = "metric-pct";
      return;
    }
    const tone = percentTone(clamped);
    barEl.className = tone.fill ? `meter-fill ${tone.fill}` : "meter-fill";
    valueEl.className = tone.text ? `metric-pct ${tone.text}` : "metric-pct";
  }

  function announce(message) {
    let text = String(message || "").trim();
    if (!text) return;
    if (typeof document.ariaNotify === "function") {
      document.ariaNotify(text);
      return;
    }
    if (text === state.lastAnnounced) text += "\u00A0";
    state.lastAnnounced = text;
    if (els["sr-status"]) {
      els["sr-status"].textContent = "";
      requestAnimationFrame(() => {
        els["sr-status"].textContent = text;
      });
    }
  }

  function anyModalOpen() {
    return Boolean(
      (els["confirm-dialog"] && els["confirm-dialog"].open)
      || (els["connection-dialog"] && els["connection-dialog"].open)
      || (els["pairing-dialog"] && els["pairing-dialog"].open)
      || (els["activity-dialog"] && els["activity-dialog"].open)
      || (els["shortcut-dialog"] && els["shortcut-dialog"].open),
    );
  }

  /* ==================== 顶栏 Popover 菜单管理 ==================== */
  function closeAllMenus() {
    state.activeMenu = "";
    for (const [btnId, menuId] of [
      ["btn-deploy-menu", "deploy-menu"],
      ["btn-more-menu", "more-menu"],
    ]) {
      if (els[menuId]) els[menuId].hidden = true;
      if (els[btnId]) els[btnId].setAttribute("aria-expanded", "false");
    }
  }

  function toggleMenu(name) {
    const isOpening = state.activeMenu !== name;
    closeAllMenus();
    if (!isOpening) return;
    const btnId = name === "deploy" ? "btn-deploy-menu" : "btn-more-menu";
    const menuId = name === "deploy" ? "deploy-menu" : "more-menu";
    if (!els[menuId] || !els[btnId]) return;
    els[menuId].hidden = false;
    els[btnId].setAttribute("aria-expanded", "true");
    state.activeMenu = name;
  }

  /* ==================== 活动记录与 Sonner 轻提示 ==================== */
  function appendLog(level, message) {
    state.logs.unshift({
      time: formatTime(),
      level,
      message: String(message || ""),
    });
    if (state.logs.length > MAX_LOG_ENTRIES) {
      state.logs.length = MAX_LOG_ENTRIES;
    }
    renderLogs();
  }

  function renderLogs() {
    if (els["log-count"]) {
      els["log-count"].textContent = String(state.logs.length);
    }
    const listEl = els["log-list"];
    if (!listEl) return;

    if (state.logs.length === 0) {
      const empty = document.createElement("li");
      empty.className = "log-entry";
      const msg = document.createElement("span");
      msg.className = "log-msg";
      msg.textContent = "暂无记录";
      empty.append(msg);
      listEl.replaceChildren(empty);
      return;
    }

    const frag = document.createDocumentFragment();
    for (const item of state.logs) {
      const li = document.createElement("li");
      li.className = `log-entry log-level-${item.level}`;

      const timeSpan = document.createElement("span");
      timeSpan.className = "log-time";
      timeSpan.textContent = item.time;

      const msgSpan = document.createElement("span");
      msgSpan.className = "log-msg";
      msgSpan.textContent = item.message;

      li.append(timeSpan, msgSpan);
      frag.append(li);
    }
    listEl.replaceChildren(frag);
  }

  function createToastIconSvg(level) {
    const svg = svgEl("svg", {
      viewBox: "0 0 16 16",
      width: 15,
      height: 15,
      fill: "none",
      "aria-hidden": "true",
    });
    if (level === "ok") {
      svg.append(
        svgEl("circle", { cx: 8, cy: 8, r: 6.2, stroke: "currentColor", "stroke-width": 1.4 }),
        svgEl("path", { d: "M5.3 8.1 7.1 9.9 10.8 6.2", stroke: "currentColor", "stroke-width": 1.45, "stroke-linecap": "round", "stroke-linejoin": "round" }),
      );
    } else if (level === "error") {
      svg.append(
        svgEl("circle", { cx: 8, cy: 8, r: 6.2, stroke: "currentColor", "stroke-width": 1.4 }),
        svgEl("path", { d: "M5.8 5.8 10.2 10.2M10.2 5.8 5.8 10.2", stroke: "currentColor", "stroke-width": 1.45, "stroke-linecap": "round" }),
      );
    } else {
      svg.append(
        svgEl("circle", { cx: 8, cy: 8, r: 6.2, stroke: "currentColor", "stroke-width": 1.4 }),
        svgEl("path", { d: "M8 7.2v3.6M8 5.2h.01", stroke: "currentColor", "stroke-width": 1.5, "stroke-linecap": "round" }),
      );
    }
    return svg;
  }

  function notify(level, message, options = {}) {
    const { log = true, durationMs = 3600 } = options;
    if (log) appendLog(level, message);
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

    const now = Date.now();
    const dedupKey = `${level}:${textStr}`;
    if (now - (state.recentToasts.get(dedupKey) || 0) < TOAST_DEDUP_MS) return;
    state.recentToasts.set(dedupKey, now);

    while (region.childElementCount >= TOAST_MAX_VISIBLE && region.firstElementChild) {
      region.firstElementChild.remove();
    }

    const item = document.createElement("div");
    item.className = `toast-item toast-${level}`;

    const icon = document.createElement("span");
    icon.className = "toast-icon";
    icon.append(createToastIconSvg(level));

    const text = document.createElement("span");
    text.className = "toast-text";
    text.textContent = textStr;

    const closeBtn = document.createElement("button");
    closeBtn.type = "button";
    closeBtn.className = "toast-close";
    closeBtn.textContent = "×";
    closeBtn.setAttribute("aria-label", "关闭提示");

    let timerId = null;
    let paused = false;

    const dismiss = () => {
      clearTimeout(timerId);
      item.remove();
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

    item.append(icon, text, closeBtn);
    region.append(item);
    announce(textStr);
    scheduleDismiss();
  }

  /* ==================== 原生 <dialog> 管理 ==================== */
  function requestConfirmation({
    title,
    message,
    detail = "",
    confirmLabel = "确认",
    confirmTone = "danger",
  }) {
    const dialog = els["confirm-dialog"];
    if (!dialog || typeof dialog.showModal !== "function") {
      return Promise.resolve(false);
    }

    if (els["confirm-title"]) els["confirm-title"].textContent = title;
    if (els["confirm-message"]) els["confirm-message"].textContent = message;
    if (els["confirm-detail"]) {
      els["confirm-detail"].textContent = detail || "";
      els["confirm-detail"].hidden = !detail;
    }
    if (els["confirm-ok-btn"]) {
      els["confirm-ok-btn"].textContent = confirmLabel;
      els["confirm-ok-btn"].className = confirmTone === "warn" ? "btn btn-warn" : "btn btn-danger";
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
    const isUsb = state.pairingChannel === "usb";

    if (els["btn-pairing-usb"]) {
      els["btn-pairing-usb"].setAttribute("aria-pressed", isUsb ? "true" : "false");
      els["btn-pairing-usb"].classList.toggle("is-active", isUsb);
    }
    if (els["btn-pairing-lan"]) {
      els["btn-pairing-lan"].setAttribute("aria-pressed", !isUsb ? "true" : "false");
      els["btn-pairing-lan"].classList.toggle("is-active", !isUsb);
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
    ctx.fillStyle = "#ffffff";
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    ctx.fillStyle = "#525761";
    ctx.font = "500 13px -apple-system, BlinkMacSystemFont, sans-serif";
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    ctx.fillText(isUsb ? "未检测到 USB 地址" : "未检测到局域网地址", canvas.width / 2, canvas.height / 2);
  }

  function openPairingDialog() {
    const dialog = els["pairing-dialog"];
    if (!dialog || typeof dialog.showModal !== "function") return;
    const usbText = els["endpoint-usb"] ? els["endpoint-usb"].textContent.trim() : "";
    const lanText = els["endpoint-lan"] ? els["endpoint-lan"].textContent.trim() : "";
    state.pairingChannel = !usbText.startsWith("http") && lanText.startsWith("http") ? "lan" : "usb";
    renderPairingQr();
    if (!dialog.open) dialog.showModal();
  }

  function openActivityDialog() {
    const dialog = els["activity-dialog"];
    if (!dialog || typeof dialog.showModal !== "function") return;
    renderLogs();
    if (!dialog.open) dialog.showModal();
  }

  function toggleShortcutDialog() {
    const dialog = els["shortcut-dialog"];
    if (!dialog || typeof dialog.showModal !== "function") return;
    if (dialog.open) dialog.close();
    else dialog.showModal();
  }

  /* ==================== 设备连接设置弹窗（IP / 端口 / 账号 / 密钥或密码） ==================== */
  function setConnAuthMode(mode) {
    const clean = mode === "password" ? "password" : "key";
    state.connection.authMode = clean;
    const isPassword = clean === "password";
    if (els["btn-auth-key"]) {
      els["btn-auth-key"].classList.toggle("is-active", !isPassword);
      els["btn-auth-key"].setAttribute("aria-pressed", !isPassword ? "true" : "false");
    }
    if (els["btn-auth-password"]) {
      els["btn-auth-password"].classList.toggle("is-active", isPassword);
      els["btn-auth-password"].setAttribute("aria-pressed", isPassword ? "true" : "false");
    }
    if (els["conn-key-panel"]) els["conn-key-panel"].hidden = isPassword;
    if (els["conn-password-panel"]) els["conn-password-panel"].hidden = !isPassword;
    if (els["conn-install-key-row"]) {
      const hasKeys = Array.isArray(state.connection.localPublicKeys) && state.connection.localPublicKeys.length > 0;
      els["conn-install-key-row"].hidden = !(isPassword && hasKeys);
    }
  }

  function setConnFeedback(tone, text) {
    const box = els["conn-feedback"];
    if (!box) return;
    if (!text) {
      box.hidden = true;
      box.textContent = "";
      box.className = "conn-feedback";
      return;
    }
    box.hidden = false;
    box.textContent = text;
    box.className = tone ? `conn-feedback is-${tone}` : "conn-feedback";
  }

  function setConnFormBusy(busy, testBusy = false, saveBusy = false) {
    state.connection.busy = busy;
    if (els["btn-conn-test"]) {
      els["btn-conn-test"].disabled = busy;
      els["btn-conn-test"].textContent = testBusy ? "测试中…" : "测试连接";
    }
    if (els["btn-conn-save"]) {
      els["btn-conn-save"].disabled = busy;
      els["btn-conn-save"].textContent = saveBusy ? "连接中…" : "保存并连接";
    }
    if (els["btn-conn-cancel"]) els["btn-conn-cancel"].disabled = busy;
  }

  function readConnectionPayload({ includeInstallKey = false } = {}) {
    const host = els["conn-host"] ? els["conn-host"].value.trim() : "";
    const port = els["conn-port"] ? Number.parseInt(els["conn-port"].value, 10) : 22;
    const usbFirst = els["conn-usb-first"] ? Boolean(els["conn-usb-first"].checked) : true;
    const user = els["conn-user"] ? els["conn-user"].value.trim() : "root";
    const authMode = state.connection.authMode;
    const sshKeyPath = els["conn-ssh-key"] ? els["conn-ssh-key"].value.trim() : "";
    const password = els["conn-password"] ? els["conn-password"].value : "";
    const hasKeys = Array.isArray(state.connection.localPublicKeys) && state.connection.localPublicKeys.length > 0;
    const installKey =
      includeInstallKey
      && authMode === "password"
      && hasKeys
      && Boolean(els["conn-install-key"] && els["conn-install-key"].checked);

    if (!host && !usbFirst) {
      throw new Error("请填写设备 IP 地址，或勾选优先 USB 直连");
    }
    if (!Number.isFinite(port) || port < 1 || port > 65535) {
      throw new Error("端口号需在 1–65535 之间");
    }
    if (!user) {
      throw new Error("请填写登录账号");
    }
    if (authMode === "password" && !password && !state.connection.hasPassword) {
      throw new Error("请输入 SSH 登录密码");
    }

    const payload = {
      host,
      usb_first: usbFirst,
      port,
      user,
      auth_mode: authMode,
      ssh_key_path: sshKeyPath,
      install_key: installKey,
    };
    if (authMode === "password" && password) {
      payload.password = password;
    }
    return payload;
  }

  async function openConnectionDialog() {
    const dialog = els["connection-dialog"];
    if (!dialog || typeof dialog.showModal !== "function") return;
    setConnFeedback("", "");
    if (els["conn-password"]) {
      els["conn-password"].value = "";
      els["conn-password"].type = "password";
    }
    if (els["btn-toggle-password"]) els["btn-toggle-password"].textContent = "显示";
    if (!dialog.open) dialog.showModal();

    try {
      const cfg = await apiRequest("/api/board/connection", { timeoutMs: 8000 });
      state.connection.hasPassword = Boolean(cfg.has_password);
      state.connection.localPublicKeys = Array.isArray(cfg.local_public_keys) ? cfg.local_public_keys : [];
      if (els["conn-host"]) els["conn-host"].value = cfg.lan_host || "";
      if (els["conn-port"]) els["conn-port"].value = String(cfg.port || 22);
      if (els["conn-usb-first"]) els["conn-usb-first"].checked = cfg.usb_first !== false;
      if (els["conn-user"]) els["conn-user"].value = cfg.user || "root";
      if (els["conn-ssh-key"]) els["conn-ssh-key"].value = cfg.ssh_key_path || "";
      if (els["conn-password"]) {
        els["conn-password"].placeholder = state.connection.hasPassword
          ? "已暂存当前会话密码，留空保持不变"
          : "输入登录密码（仅存当前会话内存）";
      }
      if (els["conn-install-key-label"] && state.connection.localPublicKeys.length > 0) {
        const firstKey = state.connection.localPublicKeys[0];
        const keyHint = firstKey.private_path || firstKey.comment || "";
        els["conn-install-key-label"].textContent = keyHint
          ? `连接后写入本机公钥 (${keyHint}) 实现永久免密`
          : "连接后写入本机公钥实现永久免密";
      }
      if (els["conn-dialog-state"]) {
        els["conn-dialog-state"].textContent = cfg.active_host
          ? `${cfg.active_host}:${cfg.port || 22}`
          : "未连接";
      }
      setConnAuthMode(cfg.auth_mode || "key");
      if (els["conn-host"]) els["conn-host"].focus();
    } catch (err) {
      setConnFeedback("error", `读取配置失败：${err.message || err}`);
    }
  }

  async function handleTestConnection() {
    if (state.connection.busy) return;
    let payload;
    try {
      payload = readConnectionPayload({ includeInstallKey: false });
    } catch (err) {
      setConnFeedback("error", err.message || String(err));
      return;
    }

    setConnFormBusy(true, true, false);
    setConnFeedback("", "正在测试连接…");
    try {
      const res = await apiRequest("/api/board/connection/test", {
        method: "POST",
        body: payload,
        timeoutMs: 15000,
      });
      const hostInfo = res.hostname ? `${res.active_host} (${res.hostname})` : res.active_host;
      setConnFeedback("ok", `已连通 · ${hostInfo} · ${res.latency_ms} ms`);
    } catch (err) {
      setConnFeedback("error", err.message || "连接失败");
    } finally {
      setConnFormBusy(false);
    }
  }

  async function handleSaveConnection(event) {
    event.preventDefault();
    if (state.connection.busy) return;
    let payload;
    try {
      payload = readConnectionPayload({ includeInstallKey: true });
    } catch (err) {
      setConnFeedback("error", err.message || String(err));
      return;
    }

    setConnFormBusy(true, false, true);
    setConnFeedback("", payload.install_key ? "正在写入免密公钥并保存…" : "正在保存并连接…");
    try {
      const res = await apiRequest("/api/board/connection", {
        method: "PUT",
        body: payload,
        timeoutMs: 20000,
      });
      state.connection.hasPassword = Boolean(res.has_password);
      if (els["connection-dialog"] && els["connection-dialog"].open) {
        els["connection-dialog"].close();
      }
      notify("ok", res.key_installed ? "已写入免密公钥并更新连接" : "设备连接配置已更新");
      await refreshBoardAll();
    } catch (err) {
      setConnFeedback("error", err.message || "保存失败");
    } finally {
      setConnFormBusy(false);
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
        if (resolver) resolver(confirmed);
        flushQueuedToasts();
      });
    }

    for (const id of ["connection-dialog", "pairing-dialog", "activity-dialog", "shortcut-dialog"]) {
      const dlg = els[id];
      if (!dlg) continue;
      dlg.addEventListener("click", (event) => {
        if (event.target === dlg) dlg.close();
      });
      dlg.addEventListener("close", flushQueuedToasts);
    }

    if (els["btn-auth-key"]) {
      els["btn-auth-key"].addEventListener("click", () => setConnAuthMode("key"));
    }
    if (els["btn-auth-password"]) {
      els["btn-auth-password"].addEventListener("click", () => setConnAuthMode("password"));
    }
    if (els["btn-toggle-password"] && els["conn-password"]) {
      els["btn-toggle-password"].addEventListener("click", () => {
        const hidden = els["conn-password"].type === "password";
        els["conn-password"].type = hidden ? "text" : "password";
        els["btn-toggle-password"].textContent = hidden ? "隐藏" : "显示";
      });
    }
    if (els["btn-conn-test"]) {
      els["btn-conn-test"].addEventListener("click", () => void handleTestConnection());
    }
    if (els["btn-conn-cancel"] && els["connection-dialog"]) {
      els["btn-conn-cancel"].addEventListener("click", () => els["connection-dialog"].close());
    }
    if (els["connection-form"]) {
      els["connection-form"].addEventListener("submit", (ev) => void handleSaveConnection(ev));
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
  }

  /* ==================== REST 请求封装 ==================== */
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
        data = { message: await response.text() };
      }

      if (!response.ok) {
        const errMsg = (data && (data.message || data.detail)) || `请求失败 (${response.status})`;
        throw new Error(String(errMsg));
      }
      if (data && data.ok === false) {
        throw new Error(String(data.message || "操作失败"));
      }
      return data;
    } catch (err) {
      if (err && err.name === "AbortError") {
        throw new Error("请求超时，请检查连接");
      }
      throw err;
    } finally {
      clearTimeout(timer);
    }
  }

  /* ==================== 层递遥测渲染（单行摘要 + 展开明细） ==================== */
  function setTelemetryExpanded(expanded) {
    state.telemetryExpanded = Boolean(expanded);
    if (els["btn-telemetry-summary"]) {
      els["btn-telemetry-summary"].setAttribute("aria-expanded", state.telemetryExpanded ? "true" : "false");
    }
    if (els["telemetry-drawer"]) {
      els["telemetry-drawer"].dataset.open = state.telemetryExpanded ? "true" : "false";
      els["telemetry-drawer"].setAttribute("aria-hidden", state.telemetryExpanded ? "false" : "true");
    }
  }

  function renderTelemetry(data) {
    if (els["tele-error-banner"]) els["tele-error-banner"].hidden = true;
    if (els["tele-host-tag"]) els["tele-host-tag"].textContent = data.host || "本机";

    const cpu = data.cpu || {};
    const cpuPct = parsePercent(cpu.percent);
    if (els["strip-host-cpu"]) {
      els["strip-host-cpu"].textContent = cpuPct !== null ? `${Math.round(cpuPct)}%` : "--";
    }
    if (els["tele-cpu-pct"]) {
      if (cpuPct !== null) {
        const tone = percentTone(cpuPct);
        els["tele-cpu-pct"].textContent = `${Math.round(cpuPct)}%`;
        els["tele-cpu-pct"].className = tone.text ? `metric-pct ${tone.text}` : "metric-pct";
      } else {
        els["tele-cpu-pct"].textContent = "--%";
        els["tele-cpu-pct"].className = "metric-pct tone-muted";
      }
    }
    if (els["tele-cpu-load"]) {
      const coreCount = cpu.core_count ?? (Array.isArray(cpu.cores) ? cpu.cores.length : null);
      const load1 = Array.isArray(cpu.load) && cpu.load.length > 0 ? toFiniteNumber(cpu.load[0]) : null;
      const parts = [];
      if (coreCount) parts.push(`${coreCount} 核`);
      if (load1 !== null) parts.push(`Load ${load1.toFixed(1)}`);
      els["tele-cpu-load"].textContent = parts.join(" · ") || "--";
    }
    renderCpuCoreBars(Array.isArray(cpu.cores) ? cpu.cores : []);

    const mem = data.mem || {};
    setMeter(els["tele-mem-bar"], els["tele-mem-pct"], parsePercent(mem.percent));
    if (els["tele-mem-detail"]) {
      els["tele-mem-detail"].textContent = `${formatGigabytes(mem.used)} / ${formatGigabytes(mem.total)}`;
    }

    const net = data.net || {};
    const interfaces = net.interfaces || {};
    const primaryName = net.primary || Object.keys(interfaces)[0] || "";
    const nicInfo = primaryName ? interfaces[primaryName] : null;
    if (els["strip-host-net"]) {
      els["strip-host-net"].textContent = nicInfo
        ? `↑${formatCompactRate(nicInfo.speed_tx)} ↓${formatCompactRate(nicInfo.speed_rx)}`
        : "";
    }
    if (els["tele-net-nic"]) els["tele-net-nic"].textContent = primaryName || "网络";
    if (els["tele-net-summary"]) {
      els["tele-net-summary"].textContent = nicInfo
        ? `↑ ${formatRate(nicInfo.speed_tx)} · ↓ ${formatRate(nicInfo.speed_rx)}`
        : "--";
    }

    const disk = data.disk || {};
    setMeter(els["tele-disk-bar"], els["tele-disk-pct"], parsePercent(disk.percent));
    if (els["tele-disk-detail"]) {
      els["tele-disk-detail"].textContent = `剩余 ${formatGigabytes(disk.free)} / ${formatGigabytes(disk.total)}`;
    }

    const battery = data.battery || {};
    if (els["tele-battery"]) {
      if (battery.present) {
        const pctText =
          battery.percent !== null && battery.percent !== undefined
            ? `${Math.round(Number(battery.percent))}%`
            : "--";
        const chargeText = battery.plugged === true ? "充电中" : battery.plugged === false ? "电池" : "";
        els["tele-battery"].textContent = chargeText ? `${pctText} · ${chargeText}` : pctText;
      } else {
        els["tele-battery"].textContent = "外接电源";
      }
    }

    const extraParts = [];
    const temps = data.temp && Array.isArray(data.temp.cpu) ? data.temp.cpu : [];
    const firstTemp = temps.length > 0 ? toFiniteNumber(temps[0]) : null;
    if (firstTemp !== null) extraParts.push(`CPU ${firstTemp.toFixed(1)}°C`);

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
        if (gpuUtil !== null) gpuMetrics.push(`${Math.round(gpuUtil)}%`);
        if (memUsed !== null && memTotal !== null && memTotal > 0) {
          const divisor = memTotal >= 10_000_000 ? 1024 ** 3 : 1024;
          gpuMetrics.push(`${(memUsed / divisor).toFixed(1)}/${(memTotal / divisor).toFixed(1)} GB`);
        }
        if (gpuTemp !== null) gpuMetrics.push(`${Math.round(gpuTemp)}°C`);
        extraParts.push(gpuMetrics.length > 0 ? `${gpuName} ${gpuMetrics.join(" ")}` : gpuName);
      }
    }

    if (els["tele-extra-row"] && els["tele-extra-text"]) {
      els["tele-extra-text"].textContent = extraParts.join(" · ");
      els["tele-extra-row"].hidden = extraParts.length === 0;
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
        col.className = "core-bar-col";
        const fill = document.createElement("div");
        fill.className = "core-bar-fill";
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
      fill.style.height = `${Math.max(8, pct).toFixed(0)}%`;
      const tone = percentTone(pct);
      fill.className = tone.fill ? `core-bar-fill ${tone.fill}` : "core-bar-fill";
    }
  }

  function renderTelemetryError(err) {
    if (els["tele-error-banner"]) els["tele-error-banner"].hidden = false;
    if (els["tele-error-text"]) {
      els["tele-error-text"].textContent = err ? err.message : "遥测暂不可用";
    }
  }

  function renderBoardStatus(data) {
    state.boardStatus = data;
    state.boardOnline = Boolean(data && data.online);

    const linkType = (data && data.link_type) || (state.boardOnline ? "usb" : "offline");
    const activeHost = (data && data.active_host) || "";

    if (els["board-conn-badge"]) {
      els["board-conn-badge"].dataset.state = state.boardOnline ? linkType : "offline";
      els["board-conn-badge"].title = activeHost ? `${activeHost} · 点击配置连接` : "点击配置设备连接";
    }
    if (els["board-conn-text"]) {
      if (!state.boardOnline) {
        els["board-conn-text"].textContent = "离线";
      } else {
        els["board-conn-text"].textContent = linkType === "usb" ? "USB" : "局域网";
      }
    }
    if (els["board-host-tag"]) {
      els["board-host-tag"].textContent = state.boardOnline ? (activeHost || linkType) : "离线";
    }
    if (els["board-offline-banner"]) {
      els["board-offline-banner"].hidden = state.boardOnline;
    }
    if (!state.boardOnline && els["board-offline-reason"]) {
      els["board-offline-reason"].textContent = (data && data.error) || "未检测到松果 CAM";
    }

    updatePairingEndpointsFromPlugins();
    if (els["pairing-dialog"] && els["pairing-dialog"].open) renderPairingQr();

    const health = (data && data.health) || null;
    if (!state.boardOnline || !health) {
      if (els["board-fg-app-text"]) els["board-fg-app-text"].textContent = "未连接";
      renderForegroundAppIcon("");
      if (els["strip-temp"]) els["strip-temp"].textContent = "--";
      if (els["strip-board-mem"]) els["strip-board-mem"].textContent = "--";
      if (els["strip-cmm"]) els["strip-cmm"].textContent = "--";
      setMeter(els["board-os-mem-bar"], els["board-os-mem-pct"], null);
      if (els["board-os-mem-detail"]) els["board-os-mem-detail"].textContent = "-- / -- MB";
      setMeter(els["board-cmm-bar"], els["board-cmm-pct"], null, { accentDefault: true });
      if (els["board-cmm-detail"]) els["board-cmm-detail"].textContent = "-- / -- MB";
      setMeter(els["board-disk-bar"], els["board-disk-pct"], null);
      if (els["board-disk-detail"]) els["board-disk-detail"].textContent = "-- / --";
      if (els["board-temp-value"]) els["board-temp-value"].textContent = "--";
      if (els["board-busy-badge"]) els["board-busy-badge"].textContent = "--";
      updateActionAvailability();
      return;
    }

    const fgApp = health.foreground_app || "launcher";
    const fgMeta = findAppMetaById(fgApp);
    const fgLabel = fgApp === "launcher" ? "桌面" : (fgMeta && (fgMeta.name_zh || fgMeta.name)) || fgApp;
    if (els["board-fg-app-text"]) els["board-fg-app-text"].textContent = fgLabel;
    if (els["board-fg-app"]) {
      els["board-fg-app"].title = fgApp === "launcher" ? "当前位于系统桌面" : `定位 ${fgLabel}`;
    }
    renderForegroundAppIcon(fgApp);

    const osUsed = toFiniteNumber(health.os_mem_used_mb);
    const osTotal = toFiniteNumber(health.os_mem_total_mb);
    const osPct = osTotal !== null && osTotal > 0 && osUsed !== null ? (osUsed / osTotal) * 100 : null;
    setMeter(els["board-os-mem-bar"], els["board-os-mem-pct"], osPct);
    if (els["strip-board-mem"]) {
      els["strip-board-mem"].textContent = osPct !== null ? `${Math.round(osPct)}%` : "--";
    }
    if (els["board-os-mem-detail"]) {
      els["board-os-mem-detail"].textContent =
        osUsed !== null && osTotal !== null && osTotal > 0
          ? `${Math.round(osUsed)} / ${Math.round(osTotal)} MB`
          : "-- / -- MB";
    }

    const cmmUsed = toFiniteNumber(health.cmm_used_mb);
    const cmmTotal = toFiniteNumber(health.cmm_total_mb);
    const cmmPct = cmmTotal !== null && cmmTotal > 0 && cmmUsed !== null ? (cmmUsed / cmmTotal) * 100 : null;
    setMeter(els["board-cmm-bar"], els["board-cmm-pct"], cmmPct, { accentDefault: true });
    if (els["strip-cmm"]) {
      els["strip-cmm"].textContent = cmmPct !== null ? `${Math.round(cmmPct)}%` : "--";
    }
    if (els["board-cmm-detail"]) {
      els["board-cmm-detail"].textContent =
        cmmUsed !== null && cmmTotal !== null && cmmTotal > 0
          ? `${Math.round(cmmUsed)} / ${Math.round(cmmTotal)} MB`
          : "-- / -- MB";
    }

    const tempVal = toFiniteNumber(health.cpu_temp_c);
    const tempClass = tempTone(tempVal);
    if (els["strip-temp"]) {
      els["strip-temp"].textContent = tempVal !== null ? `${Math.round(tempVal)}°C` : "--";
      els["strip-temp"].className = tempClass ? `strip-val ${tempClass}` : "strip-val";
    }
    if (els["board-temp-value"]) {
      els["board-temp-value"].textContent = tempVal !== null ? `${tempVal.toFixed(1)}°C` : "--";
      els["board-temp-value"].className = tempClass ? `metric-pct ${tempClass}` : "metric-pct";
    }

    const busyLock = health.busy_lock || {};
    if (els["board-busy-badge"]) {
      if (busyLock.exists && busyLock.alive) {
        els["board-busy-badge"].textContent = "AI 占用中";
        els["board-busy-badge"].className = "status-text tone-warn";
      } else if (busyLock.exists && !busyLock.alive) {
        els["board-busy-badge"].textContent = "残留锁";
        els["board-busy-badge"].className = "status-text tone-danger";
      } else {
        els["board-busy-badge"].textContent = "空闲";
        els["board-busy-badge"].className = "status-text tone-ok";
      }
    }

    setMeter(els["board-disk-bar"], els["board-disk-pct"], parsePercent(health.disk_percent));
    if (els["board-disk-detail"]) {
      els["board-disk-detail"].textContent =
        health.disk_used && health.disk_total ? `${health.disk_used} / ${health.disk_total}` : "-- / --";
    }

    updateActionAvailability();
  }

  /* ==================== 真实图标与离线 Canvas Lottie 引擎 ==================== */
  function createFallbackIconSvg(appId, group, sizePx = 20) {
    const idLower = String(appId || "").toLowerCase();
    const wrap = document.createElement("span");
    wrap.className = "app-icon-fallback";
    wrap.setAttribute("aria-hidden", "true");

    const svg = svgEl("svg", {
      viewBox: "0 0 24 24",
      width: sizePx,
      height: sizePx,
      fill: "none",
      stroke: "currentColor",
      "stroke-width": "1.7",
      "stroke-linecap": "round",
      "stroke-linejoin": "round",
    });

    if (idLower === "launcher") {
      svg.append(
        svgEl("rect", { x: 4, y: 4, width: 6.5, height: 6.5, rx: 1.6 }),
        svgEl("rect", { x: 13.5, y: 4, width: 6.5, height: 6.5, rx: 1.6 }),
        svgEl("rect", { x: 4, y: 13.5, width: 6.5, height: 6.5, rx: 1.6 }),
        svgEl("rect", { x: 13.5, y: 13.5, width: 6.5, height: 6.5, rx: 1.6 }),
      );
    } else if (idLower.includes("update")) {
      svg.append(
        svgEl("path", { d: "M20 12a8 8 0 1 1-2.3-5.6" }),
        svgEl("polyline", { points: "20 4 20 9 15 9" }),
      );
    } else if (group === "custom") {
      svg.append(
        svgEl("rect", { x: 4, y: 4, width: 16, height: 16, rx: 4 }),
        svgEl("rect", { x: 9, y: 9, width: 6, height: 6, rx: 1.2 }),
      );
    } else {
      svg.append(
        svgEl("rect", { x: 4, y: 4, width: 16, height: 16, rx: 4 }),
        svgEl("circle", { cx: 12, cy: 12, r: 3.2 }),
      );
    }

    wrap.append(svg);
    return wrap;
  }

  function fetchLottieJson(url) {
    if (!url) return Promise.resolve(null);
    if (state.icons.jsonCache.has(url)) return state.icons.jsonCache.get(url);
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
    if (typeof structuredClone === "function") return structuredClone(data);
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
      if (canvasHasVisiblePixels(hostEl)) return frame;
    }
    try {
      anim.goToAndStop(Math.round(total * 0.5), true);
    } catch {
      // 忽略
    }
    return Math.round(total * 0.5);
  }

  function syncLottiePlayback(entry) {
    if (!entry || !entry.anim || entry.destroyed) return;
    const panelHidden = Boolean(entry.gridEl && entry.gridEl.closest("[hidden]"));
    const shouldPlay =
      entry.visible
      && !panelHidden
      && (entry.hovered || entry.focused)
      && !prefersReducedMotion()
      && !document.hidden;
    try {
      if (shouldPlay) entry.anim.play();
      else entry.anim.goToAndStop(entry.staticFrame, true);
    } catch {
      // 忽略
    }
  }

  async function mountCardLottie(entry) {
    if (!entry || entry.loading || entry.anim || entry.destroyed) return;
    if (typeof window.lottie === "undefined" || typeof window.lottie.loadAnimation !== "function") return;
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
      entry.slotEl.replaceChildren(createFallbackIconSvg(entry.appId, entry.group, 20));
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
          if (entry.visible && !entry.anim) {
            void mountCardLottie(entry);
          } else {
            syncLottiePlayback(entry);
          }
        }
      },
      { rootMargin: "120px" },
    );
    return state.icons.observer;
  }

  function destroyGridLotties(gridEl) {
    if (!gridEl) return;
    const observer = state.icons.observer;
    for (const [slotEl, entry] of Array.from(state.icons.lottieEntries.entries())) {
      if (entry.gridEl !== gridEl) continue;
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
        slot.replaceChildren(createFallbackIconSvg(appId, group, 20));
      });
      slot.append(img);
      return slot;
    }

    if (iconType === "lottie" && iconUrl) {
      slot.append(createFallbackIconSvg(appId, group, 20));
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
        if (!entry.anim && entry.visible) void mountCardLottie(entry);
        else syncLottiePlayback(entry);
      });
      cardEl.addEventListener("mouseleave", () => {
        entry.hovered = false;
        syncLottiePlayback(entry);
      });
      cardEl.addEventListener("focusin", () => {
        entry.focused = true;
        if (!entry.anim && entry.visible) void mountCardLottie(entry);
        else syncLottiePlayback(entry);
      });
      cardEl.addEventListener("focusout", (ev) => {
        if (ev.relatedTarget && cardEl.contains(ev.relatedTarget)) return;
        entry.focused = false;
        syncLottiePlayback(entry);
      });

      const observer = ensureLottieObserver();
      if (observer) observer.observe(slot);
      else {
        entry.visible = true;
        void mountCardLottie(entry);
      }
      return slot;
    }

    slot.append(createFallbackIconSvg(appId, group, 20));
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
    if (state.icons.fgKey === nextKey && !iconBox.hidden) return;
    state.icons.fgKey = nextKey;
    destroyFgLottie();
    iconBox.hidden = false;

    if (iconType === "image" && iconUrl) {
      const img = document.createElement("img");
      img.className = "fg-app-icon-img";
      img.src = iconUrl;
      img.alt = "";
      img.width = 16;
      img.height = 16;
      img.addEventListener("error", () => {
        if (state.icons.fgKey === nextKey) {
          iconBox.replaceChildren(createFallbackIconSvg(fgAppId, group, 12));
        }
      });
      iconBox.replaceChildren(img);
      return;
    }

    if (iconType === "lottie" && iconUrl && typeof window.lottie !== "undefined") {
      iconBox.replaceChildren(createFallbackIconSvg(fgAppId, group, 12));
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
          iconBox.replaceChildren(createFallbackIconSvg(fgAppId, group, 12));
        }
      });
      return;
    }

    iconBox.replaceChildren(createFallbackIconSvg(fgAppId, group, 12));
  }

  /* ==================== 应用列表与「桌面」3 列 FLIP 编排 ==================== */
  function matchesSearch(app, query) {
    if (!query) return true;
    const needle = query.toLowerCase();
    return [app.name_zh, app.name, app.id, app.author, app.desc].some(
      (f) => f && String(f).toLowerCase().includes(needle),
    );
  }

  function getAllAppsMap(payload = state.boardApps) {
    const map = new Map();
    const groups = (payload && payload.groups) || {};
    for (const key of GROUPS) {
      const list = Array.isArray(groups[key]) ? groups[key] : [];
      for (const item of list) {
        if (item && item.id) map.set(item.id, item);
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
      if (!seen.has(aid)) leftovers.push(app);
    }
    leftovers.sort((a, b) => {
      const ia = toFiniteNumber(a.desktop_index);
      const ib = toFiniteNumber(b.desktop_index);
      if (ia !== null && ib !== null && ia !== ib) return ia - ib;
      return String(a.id || "").localeCompare(String(b.id || ""));
    });
    for (const app of leftovers) order.push(app.id);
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

  function captureDesktopTileRects() {
    const rects = new Map();
    const stage = els["grid-desktop"];
    if (!stage || prefersReducedMotion()) return rects;
    for (const tile of stage.querySelectorAll(".desktop-tile[data-app-id]")) {
      rects.set(tile.dataset.appId, tile.getBoundingClientRect());
    }
    return rects;
  }

  function animateDesktopFlip(prevRects) {
    if (!prevRects || prevRects.size === 0 || prefersReducedMotion()) return;
    const stage = els["grid-desktop"];
    if (!stage) return;
    const animated = [];
    for (const tile of stage.querySelectorAll(".desktop-tile[data-app-id]")) {
      const oldRect = prevRects.get(tile.dataset.appId);
      if (!oldRect) continue;
      const newRect = tile.getBoundingClientRect();
      const dx = oldRect.left - newRect.left;
      const dy = oldRect.top - newRect.top;
      if (Math.abs(dx) < 1 && Math.abs(dy) < 1) continue;
      tile.style.transition = "none";
      tile.style.transform = `translate(${dx}px, ${dy}px)`;
      animated.push(tile);
    }
    if (animated.length === 0) return;
    void stage.offsetWidth;
    requestAnimationFrame(() => {
      for (const tile of animated) {
        tile.style.transition = "transform 260ms cubic-bezier(0.22, 1, 0.36, 1)";
        tile.style.transform = "";
        tile.addEventListener(
          "transitionend",
          () => {
            tile.style.transition = "";
          },
          { once: true },
        );
      }
    });
  }

  function setDesktopDraftOrder(nextOrder, { animate = true } = {}) {
    const prevRects = animate ? captureDesktopTileRects() : null;
    state.desktop.draftOrder = [...nextOrder];
    state.desktop.dirty = !arraysEqual(state.desktop.draftOrder, state.desktop.boardOrder);
    renderDesktopOrderPanel(state.boardApps);
    if (animate && prevRects) animateDesktopFlip(prevRects);
    updateActionAvailability();
    requestAnimationFrame(positionTabIndicator);
  }

  function moveDesktopAppToIndex(appId, targetIdx) {
    const list = [...state.desktop.draftOrder];
    const fromIdx = list.indexOf(appId);
    if (fromIdx === -1) return;
    const bounded = Math.max(0, Math.min(list.length - 1, targetIdx));
    if (bounded === fromIdx) return;
    const [item] = list.splice(fromIdx, 1);
    list.splice(bounded, 0, item);
    setDesktopDraftOrder(list, { animate: true });
  }

  function moveDesktopAppRelative(sourceId, targetId, placeAfter) {
    if (!sourceId || !targetId || sourceId === targetId) return;
    const list = [...state.desktop.draftOrder];
    const fromIdx = list.indexOf(sourceId);
    if (fromIdx === -1) return;
    list.splice(fromIdx, 1);
    const targetIdx = list.indexOf(targetId);
    if (targetIdx === -1) return;
    list.splice(placeAfter ? targetIdx + 1 : targetIdx, 0, sourceId);
    setDesktopDraftOrder(list, { animate: true });
  }

  function pinCustomAppsToFront() {
    if (!state.boardOnline || state.busyAction) return;
    const appMap = getAllAppsMap();
    const customIds = [];
    const others = [];
    for (const id of state.desktop.draftOrder) {
      const app = appMap.get(id);
      if (app && app.group === "custom") customIds.push(id);
      else others.push(id);
    }
    if (customIds.length === 0) {
      notify("info", "暂无自建应用", { log: false });
      return;
    }
    const nextOrder = [...customIds, ...others];
    if (arraysEqual(nextOrder, state.desktop.draftOrder)) {
      notify("info", "自建应用已在首屏最前", { log: false });
      return;
    }
    setDesktopDraftOrder(nextOrder, { animate: true });
  }

  function discardDesktopDraft() {
    if (!state.desktop.dirty) return;
    const prevRects = captureDesktopTileRects();
    state.desktop.draftOrder = [...state.desktop.boardOrder];
    state.desktop.dirty = false;
    renderDesktopOrderPanel(state.boardApps);
    animateDesktopFlip(prevRects);
    updateActionAvailability();
    requestAnimationFrame(positionTabIndicator);
  }

  function clearDesktopDropIndicators() {
    const stage = els["grid-desktop"];
    if (!stage) return;
    for (const tile of stage.querySelectorAll(".desktop-tile")) {
      tile.classList.remove("is-drop-before", "is-drop-after", "is-dragging");
    }
  }

  function createDesktopTile(app, draftRank, origRank, fgId, canReorder, stage) {
    const appId = String(app.id || "");
    const displayName = app.name_zh || app.name || appId;
    const isMoved = state.desktop.dirty && draftRank !== origRank;
    const isRunning = Boolean(app.running) || (fgId && appId === fgId);

    const tile = document.createElement("article");
    const classes = ["desktop-tile"];
    if (isRunning) classes.push("is-running");
    if (isMoved) classes.push("is-moved");
    tile.className = classes.join(" ");
    tile.dataset.appId = appId;
    tile.draggable = canReorder;
    tile.title = `${displayName} (${appId})`;

    const rank = document.createElement("span");
    rank.className = "desktop-tile-rank";
    rank.textContent = `#${draftRank}`;
    tile.append(rank);

    if (isRunning) {
      const runDot = document.createElement("span");
      runDot.className = "status-dot dot-ok desktop-tile-run-dot";
      runDot.setAttribute("aria-label", "运行中");
      tile.append(runDot);
    }

    const iconSlot = createAppIconSlot(app, tile, stage);
    const titleEl = document.createElement("h3");
    titleEl.className = "desktop-tile-title";
    titleEl.textContent = displayName;

    const actions = document.createElement("div");
    actions.className = "desktop-tile-overlay-actions";

    const makeActBtn = (symbol, label, actionName, disabled, onClick, extraClass = "") => {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = extraClass ? `tile-act-btn ${extraClass}` : "tile-act-btn";
      btn.textContent = symbol;
      btn.title = label;
      btn.setAttribute("aria-label", label);
      btn.dataset.desktopAction = actionName;
      btn.disabled = disabled;
      btn.addEventListener("click", (ev) => {
        ev.stopPropagation();
        onClick(btn);
      });
      return btn;
    };

    actions.append(
      makeActBtn("⇡", `置顶 ${displayName}`, "pin", !canReorder || draftRank === 1, () => moveDesktopAppToIndex(appId, 0)),
      makeActBtn("←", `前移 ${displayName}`, "prev", !canReorder || draftRank === 1, () => moveDesktopAppToIndex(appId, draftRank - 2)),
      makeActBtn("→", `后移 ${displayName}`, "next", !canReorder || draftRank === state.desktop.draftOrder.length, () => moveDesktopAppToIndex(appId, draftRank)),
      makeActBtn("▶", `启动 ${displayName}`, "launch", state.busyAction || !state.boardOnline, (btn) => handleLaunchApp(app, btn), "tile-act-launch"),
    );

    if (canReorder) {
      tile.addEventListener("dragstart", (event) => {
        state.desktop.dragAppId = appId;
        tile.classList.add("is-dragging");
        if (event.dataTransfer) {
          event.dataTransfer.effectAllowed = "move";
          try {
            event.dataTransfer.setData("text/plain", appId);
          } catch {
            // 忽略
          }
        }
      });
      tile.addEventListener("dragover", (event) => {
        const sourceId = state.desktop.dragAppId;
        if (!sourceId || sourceId === appId) return;
        event.preventDefault();
        if (event.dataTransfer) event.dataTransfer.dropEffect = "move";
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

    tile.append(iconSlot, titleEl, actions);
    return tile;
  }

  function renderDesktopOrderPanel(payload) {
    const stage = els["grid-desktop"];
    if (!stage) return;
    destroyGridLotties(stage);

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

    if (els["count-desktop"]) els["count-desktop"].textContent = String(filteredIds.length);
    if (els["tab-desktop"]) {
      els["tab-desktop"].classList.toggle("is-dimmed", isSearching && filteredIds.length === 0);
    }
    if (els["desktop-dirty-dot"]) els["desktop-dirty-dot"].hidden = !state.desktop.dirty;
    if (els["desktop-drift-banner"]) {
      els["desktop-drift-banner"].hidden = !(online && state.desktop.orderDrifted && !state.desktop.dirty);
    }
    if (els["desktop-order-toolbar"]) {
      els["desktop-order-toolbar"].classList.toggle("is-dirty", state.desktop.dirty);
    }
    if (els["desktop-order-status"]) {
      if (isSearching) {
        els["desktop-order-status"].textContent = "清空搜索后可拖拽排序";
      } else if (state.desktop.dirty) {
        const moved = countMovedItems(state.desktop.boardOrder, state.desktop.draftOrder);
        els["desktop-order-status"].textContent = `已调整 ${moved} 项`;
      } else {
        els["desktop-order-status"].textContent = "";
      }
    }

    if (!online) {
      const empty = document.createElement("div");
      empty.className = "empty-state";
      empty.textContent = "未连接到松果 CAM";
      stage.replaceChildren(empty);
      return;
    }

    if (filteredIds.length === 0) {
      const empty = document.createElement("div");
      empty.className = "empty-state";
      empty.textContent = isSearching ? `没有匹配「${state.searchQuery}」的应用` : "暂无应用";
      stage.replaceChildren(empty);
      return;
    }

    const boardPosMap = new Map();
    state.desktop.boardOrder.forEach((id, idx) => boardPosMap.set(id, idx + 1));
    const fgId = (payload && payload.foreground_app) || "";
    const canReorder = online && !isSearching && !state.busyAction;
    const frag = document.createDocumentFragment();

    if (!isSearching) {
      const firstIds = filteredIds.slice(0, DESKTOP_FIRST_SCREEN_COUNT);
      const restIds = filteredIds.slice(DESKTOP_FIRST_SCREEN_COUNT);

      // 用视觉分区框架替代长句分界文案：首屏 3×2 自然成框
      const firstZone = document.createElement("div");
      firstZone.className = "desktop-first-screen";
      const zoneHead = document.createElement("div");
      zoneHead.className = "desktop-zone-head";
      const zoneLabel = document.createElement("span");
      zoneLabel.className = "desktop-zone-label";
      zoneLabel.textContent = "首屏 · 3×2";
      zoneHead.append(zoneLabel);

      const firstGrid = document.createElement("div");
      firstGrid.className = "desktop-grid";
      firstIds.forEach((aid, idx) => {
        const app = appMap.get(aid);
        if (!app) return;
        firstGrid.append(createDesktopTile(app, idx + 1, boardPosMap.get(aid) || idx + 1, fgId, canReorder, stage));
      });
      firstZone.append(zoneHead, firstGrid);
      frag.append(firstZone);

      if (restIds.length > 0) {
        const restGrid = document.createElement("div");
        restGrid.className = "desktop-grid";
        restIds.forEach((aid, idx) => {
          const app = appMap.get(aid);
          if (!app) return;
          const rank = DESKTOP_FIRST_SCREEN_COUNT + idx + 1;
          restGrid.append(createDesktopTile(app, rank, boardPosMap.get(aid) || rank, fgId, canReorder, stage));
        });
        frag.append(restGrid);
      }
    } else {
      const searchGrid = document.createElement("div");
      searchGrid.className = "desktop-grid";
      filteredIds.forEach((aid) => {
        const app = appMap.get(aid);
        if (!app) return;
        const rank = state.desktop.draftOrder.indexOf(aid) + 1;
        searchGrid.append(createDesktopTile(app, rank, boardPosMap.get(aid) || rank, fgId, false, stage));
      });
      frag.append(searchGrid);
    }

    stage.replaceChildren(frag);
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
      if (els[`count-${key}`]) els[`count-${key}`].textContent = String(filteredMap[key].length);
      if (els[`tab-${key}`]) {
        els[`tab-${key}`].classList.toggle("is-dimmed", isSearching && filteredMap[key].length === 0);
      }
    }

    if (isSearching && GROUPS.includes(state.activeGroup) && filteredMap[state.activeGroup].length === 0) {
      const firstHit = GROUPS.find((key) => filteredMap[key].length > 0);
      if (firstHit) selectGroup(firstHit);
    }

    renderPluginsMenu(state.plugins);

    for (const key of GROUPS) {
      renderAppGroup(key, filteredMap[key], data);
    }
    renderDesktopOrderPanel(data);

    const currentFg = getCurrentForegroundApp();
    if (state.boardOnline && currentFg) {
      const fgMeta = findAppMetaById(currentFg);
      if (els["board-fg-app-text"]) {
        els["board-fg-app-text"].textContent =
          currentFg === "launcher" ? "桌面" : (fgMeta && (fgMeta.name_zh || fgMeta.name)) || currentFg;
      }
      renderForegroundAppIcon(currentFg);
    }

    updateActionAvailability();
    requestAnimationFrame(positionTabIndicator);
  }

  function updatePairingEndpointsFromPlugins() {
    const pairingPlugin = (state.plugins || []).find(
      (p) => p && p.pairing && (p.pairing.usb || p.pairing.lan),
    );
    const endpoints = (pairingPlugin && pairingPlugin.pairing) || {};
    if (els["endpoint-usb"]) els["endpoint-usb"].textContent = endpoints.usb || "未检测到";
    if (els["endpoint-lan"]) els["endpoint-lan"].textContent = endpoints.lan || "未检测到";
  }

  function createGearIconSvg() {
    const svg = svgEl("svg", {
      viewBox: "0 0 16 16",
      width: 14,
      height: 14,
      fill: "none",
      stroke: "currentColor",
      "stroke-width": "1.35",
      "stroke-linecap": "round",
      "stroke-linejoin": "round",
      "aria-hidden": "true",
    });
    svg.append(
      svgEl("circle", { cx: 8, cy: 8, r: 2.3 }),
      svgEl("path", {
        d: "M8 2.2v1.4M8 12.4v1.4M2.2 8h1.4M12.4 8h1.4M3.9 3.9l1 1M11.1 11.1l1 1M12.1 3.9l-1 1M4.9 11.1l-1 1",
      }),
    );
    return svg;
  }

  function renderPluginsMenu(plugins) {
    const list = els["plugins-menu-list"];
    if (!list) return;
    if (!Array.isArray(plugins) || plugins.length === 0) {
      const empty = document.createElement("div");
      empty.className = "plugin-menu-empty";
      empty.textContent = "暂无已发现插件";
      list.replaceChildren(empty);
      return;
    }

    const installedIds = new Set(getAllAppsMap().keys());
    const frag = document.createDocumentFragment();
    for (const plugin of plugins) {
      if (!plugin || !plugin.id) continue;
      const row = document.createElement("div");
      row.className = "plugin-menu-row";

      const canDeploy = plugin.available !== false && (plugin.has_board || plugin.kind === "external_command");
      const isInstalled = Boolean(plugin.board_app_id && installedIds.has(plugin.board_app_id));

      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "menu-item";
      btn.setAttribute("role", "menuitem");
      btn.dataset.pluginId = String(plugin.id);
      btn.dataset.canDeploy = canDeploy ? "true" : "false";
      btn.disabled = state.busyAction || !canDeploy || (plugin.kind === "native_app" && !state.boardOnline);

      const main = document.createElement("span");
      main.className = "menu-item-main";
      main.textContent = plugin.name || plugin.id;

      const sub = document.createElement("span");
      sub.className = "menu-item-sub";
      if (!canDeploy) {
        sub.textContent = "不可用";
      } else if (plugin.kind === "native_app") {
        sub.textContent = isInstalled ? "更新" : "部署";
      } else {
        sub.textContent = "外部部署";
      }

      btn.append(main, sub);
      btn.addEventListener("click", () => {
        closeAllMenus();
        void handleDeployPlugin(plugin, btn);
      });
      row.append(btn);

      if (Array.isArray(plugin.settings_schema) && plugin.settings_schema.length > 0) {
        const gearBtn = document.createElement("button");
        gearBtn.type = "button";
        gearBtn.className = "plugin-menu-gear";
        gearBtn.title = `配置 ${plugin.name || plugin.id}`;
        gearBtn.setAttribute("aria-label", `配置 ${plugin.name || plugin.id}`);
        gearBtn.append(createGearIconSvg());
        gearBtn.addEventListener("click", (ev) => {
          ev.stopPropagation();
          closeAllMenus();
          openPluginSettingsDialog(plugin);
        });
        row.append(gearBtn);
      }

      frag.append(row);
    }
    list.replaceChildren(frag);
  }

  function setPluginSettingsFeedback(tone, text) {
    const box = els["plugin-settings-feedback"];
    if (!box) return;
    if (!text) {
      box.hidden = true;
      box.textContent = "";
      box.className = "conn-feedback";
      return;
    }
    box.hidden = false;
    box.textContent = text;
    box.className = tone ? `conn-feedback is-${tone}` : "conn-feedback";
  }

  function openPluginSettingsDialog(plugin) {
    const dialog = els["plugin-settings-dialog"];
    const fieldsBox = els["plugin-settings-fields"];
    if (!dialog || !fieldsBox || typeof dialog.showModal !== "function") return;
    state.activeSettingsPluginId = plugin.id;
    if (els["plugin-settings-title"]) els["plugin-settings-title"].textContent = `${plugin.name || plugin.id} 设置`;
    if (els["plugin-settings-version"]) els["plugin-settings-version"].textContent = `v${plugin.version || "0.1.0"}`;
    setPluginSettingsFeedback("", "");

    const frag = document.createDocumentFragment();
    const values = plugin.settings || {};
    for (const field of plugin.settings_schema || []) {
      const wrap = document.createElement("div");
      wrap.className = "form-field";
      const inputId = `ps-${plugin.id}-${field.key}`;

      if (field.type === "boolean") {
        const checkLabel = document.createElement("label");
        checkLabel.className = "check-row";
        const cb = document.createElement("input");
        cb.type = "checkbox";
        cb.id = inputId;
        cb.dataset.settingKey = field.key;
        cb.dataset.settingType = field.type;
        cb.checked = Boolean(values[field.key] ?? field.default);
        const span = document.createElement("span");
        span.textContent = field.label || field.key;
        checkLabel.append(cb, span);
        wrap.append(checkLabel);
      } else {
        const label = document.createElement("label");
        label.className = "form-label";
        label.htmlFor = inputId;
        label.textContent = field.label || field.key;

        const input = document.createElement("input");
        input.id = inputId;
        input.className = "form-input";
        input.dataset.settingKey = field.key;
        input.dataset.settingType = field.type;
        if (field.placeholder) input.placeholder = field.placeholder;

        const curVal = values[field.key] !== undefined ? values[field.key] : field.default;
        if (field.type === "number" || field.type === "integer") {
          input.type = "number";
          if (field.min !== null && field.min !== undefined) input.min = String(field.min);
          if (field.max !== null && field.max !== undefined) input.max = String(field.max);
          if (field.step !== null && field.step !== undefined) input.step = String(field.step);
          input.value = curVal !== null && curVal !== undefined ? String(curVal) : "";
        } else if (field.type === "string_list") {
          input.type = "text";
          input.value = Array.isArray(curVal) ? curVal.join(", ") : String(curVal || "");
        } else {
          input.type = "text";
          input.value = curVal !== null && curVal !== undefined ? String(curVal) : "";
        }
        wrap.append(label, input);
      }

      if (field.description) {
        const desc = document.createElement("p");
        desc.className = "plugin-setting-desc";
        desc.textContent = field.description;
        wrap.append(desc);
      }
      frag.append(wrap);
    }

    fieldsBox.replaceChildren(frag);
    if (!dialog.open) dialog.showModal();
  }

  async function handlePluginSettingsSubmit(event) {
    event.preventDefault();
    const pluginId = state.activeSettingsPluginId;
    const fieldsBox = els["plugin-settings-fields"];
    if (!pluginId || !fieldsBox) return;

    const payload = {};
    for (const input of fieldsBox.querySelectorAll("[data-setting-key]")) {
      const key = input.dataset.settingKey;
      const type = input.dataset.settingType;
      if (type === "boolean") {
        payload[key] = Boolean(input.checked);
      } else if (type === "integer") {
        payload[key] = Number.parseInt(input.value, 10);
      } else if (type === "number") {
        payload[key] = Number.parseFloat(input.value);
      } else if (type === "string_list") {
        payload[key] = input.value
          .split(",")
          .map((s) => s.trim())
          .filter(Boolean);
      } else {
        payload[key] = input.value.trim();
      }
    }

    if (els["btn-plugin-settings-save"]) els["btn-plugin-settings-save"].disabled = true;
    try {
      const res = await apiRequest(`/api/plugins/${encodeURIComponent(pluginId)}/settings`, {
        method: "PUT",
        body: { settings: payload },
        timeoutMs: 10000,
      });
      notify("ok", (res && res.message) || "插件配置已保存");
      if (els["plugin-settings-dialog"] && els["plugin-settings-dialog"].open) {
        els["plugin-settings-dialog"].close();
      }
      await Promise.all([refreshPlugins(), fetchTelemetryOnce()]);
    } catch (err) {
      setPluginSettingsFeedback("error", err.message || "保存失败");
    } finally {
      if (els["btn-plugin-settings-save"]) els["btn-plugin-settings-save"].disabled = false;
    }
  }

  function createTrashIconSvg() {
    const svg = svgEl("svg", {
      viewBox: "0 0 16 16",
      width: 13,
      height: 13,
      fill: "none",
      stroke: "currentColor",
      "stroke-width": "1.35",
      "stroke-linecap": "round",
      "stroke-linejoin": "round",
      "aria-hidden": "true",
    });
    svg.append(
      svgEl("path", { d: "M2.8 4.4h10.4M6 4.4V3.1a.9.9 0 0 1 .9-.9h2.2a.9.9 0 0 1 .9.9v1.3" }),
      svgEl("path", { d: "M4.3 4.4 5 12.8a1 1 0 0 0 1 .9h4a1 1 0 0 0 1-.9l.7-8.4" }),
    );
    return svg;
  }

  function renderAppGroup(groupKey, filtered, payload) {
    const grid = els[`grid-${groupKey}`];
    if (!grid) return;
    destroyGridLotties(grid);

    if (!payload || !payload.online) {
      const empty = document.createElement("div");
      empty.className = "empty-state";
      empty.textContent = "未连接到松果 CAM";
      grid.replaceChildren(empty);
      return;
    }

    if (filtered.length === 0) {
      const empty = document.createElement("div");
      empty.className = "empty-state";
      empty.textContent = state.searchQuery
        ? `没有匹配「${state.searchQuery}」的应用`
        : groupKey === "custom"
          ? "暂无自建应用，可通过右上角「部署」安装"
          : "暂无应用";
      grid.replaceChildren(empty);
      return;
    }

    const fgId = payload.foreground_app || "";
    const frag = document.createDocumentFragment();

    for (const app of filtered) {
      const isRunning = Boolean(app.running) || (fgId && app.id === fgId);
      const isRemovable = app.removable === true && app.group === "custom";
      const displayName = app.name_zh || app.name || app.id;

      const card = document.createElement("article");
      card.className = isRunning ? "app-card is-running" : "app-card";
      card.dataset.appId = String(app.id || "");
      if (app.desc) card.title = app.desc;

      const iconSlot = createAppIconSlot(app, card, grid);

      const main = document.createElement("div");
      main.className = "app-card-main";

      const titleRow = document.createElement("div");
      titleRow.className = "app-title-row";

      const titleEl = document.createElement("h3");
      titleEl.className = "app-title";
      titleEl.textContent = displayName;
      titleRow.append(titleEl);

      if (isRunning) {
        const dot = document.createElement("span");
        dot.className = "status-dot dot-ok";
        dot.title = "运行中";
        titleRow.append(dot);
      }

      const subRow = document.createElement("div");
      subRow.className = "app-sub-row";

      const desktopIdx = toFiniteNumber(app.desktop_index);
      if (desktopIdx !== null && desktopIdx > 0) {
        const rank = document.createElement("span");
        rank.className =
          desktopIdx <= DESKTOP_FIRST_SCREEN_COUNT
            ? "desktop-rank-badge is-first-screen"
            : "desktop-rank-badge";
        rank.textContent = `#${desktopIdx}`;
        subRow.append(rank);
      }

      const idCode = document.createElement("code");
      idCode.className = "app-id-code";
      idCode.textContent = String(app.id || "");
      subRow.append(idCode);

      main.append(titleRow, subRow);

      const actions = document.createElement("div");
      actions.className = "app-card-actions";

      if (isRemovable) {
        const removeBtn = document.createElement("button");
        removeBtn.type = "button";
        removeBtn.className = "btn btn-ghost btn-remove-icon";
        removeBtn.title = `卸载 ${displayName}`;
        removeBtn.setAttribute("aria-label", `卸载 ${displayName}`);
        removeBtn.disabled = state.busyAction || !state.boardOnline;
        removeBtn.dataset.action = "remove";
        removeBtn.append(createTrashIconSvg());
        removeBtn.addEventListener("click", () => handleUninstallApp(app, removeBtn));
        actions.append(removeBtn);
      }

      const launchBtn = document.createElement("button");
      launchBtn.type = "button";
      launchBtn.className = "btn btn-xs btn-secondary";
      launchBtn.textContent = isRunning ? "重拉" : "启动";
      launchBtn.disabled = state.busyAction || !state.boardOnline;
      launchBtn.dataset.action = "launch";
      launchBtn.addEventListener("click", () => handleLaunchApp(app, launchBtn));
      actions.append(launchBtn);

      card.append(iconSlot, main, actions);
      frag.append(card);
    }

    grid.replaceChildren(frag);
  }

  function jumpToForegroundAppCard() {
    const fgId = getCurrentForegroundApp();
    if (!fgId || fgId === "launcher") {
      selectGroup("desktop");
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
    if (!targetGroup) return;

    if (state.searchQuery) {
      const targetApp = groups[targetGroup].find((a) => a && a.id === fgId);
      if (targetApp && !matchesSearch(targetApp, state.searchQuery)) {
        clearSearch({ restoreGroup: false });
      }
    }

    selectGroup(targetGroup);
    const grid = els[`grid-${targetGroup}`];
    if (!grid) return;
    let matchedCard = null;
    for (const card of grid.querySelectorAll(".app-card")) {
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
    setTimeout(() => matchedCard.classList.remove("is-focus-pulse"), 800);
  }

  /* ==================== 可用态统一管控 ==================== */
  function updateActionAvailability() {
    const online = state.boardOnline;
    const busy = state.busyAction;

    if (els["btn-refresh"]) els["btn-refresh"].disabled = busy;
    if (els["btn-reboot"]) els["btn-reboot"].disabled = busy || !online;
    if (els["btn-poweroff"]) els["btn-poweroff"].disabled = busy || !online;
    if (els["btn-deploy-menu"]) els["btn-deploy-menu"].disabled = busy;

    const fgApp = getCurrentForegroundApp();
    const onLauncher = !fgApp || fgApp === "launcher";
    if (els["btn-stop-fg"]) {
      els["btn-stop-fg"].hidden = !online || onLauncher;
      els["btn-stop-fg"].disabled = busy || !online || onLauncher;
    }
    if (els["btn-mirror-home"]) {
      els["btn-mirror-home"].disabled = busy || !online || onLauncher;
    }

    if (els["btn-func-short"]) els["btn-func-short"].disabled = !online || state.mirror.funcBusy;
    if (els["btn-func-long"]) els["btn-func-long"].disabled = !online || state.mirror.funcBusy;
    if (els["btn-mirror-snapshot"]) els["btn-mirror-snapshot"].disabled = !online || state.mirror.snapshotBusy;
    if (!online && state.mirror.funcLongPhase === "armed") resetFuncLongArm();

    const customApps = (state.boardApps && state.boardApps.groups && state.boardApps.groups.custom) || [];
    if (els["btn-cleanup-custom"]) {
      els["btn-cleanup-custom"].disabled = busy || !online || customApps.length === 0;
    }

    if (els["plugins-menu-list"]) {
      for (const btn of els["plugins-menu-list"].querySelectorAll("button[data-plugin-id]")) {
        const plugin = (state.plugins || []).find((p) => p.id === btn.dataset.pluginId);
        const needOnline = plugin && plugin.kind === "native_app";
        btn.disabled = busy || btn.dataset.canDeploy === "false" || (needOnline && !online);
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
    if (els["btn-desktop-reset"]) {
      els["btn-desktop-reset"].disabled = busy || !online || !hasDesktopApps;
    }
    if (els["btn-desktop-discard"]) {
      els["btn-desktop-discard"].hidden = !state.desktop.dirty;
      els["btn-desktop-discard"].disabled = busy || !state.desktop.dirty;
    }
    if (els["btn-desktop-save"]) {
      els["btn-desktop-save"].hidden = !state.desktop.dirty;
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
      const idx = state.desktop.draftOrder.indexOf(tile ? tile.dataset.appId : "");
      if (act === "pin" || act === "prev") btn.disabled = idx <= 0;
      else if (act === "next") btn.disabled = idx < 0 || idx >= state.desktop.draftOrder.length - 1;
    }
  }

  function beginButtonBusy(btn, busyText) {
    if (!btn) return () => {};
    const savedNodes = Array.from(btn.childNodes).map((n) => n.cloneNode(true));
    btn.classList.add("is-busy");
    btn.setAttribute("aria-busy", "true");
    if (busyText && btn.tagName === "BUTTON" && !btn.classList.contains("btn-remove-icon")) {
      btn.textContent = busyText;
    }
    return () => {
      btn.classList.remove("is-busy");
      btn.removeAttribute("aria-busy");
      if (busyText && btn.tagName === "BUTTON" && !btn.classList.contains("btn-remove-icon")) {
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
    appendLog("info", label);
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

  /* ==================== 前台收敛与双向联动 ==================== */
  function showMirrorSwitchBanner(text) {
    if (els["mirror-switch-text"] && text) els["mirror-switch-text"].textContent = text;
    if (els["mirror-switch-banner"]) els["mirror-switch-banner"].hidden = false;
  }

  function hideMirrorSwitchBanner() {
    if (els["mirror-switch-banner"]) els["mirror-switch-banner"].hidden = true;
  }

  function cancelForegroundConvergence() {
    state.convergenceToken += 1;
    for (const tid of state.convergenceTimers) clearTimeout(tid);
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
          if (state.mirror.lastServerState !== "switching") hideMirrorSwitchBanner();
          const appsFg = (state.boardApps && state.boardApps.foreground_app) || "";
          if (appsFg !== currentFg) await refreshBoardApps();
          return;
        }
        if (idx === CONVERGENCE_DELAYS_MS.length - 1 && state.mirror.lastServerState !== "switching") {
          hideMirrorSwitchBanner();
        }
      }, delayMs);
      state.convergenceTimers.push(tid);
    });
  }

  function focusMirrorForAppSwitch(displayName, expectedAppId) {
    if (state.mirror.autoOpen && !state.mirror.expanded) {
      setMirrorExpanded(true);
    }
    if (state.mirror.expanded) {
      showMirrorSwitchBanner(`切换至 ${displayName}…`);
    }
    waitForForegroundConvergence(expectedAppId);
  }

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
        notify("info", "等待超时，可稍后手动刷新");
        return;
      }
      await refreshBoardStatus({ syncAppsOnChange: false });
      if (!state.boardOnline) {
        state.rebootSawOffline = true;
      } else if (state.rebootSawOffline || elapsed >= 8000) {
        stopRebootRecoveryProbe();
        await refreshBoardApps();
        notify("ok", "松果 CAM 已恢复在线");
        return;
      }
      state.rebootProbeTimer = setTimeout(tick, REBOOT_PROBE_INTERVAL_MS);
    };

    state.rebootProbeTimer = setTimeout(tick, REBOOT_PROBE_INTERVAL_MS);
  }

  /* ==================== 动作处理器 ==================== */
  async function handleLaunchApp(app, triggerBtn = null) {
    const displayName = app.name_zh || app.name || app.id;
    await withBoardAction(
      `启动 ${displayName}`,
      async () => {
        await apiRequest(`/api/board/apps/${encodeURIComponent(app.id)}/launch`, { method: "POST" });
        notify("ok", `已启动 ${displayName}`);
        focusMirrorForAppSwitch(displayName, app.id);
        await refreshBoardAll();
      },
      { triggerBtn, busyText: "…" },
    );
  }

  async function handleStopForeground(triggerBtn = null) {
    await withBoardAction(
      "返回桌面",
      async () => {
        await apiRequest("/api/board/apps/stop", { method: "POST" });
        notify("ok", "已返回桌面");
        focusMirrorForAppSwitch("桌面", "launcher");
        await refreshBoardAll();
      },
      { triggerBtn, busyText: "…" },
    );
  }

  async function handleDeployPlugin(plugin, triggerBtn = null) {
    const label = plugin.name || plugin.id;
    const isNative = plugin.kind === "native_app";
    await withBoardAction(
      `部署 ${label}`,
      async () => {
        const res = await apiRequest(`/api/plugins/${encodeURIComponent(plugin.id)}/deploy`, {
          method: "POST",
          body: { launch: isNative },
          timeoutMs: isNative ? 60000 : 120000,
        });
        notify("ok", (res && res.message) || `${label} 已部署`);
        if (isNative && plugin.board_app_id) {
          focusMirrorForAppSwitch(label, plugin.board_app_id);
        }
        await refreshBoardAll();
      },
      { triggerBtn },
    );
  }

  async function handleUninstallApp(app, triggerBtn = null) {
    const displayName = app.name_zh || app.name || app.id;
    const confirmed = await requestConfirmation({
      title: `卸载「${displayName}」？`,
      message: "将从松果 CAM 删除该自建应用，此操作不可撤销。",
      confirmLabel: "卸载",
      confirmTone: "danger",
    });
    if (!confirmed) return;

    await withBoardAction(
      `卸载 ${displayName}`,
      async () => {
        await apiRequest(`/api/board/apps/${encodeURIComponent(app.id)}`, { method: "DELETE" });
        notify("ok", `已卸载 ${displayName}`);
        await refreshBoardAll();
      },
      { triggerBtn },
    );
  }

  async function handleCleanupCustom() {
    const customApps = (state.boardApps && state.boardApps.groups && state.boardApps.groups.custom) || [];
    const names = customApps.map((a) => a.name_zh || a.name || a.id).join("、");
    const confirmed = await requestConfirmation({
      title: `清理全部 ${customApps.length} 个自建应用？`,
      message: "仅移除自建应用，不影响系统与面壁预装应用。",
      detail: names || "",
      confirmLabel: "确认清理",
      confirmTone: "danger",
    });
    if (!confirmed) return;

    await withBoardAction("清理自建应用", async () => {
      const res = await apiRequest("/api/board/cleanup", { method: "POST" });
      const removed = Array.isArray(res.removed) ? res.removed.length : 0;
      notify("ok", `已清理 ${removed} 个自建应用`);
      await refreshBoardAll();
    });
  }

  async function handlePowerAction(action) {
    const isReboot = action === "reboot";
    const confirmed = await requestConfirmation({
      title: isReboot ? "重启松果 CAM？" : "安全关机松果 CAM？",
      message: isReboot
        ? "设备将先同步磁盘再重启，约 20–30 秒后自动恢复连接。"
        : "设备将同步磁盘后关机，请待屏幕熄灭后再断电。",
      confirmLabel: isReboot ? "重启" : "关机",
      confirmTone: isReboot ? "warn" : "danger",
    });
    if (!confirmed) return;

    await withBoardAction(isReboot ? "重启设备" : "安全关机", async () => {
      await apiRequest("/api/board/power", { method: "POST", body: { action } });
      if (!isReboot) {
        stopRebootRecoveryProbe();
        if (state.mirror.expanded) setMirrorExpanded(false);
        notify("ok", "已发送关机指令，请待熄屏后断电");
        setTimeout(() => refreshBoardStatus({ syncAppsOnChange: true }), 2500);
      } else {
        if (state.mirror.expanded) {
          disconnectMirror("设备正在重启…", { markSleeping: false });
        }
        notify("ok", "正在重启，等待重新上线…");
        startRebootRecoveryProbe();
      }
    });
  }

  async function handleSaveDesktopOrder(triggerBtn = null, overrideOrder = null) {
    const targetOrder =
      Array.isArray(overrideOrder) && overrideOrder.length > 0
        ? overrideOrder
        : state.desktop.draftOrder;
    if (!targetOrder || targetOrder.length === 0) return;

    await withBoardAction(
      overrideOrder ? "恢复已保存桌面顺序" : "同步桌面顺序",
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
        notify("ok", res.launcher_reloaded ? "桌面顺序已更新" : "桌面顺序已保存，返回桌面后生效");
        if (res.launcher_reloaded && state.mirror.expanded) {
          showMirrorSwitchBanner("重载桌面…");
          waitForForegroundConvergence("launcher");
        }
        await refreshBoardAll();
      },
      { triggerBtn: triggerBtn || els["btn-desktop-save"], busyText: "同步中…" },
    );
  }

  async function handleResetDesktopOrder(triggerBtn = null) {
    const confirmed = await requestConfirmation({
      title: "恢复默认桌面顺序？",
      message: "将按系统默认规则重排图标并清除本地排序记忆，不影响已安装应用。",
      confirmLabel: "恢复默认",
      confirmTone: "warn",
    });
    if (!confirmed) return;

    await withBoardAction(
      "恢复默认桌面顺序",
      async () => {
        const res = await apiRequest("/api/board/apps/order/reset", {
          method: "POST",
          body: { reload_launcher: true },
          timeoutMs: 25000,
        });
        state.desktop.dirty = false;
        state.desktop.orderDrifted = false;
        state.desktop.savedOrder = [];
        notify("ok", "已恢复默认桌面顺序");
        if (res.launcher_reloaded && state.mirror.expanded) {
          showMirrorSwitchBanner("重载桌面…");
          waitForForegroundConvergence("launcher");
        }
        await refreshBoardAll();
      },
      { triggerBtn: triggerBtn || els["btn-desktop-reset"], busyText: "恢复中…" },
    );
  }

  /* ==================== 轮询同步 ==================== */
  async function refreshPlugins() {
    try {
      const data = await apiRequest("/api/plugins", { timeoutMs: 8000 });
      state.plugins = Array.isArray(data && data.plugins) ? data.plugins : [];
      renderPluginsMenu(state.plugins);
      updatePairingEndpointsFromPlugins();
      if (els["pairing-dialog"] && els["pairing-dialog"].open) renderPairingQr();
    } catch (err) {
      appendLog("error", `读取插件列表失败：${err.message || err}`);
    }
  }

  async function fetchTelemetryOnce() {
    const hasMonitor =
      state.plugins.length === 0 || state.plugins.some((p) => p && p.id === "sys_monitor" && p.has_host);
    if (!hasMonitor) return;
    try {
      const data = await apiRequest("/api/plugins/sys_monitor/telemetry", { timeoutMs: 4000 });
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
      (state.boardStatus && state.boardStatus.health && state.boardStatus.health.foreground_app) || "";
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
        error: err.message || "无法连接松果 CAM",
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
      });
      appendLog("error", `读取应用失败：${err.message || err}`);
    }
  }

  async function refreshBoardAll() {
    await Promise.all([refreshBoardStatus(), refreshBoardApps(), refreshPlugins()]);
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

  /* ==================== 滑动胶囊 Tab 指示器与搜索 ==================== */
  function positionTabIndicator() {
    const indicator = els["tab-indicator"];
    const activeTab = els[`tab-${state.activeGroup}`];
    if (!indicator || !activeTab) return;
    const left = activeTab.offsetLeft;
    const width = activeTab.offsetWidth;
    if (width <= 0) return;
    indicator.style.transform = `translateX(${left}px)`;
    indicator.style.width = `${width}px`;
    indicator.classList.add("is-ready");
  }

  function selectGroup(groupKey, options = {}) {
    const { focusTab = false } = options;
    if (!ALL_TABS.includes(groupKey)) return;
    state.activeGroup = groupKey;

    if (els["app-tablist"]) {
      for (const btn of els["app-tablist"].querySelectorAll('[role="tab"]')) {
        const selected = btn.dataset.group === groupKey;
        btn.setAttribute("aria-selected", selected ? "true" : "false");
        btn.tabIndex = selected ? 0 : -1;
        if (selected && focusTab) btn.focus();
      }
    }

    for (const key of ALL_TABS) {
      const panel = els[`panel-${key}`];
      if (panel) panel.hidden = key !== groupKey;
    }

    positionTabIndicator();
    pauseAllCardLotties();
  }

  function clearSearch(options = {}) {
    const { restoreGroup = true, focusInput = false } = options;
    if (els["app-search-input"]) els["app-search-input"].value = "";
    state.searchQuery = "";
    if (els["btn-search-clear"]) els["btn-search-clear"].hidden = true;
    if (restoreGroup && state.preSearchGroup) {
      const prev = state.preSearchGroup;
      state.preSearchGroup = null;
      selectGroup(prev);
    } else {
      state.preSearchGroup = null;
    }
    if (state.boardApps) renderBoardApps(state.boardApps);
    if (focusInput && els["app-search-input"]) els["app-search-input"].focus();
  }

  function setupTabs() {
    const tablist = els["app-tablist"];
    if (!tablist) return;
    const tabs = Array.from(tablist.querySelectorAll('[role="tab"]'));

    for (const tab of tabs) {
      tab.addEventListener("click", () => {
        if (!state.searchQuery) state.preSearchGroup = null;
        selectGroup(tab.dataset.group);
      });
    }

    tablist.addEventListener("keydown", (event) => {
      const idx = tabs.indexOf(document.activeElement);
      if (idx === -1) return;
      let nextIdx = idx;
      if (event.key === "ArrowRight") nextIdx = (idx + 1) % tabs.length;
      else if (event.key === "ArrowLeft") nextIdx = (idx - 1 + tabs.length) % tabs.length;
      else if (event.key === "Home") nextIdx = 0;
      else if (event.key === "End") nextIdx = tabs.length - 1;
      else return;
      event.preventDefault();
      selectGroup(tabs[nextIdx].dataset.group, { focusTab: true });
    });

    window.addEventListener("resize", () => requestAnimationFrame(positionTabIndicator));
  }

  /* ==================== 剪贴板复制 ==================== */
  function legacyCopy(text) {
    const field = document.createElement("textarea");
    field.value = text;
    field.setAttribute("readonly", "");
    field.style.position = "fixed";
    field.style.opacity = "0";
    document.body.append(field);
    field.select();
    try {
      return document.execCommand("copy");
    } finally {
      field.remove();
    }
  }

  function reportCopy(button, ok, customMsg = "") {
    const tip = button.nextElementSibling;
    clearTimeout(copyTimers.get(button));
    button.removeAttribute("data-copied");
    button.removeAttribute("data-failed");
    const msg = customMsg || (ok ? "已复制" : "复制失败");
    if (tip) {
      button.setAttribute(ok ? "data-copied" : "data-failed", "");
      tip.textContent = msg;
    }
    copyTimers.set(
      button,
      setTimeout(() => {
        button.removeAttribute("data-copied");
        button.removeAttribute("data-failed");
        if (tip) tip.textContent = "";
      }, 1800),
    );
  }

  async function handleCopyButton(button) {
    const target = button.dataset.copyTarget ? byId(button.dataset.copyTarget) : null;
    const text = target ? target.textContent.trim() : "";
    if (!text || !text.startsWith("http")) {
      reportCopy(button, false, "不可用");
      return;
    }
    try {
      if (navigator.clipboard && typeof navigator.clipboard.writeText === "function") {
        await navigator.clipboard.writeText(text);
      } else if (!legacyCopy(text)) {
        throw new Error("unavailable");
      }
      reportCopy(button, true, "已复制");
    } catch {
      reportCopy(button, legacyCopy(text));
    }
  }

  /* ==================== 触控 FX 叠层与远程屏幕 ==================== */
  function getPineaDeckHotspotHint(x, y) {
    if (getCurrentForegroundApp() !== "pinea_deck") return "";
    if (y < 48 && x < 588) return "切换视图";
    if (x >= 588 && y < 48) return "设置";
    if (x >= 10 && x <= 314 && y >= 270 && y <= 468) return "切换网卡";
    return "";
  }

  function updateCoordHud(x, y) {
    const coordEl = els["mirror-coord-text"];
    if (!coordEl) return;
    if (x === null || y === null) {
      coordEl.hidden = true;
      return;
    }
    const hotspot = getPineaDeckHotspotHint(x, y);
    coordEl.textContent = hotspot ? `${x}, ${y} · ${hotspot}` : `${x}, ${y}`;
    coordEl.hidden = false;
  }

  function clearFxCanvas() {
    const fxCanvas = els["mirror-fx-canvas"];
    if (!fxCanvas) return;
    const ctx = fxCanvas.getContext("2d");
    if (ctx) ctx.clearRect(0, 0, fxCanvas.width, fxCanvas.height);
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
        const isLong = now - fx.downTs >= FX_LONG_PRESS_MS;
        ctx.beginPath();
        ctx.arc(fx.x, fx.y, isLong ? 12 : 8, 0, Math.PI * 2);
        ctx.fillStyle = isLong ? "rgba(251, 191, 36, 0.36)" : "rgba(120, 152, 255, 0.36)";
        ctx.fill();
        ctx.lineWidth = 2;
        ctx.strokeStyle = isLong ? "#fbbf24" : "#7898ff";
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

    if (fx.trail.length >= 2 && fadeFactor > 0) {
      ctx.lineCap = "round";
      ctx.lineJoin = "round";
      for (let i = 1; i < fx.trail.length; i += 1) {
        const p0 = fx.trail[i - 1];
        const p1 = fx.trail[i];
        const alpha = Math.max(0, 1 - (now - p1.ts) / 420) * (i / fx.trail.length) * 0.72 * fadeFactor;
        if (alpha <= 0.02) continue;
        ctx.beginPath();
        ctx.moveTo(p0.x, p0.y);
        ctx.lineTo(p1.x, p1.y);
        ctx.lineWidth = 2 + (i / fx.trail.length) * 3;
        ctx.strokeStyle = `rgba(120, 152, 255, ${alpha.toFixed(3)})`;
        ctx.stroke();
      }
    }

    const nextRipples = [];
    for (const r of fx.ripples) {
      const progress = (now - r.startTs) / r.durationMs;
      if (progress >= 1) continue;
      nextRipples.push(r);
      ctx.beginPath();
      ctx.arc(r.x, r.y, 8 + progress * 32, 0, Math.PI * 2);
      ctx.lineWidth = 2 * (1 - progress * 0.4);
      ctx.strokeStyle = `rgba(120, 152, 255, ${((1 - progress) * 0.78).toFixed(3)})`;
      ctx.stroke();
    }
    fx.ripples = nextRipples;

    if (fx.pointerDown || (fx.fadeOutStartTs > 0 && fadeFactor > 0)) {
      const heldMs = now - fx.downTs;
      const isLong = fx.pointerDown && heldMs >= FX_LONG_PRESS_MS;
      const baseAlpha = fx.pointerDown ? 1 : fadeFactor;

      if (isLong) {
        const pulse = 0.5 + 0.5 * Math.sin((heldMs - FX_LONG_PRESS_MS) / 140);
        ctx.beginPath();
        ctx.arc(fx.x, fx.y, 20 + pulse * 4, 0, Math.PI * 2);
        ctx.lineWidth = 2.2;
        ctx.strokeStyle = `rgba(251, 191, 36, ${(0.88 * baseAlpha).toFixed(3)})`;
        ctx.stroke();
      }
      ctx.beginPath();
      ctx.arc(fx.x, fx.y, 5.5, 0, Math.PI * 2);
      ctx.fillStyle = isLong
        ? `rgba(251, 191, 36, ${(0.95 * baseAlpha).toFixed(3)})`
        : `rgba(120, 152, 255, ${(0.92 * baseAlpha).toFixed(3)})`;
      ctx.fill();
    }

    if (fx.pointerDown || fx.ripples.length > 0 || (fx.fadeOutStartTs > 0 && fadeFactor > 0)) {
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
      state.fx.ripples.push({ x, y, startTs: now, durationMs: 380 });
    }
    ensureFxLoop();
  }

  function fxPointerMove(x, y) {
    if (!state.fx.pointerDown) return;
    const now = performance.now();
    state.fx.x = x;
    state.fx.y = y;
    state.fx.trail.push({ x, y, ts: now });
    if (state.fx.trail.length > FX_MAX_TRAIL_POINTS) state.fx.trail.shift();
    ensureFxLoop();
  }

  function fxPointerUp() {
    if (!state.fx.pointerDown) return;
    state.fx.pointerDown = false;
    state.fx.fadeOutStartTs = prefersReducedMotion() ? 0 : performance.now();
    ensureFxLoop();
  }

  function setMirrorLiveDot(mode) {
    if (els["mirror-live-dot"]) els["mirror-live-dot"].className = `live-dot ${mode}`;
  }

  function setMirrorStatsText(text) {
    if (els["mirror-hud-stats"]) els["mirror-hud-stats"].textContent = text;
  }

  function showMirrorOverlay(text, showReconnectBtn = false) {
    if (els["mirror-overlay"]) els["mirror-overlay"].hidden = false;
    if (els["mirror-overlay-text"]) els["mirror-overlay-text"].textContent = text;
    if (els["btn-mirror-reconnect-overlay"]) els["btn-mirror-reconnect-overlay"].hidden = !showReconnectBtn;
  }

  function hideMirrorOverlay() {
    if (els["mirror-overlay"]) els["mirror-overlay"].hidden = true;
  }

  function getMirrorPresetButtons() {
    return Array.from(document.querySelectorAll("button[data-mirror-fps][data-mirror-quality]"));
  }

  function updateMirrorPresetButtons() {
    for (const btn of getMirrorPresetButtons()) {
      const fps = Number(btn.dataset.mirrorFps);
      const quality = Number(btn.dataset.mirrorQuality);
      const active = fps === state.mirror.fps && quality === state.mirror.quality;
      btn.classList.toggle("is-active", active);
      btn.setAttribute("aria-pressed", active ? "true" : "false");
    }
  }

  function updateMirrorZoomUI() {
    const zoomed = state.mirror.zoom === 1.5;
    if (els["app-shell"]) els["app-shell"].classList.toggle("is-mirror-zoomed", zoomed);
    if (els["command-deck"]) els["command-deck"].classList.toggle("is-mirror-zoomed", zoomed);
    if (els["btn-mirror-zoom-toggle"]) {
      els["btn-mirror-zoom-toggle"].textContent = zoomed ? "1.5×" : "1×";
      els["btn-mirror-zoom-toggle"].dataset.mirrorZoom = zoomed ? "1.5" : "1";
    }
    requestAnimationFrame(positionTabIndicator);
  }

  function isMirrorFullscreen() {
    const wrap = els["mirror-stage-wrap"];
    return Boolean(wrap && (document.fullscreenElement === wrap || wrap.classList.contains("is-fullscreen-fallback")));
  }

  async function exitMirrorFullscreen() {
    const wrap = els["mirror-stage-wrap"];
    if (!wrap) return;
    if (document.fullscreenElement === wrap && typeof document.exitFullscreen === "function") {
      try {
        await document.exitFullscreen();
      } catch {
        // 忽略
      }
    }
    wrap.classList.remove("is-fullscreen-fallback");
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
        return;
      } catch {
        // 忽略
      }
    }
    wrap.classList.add("is-fullscreen-fallback");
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
    if (!canvas || state.mirror.ws !== activeWs || !state.mirror.connected) return;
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
          if (state.mirror.ws !== activeWs || !state.mirror.connected) return;
          ctx.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
        } finally {
          if (typeof bitmap.close === "function") bitmap.close();
        }
      }
      if (state.mirror.ws === activeWs && state.mirror.connected) hideMirrorOverlay();
    } catch {
      // 忽略偶发损坏帧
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

    if (st === "streaming") {
      const staticIdle = Boolean(msg.static_idle) || (fps === 0 && kbps === 0);
      setMirrorLiveDot("dot-ok");
      setMirrorStatsText(staticIdle ? "静止" : `${fps.toFixed(0)} fps`);
      if (state.mirror.lastBlob) hideMirrorOverlay();
      if (prevState === "switching") {
        hideMirrorSwitchBanner();
        clearTimeout(state.mirror.switchSyncTimer);
        state.mirror.switchSyncTimer = setTimeout(() => {
          state.mirror.switchSyncTimer = null;
          if (!state.busyAction) void refreshBoardStatus({ syncAppsOnChange: true });
        }, 600);
      }
    } else if (st === "switching") {
      setMirrorLiveDot("dot-warn");
      setMirrorStatsText("切换中");
      showMirrorSwitchBanner("切换中…");
    } else if (st === "connecting" || st === "reconnecting") {
      setMirrorLiveDot("dot-warn");
      setMirrorStatsText(st === "connecting" ? "连接中" : "重连中");
      showMirrorOverlay("正在连接画面…", false);
    } else if (st === "error") {
      setMirrorLiveDot("dot-danger");
      setMirrorStatsText("异常");
      showMirrorOverlay(String(msg.message || "画面连接异常"), true);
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
        // 忽略
      }
    }

    setMirrorLiveDot(markSleeping ? "dot-warn" : "dot-muted");
    setMirrorStatsText(markSleeping ? "休眠" : "已关闭");
    showMirrorOverlay(reasonText || "连接已断开", true);
  }

  function connectMirror({ isRetry = false } = {}) {
    if (!state.mirror.expanded) return;
    if (!isRetry) state.mirror.reconnectAttempts = 0;
    disconnectMirror("连接中…", { markSleeping: false, manual: false });
    state.mirror.lastBlob = null;
    state.mirror.pendingBlob = null;
    state.mirror.sleeping = false;
    state.mirror.manualDisconnect = false;

    setMirrorLiveDot("dot-warn");
    setMirrorStatsText(isRetry ? "重连中" : "连接中");
    showMirrorOverlay(isRetry ? "正在重连…" : "正在连接画面…", false);

    let ws;
    try {
      ws = new WebSocket(buildMirrorWsUrl());
    } catch (err) {
      setMirrorLiveDot("dot-danger");
      showMirrorOverlay(`连接失败：${err.message || err}`, true);
      return;
    }

    ws.binaryType = "blob";
    state.mirror.ws = ws;

    ws.onopen = () => {
      if (state.mirror.ws !== ws) return;
      state.mirror.connected = true;
      state.mirror.reconnectAttempts = 0;
      clearMirrorReconnectTimer();
      sendMirrorWsJson({ type: "config", fps: state.mirror.fps, quality: state.mirror.quality });
      appendLog("info", "已开启远程屏幕");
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
          if (msg.type === "status") handleMirrorStatusMessage(msg);
          else if (msg.type === "error" && msg.message) notify("error", msg.message);
        } catch {
          // 忽略
        }
      }
    };

    ws.onerror = () => {
      if (state.mirror.ws !== ws) return;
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
        showMirrorOverlay("同时观看窗口已满，请关闭多余标签页", true);
        return;
      }
      if (event.code === 1008) {
        showMirrorOverlay("请通过本机地址访问", true);
        return;
      }
      if (state.mirror.reconnectAttempts < MIRROR_RECONNECT_DELAYS_MS.length) {
        const delayMs = MIRROR_RECONNECT_DELAYS_MS[state.mirror.reconnectAttempts];
        state.mirror.reconnectAttempts += 1;
        setMirrorLiveDot("dot-warn");
        showMirrorOverlay(`已断开，${Math.round(delayMs / 1000)} 秒后重连…`, true);
        clearMirrorReconnectTimer();
        state.mirror.reconnectTimer = setTimeout(() => {
          state.mirror.reconnectTimer = null;
          if (state.mirror.expanded && !state.mirror.sleeping && !state.mirror.manualDisconnect) {
            connectMirror({ isRetry: true });
          }
        }, delayMs);
        return;
      }
      setMirrorLiveDot("dot-danger");
      showMirrorOverlay("画面连接已断开", true);
    };
  }

  function setMirrorExpanded(expanded) {
    state.mirror.expanded = Boolean(expanded);
    if (els["mirror-section"]) els["mirror-section"].hidden = !state.mirror.expanded;
    if (els["app-shell"]) els["app-shell"].classList.toggle("is-mirror-open", state.mirror.expanded);
    if (els["command-deck"]) els["command-deck"].classList.toggle("is-mirror-open", state.mirror.expanded);
    if (els["btn-mirror-toggle"]) {
      els["btn-mirror-toggle"].setAttribute("aria-expanded", state.mirror.expanded ? "true" : "false");
      els["btn-mirror-toggle"].classList.toggle("is-active", state.mirror.expanded);
    }
    if (els["btn-mirror-label"]) {
      els["btn-mirror-label"].textContent = state.mirror.expanded ? "关闭屏幕" : "远程屏幕";
    }
    if (state.mirror.expanded) {
      updateMirrorPresetButtons();
      updateMirrorZoomUI();
      connectMirror();
    } else {
      if (isMirrorFullscreen()) void exitMirrorFullscreen();
      resetFuncLongArm();
      disconnectMirror("已关闭", { markSleeping: false, manual: true });
    }
    requestAnimationFrame(positionTabIndicator);
  }

  function canvasEventToLogicalCoords(event) {
    const canvas = els["mirror-canvas"];
    const rect = canvas.getBoundingClientRect();
    if (!rect.width || !rect.height) return { x: 0, y: 0 };
    return {
      x: Math.max(0, Math.min(639, Math.floor(((event.clientX - rect.left) / rect.width) * 640))),
      y: Math.max(0, Math.min(479, Math.floor(((event.clientY - rect.top) / rect.height) * 480))),
    };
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
      notify("ok", "已保存截图");
      return;
    }
    state.mirror.snapshotBusy = true;
    updateActionAvailability();
    try {
      const resp = await fetch("/api/board/mirror/snapshot?quality=80", {
        headers: { Accept: "image/jpeg" },
      });
      if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
      triggerBlobDownload(await resp.blob());
      notify("ok", "已保存截图");
    } catch (err) {
      notify("error", `截图失败：${err.message || err}`);
    } finally {
      state.mirror.snapshotBusy = false;
      updateActionAvailability();
    }
  }

  /* ==================== Func 两段确认长按与进度条 ==================== */
  function resetFuncLongArm() {
    clearTimeout(state.mirror.funcArmTimer);
    clearInterval(state.mirror.funcArmTickTimer);
    state.mirror.funcArmTimer = null;
    state.mirror.funcArmTickTimer = null;
    state.mirror.funcArmEndsAt = 0;
    if (state.mirror.funcLongPhase === "armed") {
      state.mirror.funcLongPhase = "idle";
      if (els["btn-func-long"]) {
        els["btn-func-long"].classList.remove("is-armed");
        els["btn-func-long"].textContent = "Func 长按";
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

    const tick = () => {
      const sec = Math.max(1, Math.ceil((state.mirror.funcArmEndsAt - Date.now()) / 1000));
      btn.textContent = `确认长按 (${sec}s)`;
    };
    tick();
    state.mirror.funcArmTickTimer = setInterval(tick, 250);
    state.mirror.funcArmTimer = setTimeout(resetFuncLongArm, FUNC_ARM_TIMEOUT_MS);
  }

  async function executeFuncLongHold() {
    const btn = els["btn-func-long"];
    clearTimeout(state.mirror.funcArmTimer);
    clearInterval(state.mirror.funcArmTickTimer);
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
        btn.textContent = `按住中 ${remSec.toFixed(1)}s`;
      }
      if (ratio < 1) state.mirror.funcHoldRaf = requestAnimationFrame(animateHold);
      else state.mirror.funcHoldRaf = 0;
    };
    state.mirror.funcHoldRaf = requestAnimationFrame(animateHold);

    let sendOk = false;
    try {
      if (state.mirror.connected && sendMirrorWsJson({ type: "key", mode: "long" })) {
        appendLog("info", "已发送 Func 长按");
        sendOk = true;
      } else {
        await apiRequest("/api/board/input/key", {
          method: "POST",
          body: { mode: "long" },
          timeoutMs: 12000,
        });
        appendLog("info", "已发送 Func 长按");
        sendOk = true;
      }
    } catch (err) {
      notify("error", `按键发送失败：${err.message || err}`);
    }

    const remaining = Math.max(0, FUNC_HOLD_DURATION_MS - (performance.now() - startTs));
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
        btn.textContent = "Func 长按";
      }
      updateActionAvailability();
      if (sendOk) setTimeout(() => waitForForegroundConvergence("launcher"), 800);
    }, remaining + 150);
  }

  function handleFuncLongClick() {
    if (!state.boardOnline || state.mirror.funcBusy) return;
    if (state.mirror.funcLongPhase === "armed") void executeFuncLongHold();
    else if (state.mirror.funcLongPhase === "idle") armFuncLong();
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
        appendLog("info", "已发送 Func 短按");
      }
    } catch (err) {
      notify("error", `按键发送失败：${err.message || err}`);
    } finally {
      setTimeout(() => {
        state.mirror.funcBusy = false;
        updateActionAvailability();
      }, 240);
    }
  }

  function setupMirrorControls() {
    const canvas = els["mirror-canvas"];
    if (!canvas) return;

    if (els["btn-mirror-toggle"]) {
      els["btn-mirror-toggle"].addEventListener("click", () => setMirrorExpanded(!state.mirror.expanded));
    }
    if (els["btn-mirror-close"]) {
      els["btn-mirror-close"].addEventListener("click", () => setMirrorExpanded(false));
    }
    if (els["btn-mirror-reconnect-overlay"]) {
      els["btn-mirror-reconnect-overlay"].addEventListener("click", () => connectMirror({ isRetry: false }));
    }
    if (els["btn-mirror-snapshot"]) {
      els["btn-mirror-snapshot"].addEventListener("click", () => void handleMirrorSnapshot());
    }
    if (els["btn-func-short"]) {
      els["btn-func-short"].addEventListener("click", () => void handleFuncKey("short"));
    }
    if (els["btn-func-long"]) {
      els["btn-func-long"].addEventListener("click", handleFuncLongClick);
    }
    if (els["btn-mirror-home"]) {
      els["btn-mirror-home"].addEventListener("click", () => void handleStopForeground(els["btn-mirror-home"]));
    }
    if (els["chk-mirror-auto-open"]) {
      els["chk-mirror-auto-open"].addEventListener("change", (ev) => {
        state.mirror.autoOpen = Boolean(ev.target.checked);
        storageSet(STORAGE_KEY_AUTO_OPEN, state.mirror.autoOpen ? "true" : "false");
      });
    }
    if (els["btn-mirror-zoom-toggle"]) {
      els["btn-mirror-zoom-toggle"].addEventListener("click", () => {
        state.mirror.zoom = state.mirror.zoom === 1.5 ? 1 : 1.5;
        updateMirrorZoomUI();
      });
    }
    if (els["btn-mirror-fullscreen"]) {
      els["btn-mirror-fullscreen"].addEventListener("click", () => void toggleMirrorFullscreen());
    }

    for (const btn of getMirrorPresetButtons()) {
      btn.addEventListener("click", () => {
        const fps = Number(btn.dataset.mirrorFps);
        const quality = Number(btn.dataset.mirrorQuality);
        if (!Number.isFinite(fps) || !Number.isFinite(quality)) return;
        state.mirror.fps = fps;
        state.mirror.quality = quality;
        saveMirrorPreset(fps, quality);
        updateMirrorPresetButtons();
        if (state.mirror.connected) {
          sendMirrorWsJson({ type: "config", fps, quality });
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
          // 忽略
        }
      }
      fxPointerDown(x, y);
      updateCoordHud(x, y);
      sendMirrorWsJson({ type: "touch", action: "down", x, y });
    });

    canvas.addEventListener("pointermove", (event) => {
      const { x, y } = canvasEventToLogicalCoords(event);
      updateCoordHud(x, y);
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

    canvas.addEventListener("pointerleave", () => {
      if (!state.mirror.pointerActive) updateCoordHud(null, null);
    });

    const releasePointer = (event) => {
      if (!state.mirror.pointerActive) return;
      if (event && state.mirror.pointerId !== null && event.pointerId !== state.mirror.pointerId) return;
      state.mirror.pointerActive = false;
      state.mirror.pointerId = null;
      fxPointerUp();
      sendMirrorWsJson({ type: "touch", action: "up" });
      updateCoordHud(null, null);
    };

    canvas.addEventListener("pointerup", releasePointer);
    canvas.addEventListener("pointercancel", releasePointer);
    canvas.addEventListener("lostpointercapture", releasePointer);

    document.addEventListener("visibilitychange", () => {
      pauseAllCardLotties();
      if (!state.mirror.expanded) return;
      if (document.hidden) {
        clearTimeout(state.mirror.hiddenTimer);
        state.mirror.hiddenTimer = setTimeout(() => {
          if (document.hidden && state.mirror.ws) {
            disconnectMirror("后台休眠中", { markSleeping: true, manual: true });
          }
        }, MIRROR_HIDDEN_SLEEP_MS);
      } else {
        clearTimeout(state.mirror.hiddenTimer);
        state.mirror.hiddenTimer = null;
        if (state.mirror.sleeping && state.boardOnline) {
          state.mirror.sleeping = false;
          connectMirror({ isRetry: false });
        }
      }
    });

    window.addEventListener("beforeunload", () => {
      destroyFgLottie();
      for (const key of ALL_TABS) destroyGridLotties(els[`grid-${key}`]);
      if (state.mirror.ws) disconnectMirror("关闭", { markSleeping: false, manual: true });
    });
  }

  /* ==================== 全局快捷键 ==================== */
  function isEditableTarget(target) {
    if (!target || typeof target !== "object") return false;
    const tag = String(target.tagName || "").toUpperCase();
    return tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT" || Boolean(target.isContentEditable);
  }

  function setupGlobalShortcuts() {
    document.addEventListener("keydown", (event) => {
      if (event.ctrlKey || event.metaKey || event.altKey) return;

      if (event.target === els["app-search-input"] && event.key === "Escape") {
        event.preventDefault();
        clearSearch({ restoreGroup: true });
        els["app-search-input"].blur();
        return;
      }

      if (anyModalOpen()) {
        if (event.key === "?" && els["shortcut-dialog"] && els["shortcut-dialog"].open) {
          event.preventDefault();
          els["shortcut-dialog"].close();
        }
        return;
      }

      if (isEditableTarget(event.target)) return;

      if (event.key === "Escape") {
        if (state.activeMenu) {
          event.preventDefault();
          closeAllMenus();
          return;
        }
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
        if (state.telemetryExpanded) {
          event.preventDefault();
          setTelemetryExpanded(false);
        }
        return;
      }

      if (event.key === "?") {
        event.preventDefault();
        closeAllMenus();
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
      if (lower === "f" && event.shiftKey && state.boardOnline) {
        event.preventDefault();
        handleFuncLongClick();
        return;
      }
      if (lower === "f" && !event.shiftKey && state.mirror.expanded && state.mirror.connected && state.boardOnline) {
        event.preventDefault();
        void handleFuncKey("short");
        return;
      }
      if (lower === "s" && !event.shiftKey && state.boardOnline) {
        event.preventDefault();
        void handleMirrorSnapshot();
        return;
      }
      if (lower === "r" && !event.shiftKey) {
        event.preventDefault();
        void handleManualRefresh();
      }
    });
  }

  async function handleManualRefresh() {
    await withBoardAction("刷新状态", async () => {
      await Promise.all([fetchTelemetryOnce(), refreshBoardAll()]);
      notify("info", "状态已刷新", { log: false });
    });
  }

  function bindEvents() {
    if (els["btn-theme-toggle"]) {
      els["btn-theme-toggle"].addEventListener("click", () => {
        applyTheme(state.theme === "dark" ? "light" : "dark");
      });
    }
    if (els["board-conn-badge"]) {
      els["board-conn-badge"].addEventListener("click", () => void openConnectionDialog());
    }
    if (els["btn-open-connection"]) {
      els["btn-open-connection"].addEventListener("click", () => {
        closeAllMenus();
        void openConnectionDialog();
      });
    }
    if (els["btn-offline-connect"]) {
      els["btn-offline-connect"].addEventListener("click", () => void openConnectionDialog());
    }
    if (els["btn-deploy-menu"]) {
      els["btn-deploy-menu"].addEventListener("click", (ev) => {
        ev.stopPropagation();
        toggleMenu("deploy");
      });
    }
    if (els["btn-more-menu"]) {
      els["btn-more-menu"].addEventListener("click", (ev) => {
        ev.stopPropagation();
        toggleMenu("more");
      });
    }

    document.addEventListener("click", (event) => {
      if (!state.activeMenu) return;
      const target = event.target;
      if (target instanceof Node) {
        if (els["deploy-menu"] && els["deploy-menu"].contains(target)) return;
        if (els["more-menu"] && els["more-menu"].contains(target)) return;
      }
      closeAllMenus();
    });

    if (els["btn-open-pairing"]) {
      els["btn-open-pairing"].addEventListener("click", () => {
        closeAllMenus();
        openPairingDialog();
      });
    }
    if (els["btn-refresh"]) {
      els["btn-refresh"].addEventListener("click", () => {
        closeAllMenus();
        void handleManualRefresh();
      });
    }
    if (els["btn-open-activity"]) {
      els["btn-open-activity"].addEventListener("click", () => {
        closeAllMenus();
        openActivityDialog();
      });
    }
    if (els["btn-open-shortcuts"]) {
      els["btn-open-shortcuts"].addEventListener("click", () => {
        closeAllMenus();
        toggleShortcutDialog();
      });
    }
    if (els["btn-reboot"]) {
      els["btn-reboot"].addEventListener("click", () => {
        closeAllMenus();
        void handlePowerAction("reboot");
      });
    }
    if (els["btn-poweroff"]) {
      els["btn-poweroff"].addEventListener("click", () => {
        closeAllMenus();
        void handlePowerAction("poweroff");
      });
    }
    if (els["btn-cleanup-custom"]) {
      els["btn-cleanup-custom"].addEventListener("click", () => {
        closeAllMenus();
        void handleCleanupCustom();
      });
    }
    if (els["plugin-settings-form"]) {
      els["plugin-settings-form"].addEventListener("submit", (ev) => void handlePluginSettingsSubmit(ev));
    }
    if (els["btn-plugin-settings-cancel"]) {
      els["btn-plugin-settings-cancel"].addEventListener("click", () => {
        if (els["plugin-settings-dialog"] && els["plugin-settings-dialog"].open) {
          els["plugin-settings-dialog"].close();
        }
      });
    }

    if (els["btn-telemetry-summary"]) {
      els["btn-telemetry-summary"].addEventListener("click", () => {
        setTelemetryExpanded(!state.telemetryExpanded);
      });
    }
    if (els["btn-offline-retry"]) {
      els["btn-offline-retry"].addEventListener("click", () => void handleManualRefresh());
    }
    if (els["btn-stop-fg"]) {
      els["btn-stop-fg"].addEventListener("click", () => void handleStopForeground(els["btn-stop-fg"]));
    }
    if (els["board-fg-app"]) {
      els["board-fg-app"].addEventListener("click", jumpToForegroundAppCard);
    }

    if (els["btn-desktop-pin-custom"]) {
      els["btn-desktop-pin-custom"].addEventListener("click", pinCustomAppsToFront);
    }
    if (els["btn-desktop-discard"]) {
      els["btn-desktop-discard"].addEventListener("click", discardDesktopDraft);
    }
    if (els["btn-desktop-reset"]) {
      els["btn-desktop-reset"].addEventListener("click", () => void handleResetDesktopOrder(els["btn-desktop-reset"]));
    }
    if (els["btn-desktop-save"]) {
      els["btn-desktop-save"].addEventListener("click", () => void handleSaveDesktopOrder(els["btn-desktop-save"]));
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
        if (els["btn-search-clear"]) els["btn-search-clear"].hidden = !nextQuery;

        if (wasEmpty && nextQuery) {
          state.preSearchGroup = state.activeGroup;
        } else if (!nextQuery && state.preSearchGroup) {
          const prev = state.preSearchGroup;
          state.preSearchGroup = null;
          selectGroup(prev);
        }
        if (state.boardApps) renderBoardApps(state.boardApps);
      });
    }
    if (els["btn-search-clear"]) {
      els["btn-search-clear"].addEventListener("click", () => {
        clearSearch({ restoreGroup: true, focusInput: true });
      });
    }
    if (els["btn-log-clear"]) {
      els["btn-log-clear"].addEventListener("click", () => {
        state.logs = [];
        renderLogs();
      });
    }
    for (const btn of document.querySelectorAll(".copy-btn")) {
      btn.addEventListener("click", () => void handleCopyButton(btn));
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
    renderLogs();
    requestAnimationFrame(positionTabIndicator);

    await Promise.all([fetchTelemetryOnce(), refreshBoardAll()]);
    scheduleTelemetryLoop();
    scheduleBoardLoop();
  }

  document.addEventListener("DOMContentLoaded", bootstrap);
})();
