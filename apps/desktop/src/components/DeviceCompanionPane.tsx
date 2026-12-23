import { AnimatePresence, motion } from "motion/react";
import { useCallback, useEffect, useId, useMemo, useRef, useState } from "react";

import {
  BOARD_SCREEN_HEIGHT,
  BOARD_SCREEN_WIDTH,
  type BoardEndpointKind,
  type MirrorKeyEvent,
  type MirrorStatus,
  type MirrorTouchEvent,
  type NotificationLevel,
} from "../api/types";
import { HoldActionButton } from "./HoldActionButton";
import {
  AlertCircleIcon,
  CameraIcon,
  CloseIcon,
  HomeIcon,
  KeyIcon,
  MonitorIcon,
  PauseIcon,
  PlayIcon,
  PowerIcon,
  SlidersIcon,
} from "./Icons";
import { ContextMenu, type ContextMenuItem } from "./ui/ContextMenu";
import { Popover } from "./ui/Popover";
import { SegmentedControl, type SegmentedOption } from "./ui/SegmentedControl";

const FPS_OPTIONS: readonly SegmentedOption<string>[] = [
  { value: "5", label: "5fps" },
  { value: "10", label: "10fps" },
  { value: "15", label: "15fps" },
];
const QUALITY_OPTIONS: readonly SegmentedOption<string>[] = [
  { value: "60", label: "60%" },
  { value: "75", label: "75%" },
  { value: "85", label: "85%" },
];
const DRAWER_MEDIA_QUERY = "(max-width: 999px)";
const DRAWER_SPRING = { type: "spring" as const, stiffness: 460, damping: 40 };
const DOCK_TRANSITION = { duration: 0.18, ease: [0.16, 1, 0.3, 1] as const };

export interface DeviceCompanionPaneProps {
  open: boolean;
  /** 可选强制抽屉模式覆盖；省略时按视口 `<1000px` 自动切换为浮层抽屉。 */
  isDrawer?: boolean;
  boardConnected: boolean;
  boardHost?: string | null;
  boardEndpointKind?: BoardEndpointKind | null;
  boardError?: string | null;
  mirrorStatus: MirrorStatus;
  mirrorStreamUrl: string;
  /** 可选实时二进制帧 WebSocket 端点（优先用于避免 macOS WKWebView MJPEG 冻结）。 */
  mirrorWsUrl?: string;
  /** 全屏单主按钮协调：仅在主工作区无填充主按钮时置 true。 */
  promotePrimaryCta: boolean;
  onClose: () => void;
  onQuickConnect: (password: string) => Promise<void>;
  onOpenSettings: () => void;
  onReturnDesktop: () => Promise<void>;
  onStartMirror: (opts: { fps: number; quality: number }) => Promise<void>;
  onStopMirror: () => Promise<void>;
  onUpdateMirrorOptions: (opts: { fps: number; quality: number }) => Promise<void>;
  onSendTouch: (event: MirrorTouchEvent) => Promise<void>;
  onSendKey: (event: MirrorKeyEvent) => Promise<void>;
  onNotify?: (level: NotificationLevel, message: string) => void;
}

function mapPointerToBoard(
  clientX: number,
  clientY: number,
  rect: DOMRect,
): { x: number; y: number; pctX: number; pctY: number } {
  const safeX = Number.isFinite(clientX) ? clientX : rect.left;
  const safeY = Number.isFinite(clientY) ? clientY : rect.top;
  const rx = rect.width > 0 ? Math.max(0, Math.min(1, (safeX - rect.left) / rect.width)) : 0;
  const ry = rect.height > 0 ? Math.max(0, Math.min(1, (safeY - rect.top) / rect.height)) : 0;
  return {
    x: Math.round(rx * (BOARD_SCREEN_WIDTH - 1)),
    y: Math.round(ry * (BOARD_SCREEN_HEIGHT - 1)),
    pctX: rx * 100,
    pctY: ry * 100,
  };
}

function useAutoDrawerMode(override?: boolean): boolean {
  const [matches, setMatches] = useState<boolean>(() => {
    if (override !== undefined) {
      return override;
    }
    if (typeof window === "undefined" || typeof window.matchMedia !== "function") {
      return false;
    }
    return window.matchMedia(DRAWER_MEDIA_QUERY).matches;
  });

  useEffect(() => {
    if (override !== undefined) {
      setMatches(override);
      return;
    }
    if (typeof window === "undefined" || typeof window.matchMedia !== "function") {
      return;
    }
    const mq = window.matchMedia(DRAWER_MEDIA_QUERY);
    const onChange = () => setMatches(mq.matches);
    onChange();
    mq.addEventListener("change", onChange);
    return () => mq.removeEventListener("change", onChange);
  }, [override]);

  return override !== undefined ? override : matches;
}

function triggerPngDownload(blob: Blob): void {
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = `pineadeck-mirror-${Date.now()}.png`;
  document.body.appendChild(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function resolveMirrorWsUrl(explicitWsUrl: string | undefined, streamUrl: string): string | null {
  const explicit = explicitWsUrl?.trim();
  if (explicit) {
    return explicit;
  }
  const trimmed = streamUrl.trim();
  if (/^https?:\/\//i.test(trimmed)) {
    try {
      const parsed = new URL(trimmed);
      const wsScheme = parsed.protocol === "https:" ? "wss:" : "ws:";
      return `${wsScheme}//${parsed.host}/api/board/mirror/ws`;
    } catch {
      return null;
    }
  }
  return null;
}

/**
 * 右侧全局可折叠 340px 设备伴随栏（`<1000px` 自动切换为按需滑出浮层抽屉）：
 * - 已连接态承载 2.4″ 实时投屏画布、右键快捷菜单、单行 4 控件（含蓄力物理键与 Radix 画质浮层）；
 * - 未连接态提供快捷密码连接入口；
 * - 收起伴随栏时自动停止活跃投屏流，节省设备资源。
 */
export function DeviceCompanionPane({
  open,
  isDrawer: drawerOverride,
  boardConnected,
  boardHost = null,
  boardError = null,
  mirrorStatus,
  mirrorStreamUrl,
  mirrorWsUrl,
  promotePrimaryCta,
  onClose,
  onQuickConnect,
  onOpenSettings,
  onReturnDesktop,
  onStartMirror,
  onStopMirror,
  onUpdateMirrorOptions,
  onSendTouch,
  onSendKey,
  onNotify,
}: DeviceCompanionPaneProps) {
  const drawerMode = useAutoDrawerMode(drawerOverride);
  const passwordInputId = useId();

  const [quickPassword, setQuickPassword] = useState("");
  const [connecting, setConnecting] = useState(false);

  const [paused, setPaused] = useState(false);
  const [targetFps, setTargetFps] = useState(mirrorStatus.target_fps || 10);
  const [quality, setQuality] = useState(mirrorStatus.quality || 75);
  const [ripple, setRipple] = useState<{ pctX: number; pctY: number; id: number } | null>(null);
  const [qualityMenuOpen, setQualityMenuOpen] = useState(false);
  const [streamRenderMode, setStreamRenderMode] = useState<"ws-connecting" | "canvas" | "mjpeg">(
    "ws-connecting",
  );

  const viewportRef = useRef<HTMLDivElement | null>(null);
  const streamImgRef = useRef<HTMLImageElement | null>(null);
  const streamCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const isPointerDownRef = useRef(false);
  const lastBoardPointRef = useRef<{ x: number; y: number }>({ x: 0, y: 0 });
  const lastMoveSentRef = useRef(0);
  const rippleTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const prevOpenRef = useRef(open);
  const onStopMirrorRef = useRef(onStopMirror);
  onStopMirrorRef.current = onStopMirror;

  const isStreaming =
    mirrorStatus.state === "streaming" || mirrorStatus.state === "switching";
  const shouldConnectStream =
    open && boardConnected && !paused && (isStreaming || mirrorStatus.state === "starting");
  const resolvedWsUrl = useMemo(
    () => resolveMirrorWsUrl(mirrorWsUrl, mirrorStreamUrl),
    [mirrorWsUrl, mirrorStreamUrl],
  );

  useEffect(() => {
    return () => {
      if (rippleTimerRef.current !== null) {
        clearTimeout(rippleTimerRef.current);
      }
    };
  }, []);

  useEffect(() => {
    if (mirrorStatus.target_fps > 0) {
      setTargetFps(mirrorStatus.target_fps);
    }
    if (mirrorStatus.quality > 0) {
      setQuality(mirrorStatus.quality);
    }
  }, [mirrorStatus.target_fps, mirrorStatus.quality]);

  // 收起伴随栏时自动停止活跃投屏流并复位瞬态交互状态
  useEffect(() => {
    const wasOpen = prevOpenRef.current;
    prevOpenRef.current = open;
    if (wasOpen && !open) {
      setPaused(false);
      setQualityMenuOpen(false);
      if (isStreaming || mirrorStatus.state === "starting") {
        void onStopMirrorRef.current();
      }
    }
  }, [open, isStreaming, mirrorStatus.state]);

  // 优先通过 WebSocket 二进制帧直绘 <canvas>，规避 WKWebView MJPEG 冻结与帧积压；不可用时平滑回退 MJPEG <img>
  useEffect(() => {
    if (!shouldConnectStream) {
      setStreamRenderMode("ws-connecting");
      return;
    }

    if (!resolvedWsUrl || typeof WebSocket !== "function") {
      setStreamRenderMode("mjpeg");
      return;
    }

    let disposed = false;
    let socket: WebSocket | null = null;
    let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
    let fallbackTimer: ReturnType<typeof setTimeout> | null = null;
    let backoffMs = 400;
    let decoding = false;
    let pendingBlob: Blob | null = null;
    let receivedBinaryFrame = false;

    setStreamRenderMode("ws-connecting");

    const paintBlob = async (blob: Blob): Promise<void> => {
      const canvas = streamCanvasRef.current;
      if (!canvas || disposed) {
        return;
      }
      const ctx = canvas.getContext("2d");
      if (!ctx) {
        return;
      }

      if (typeof createImageBitmap === "function") {
        const bitmap = await createImageBitmap(blob);
        try {
          if (disposed || !streamCanvasRef.current) {
            return;
          }
          if (canvas.width !== bitmap.width || canvas.height !== bitmap.height) {
            canvas.width = bitmap.width;
            canvas.height = bitmap.height;
          }
          ctx.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
          if (!receivedBinaryFrame) {
            receivedBinaryFrame = true;
            setStreamRenderMode("canvas");
          }
        } finally {
          bitmap.close();
        }
        return;
      }

      const url = URL.createObjectURL(blob);
      try {
        const img = new Image();
        await new Promise<void>((resolve, reject) => {
          img.onload = () => resolve();
          img.onerror = () => reject(new Error("frame decode failed"));
          img.src = url;
        });
        if (disposed || !streamCanvasRef.current) {
          return;
        }
        const targetW = img.naturalWidth > 0 ? img.naturalWidth : BOARD_SCREEN_WIDTH;
        const targetH = img.naturalHeight > 0 ? img.naturalHeight : BOARD_SCREEN_HEIGHT;
        if (canvas.width !== targetW || canvas.height !== targetH) {
          canvas.width = targetW;
          canvas.height = targetH;
        }
        ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
        if (!receivedBinaryFrame) {
          receivedBinaryFrame = true;
          setStreamRenderMode("canvas");
        }
      } finally {
        URL.revokeObjectURL(url);
      }
    };

    const drainLatest = async (): Promise<void> => {
      if (decoding || disposed) {
        return;
      }
      decoding = true;
      try {
        while (!disposed && pendingBlob) {
          const next = pendingBlob;
          pendingBlob = null;
          try {
            await paintBlob(next);
          } catch {
            // 丢弃异常单帧，继续绘制后续最新帧
          }
        }
      } finally {
        decoding = false;
      }
    };

    const requestKeyframe = (): void => {
      if (socket && socket.readyState === WebSocket.OPEN) {
        try {
          socket.send(JSON.stringify({ type: "keyframe" }));
        } catch {
          // 忽略关闭瞬间的发送错误
        }
      }
    };

    const handleVisibilityChange = (): void => {
      if (!disposed && document.visibilityState === "visible") {
        requestKeyframe();
      }
    };
    document.addEventListener("visibilitychange", handleVisibilityChange);

    const scheduleReconnect = (): void => {
      if (disposed || reconnectTimer !== null) {
        return;
      }
      const delay = backoffMs;
      backoffMs = Math.min(2000, Math.round(backoffMs * 1.5));
      reconnectTimer = setTimeout(() => {
        reconnectTimer = null;
        connect();
      }, delay);
    };

    const connect = (): void => {
      if (disposed) {
        return;
      }
      try {
        socket = new WebSocket(resolvedWsUrl);
        socket.binaryType = "blob";
      } catch {
        setStreamRenderMode("mjpeg");
        return;
      }

      if (!receivedBinaryFrame && fallbackTimer === null) {
        fallbackTimer = setTimeout(() => {
          fallbackTimer = null;
          if (
            !disposed &&
            !receivedBinaryFrame &&
            (!socket || socket.readyState !== WebSocket.OPEN)
          ) {
            setStreamRenderMode("mjpeg");
          }
        }, 1200);
      }

      socket.addEventListener("open", () => {
        backoffMs = 400;
        if (fallbackTimer !== null) {
          clearTimeout(fallbackTimer);
          fallbackTimer = null;
        }
        requestKeyframe();
      });

      socket.addEventListener("message", (event: MessageEvent) => {
        if (disposed) {
          return;
        }
        if (event.data instanceof Blob) {
          if (fallbackTimer !== null) {
            clearTimeout(fallbackTimer);
            fallbackTimer = null;
          }
          pendingBlob = event.data;
          void drainLatest();
        } else if (event.data instanceof ArrayBuffer) {
          if (fallbackTimer !== null) {
            clearTimeout(fallbackTimer);
            fallbackTimer = null;
          }
          pendingBlob = new Blob([event.data], { type: "image/jpeg" });
          void drainLatest();
        }
      });

      socket.addEventListener("error", () => {
        if (!disposed && !receivedBinaryFrame) {
          setStreamRenderMode("mjpeg");
        }
      });

      socket.addEventListener("close", () => {
        socket = null;
        if (disposed) {
          return;
        }
        if (!receivedBinaryFrame) {
          setStreamRenderMode("mjpeg");
          return;
        }
        scheduleReconnect();
      });
    };

    connect();

    return () => {
      disposed = true;
      pendingBlob = null;
      document.removeEventListener("visibilitychange", handleVisibilityChange);
      if (reconnectTimer !== null) {
        clearTimeout(reconnectTimer);
        reconnectTimer = null;
      }
      if (fallbackTimer !== null) {
        clearTimeout(fallbackTimer);
        fallbackTimer = null;
      }
      if (socket) {
        try {
          socket.close();
        } catch {
          // 忽略关闭异常
        }
        socket = null;
      }
    };
  }, [shouldConnectStream, resolvedWsUrl]);

  // 抽屉模式按 Escape 关闭
  useEffect(() => {
    if (!open || !drawerMode) {
      return;
    }
    const handleKeyDown = (event: KeyboardEvent): void => {
      if (event.key === "Escape" && !qualityMenuOpen) {
        onClose();
      }
    };
    document.addEventListener("keydown", handleKeyDown);
    return () => document.removeEventListener("keydown", handleKeyDown);
  }, [open, drawerMode, qualityMenuOpen, onClose]);

  const showRipple = useCallback((pctX: number, pctY: number) => {
    setRipple({ pctX, pctY, id: Date.now() });
    if (rippleTimerRef.current !== null) {
      clearTimeout(rippleTimerRef.current);
    }
    rippleTimerRef.current = setTimeout(() => {
      rippleTimerRef.current = null;
      setRipple(null);
    }, 280);
  }, []);

  const handlePointerDown = (e: React.PointerEvent<HTMLDivElement>): void => {
    if (!isStreaming || paused || !viewportRef.current) {
      return;
    }
    // 仅主按键触发远程触控，右键留给画布上下文菜单
    if (typeof e.button === "number" && e.button !== 0) {
      return;
    }
    if (typeof e.currentTarget.setPointerCapture === "function") {
      try {
        e.currentTarget.setPointerCapture(e.pointerId);
      } catch {
        // 合成测试事件忽略指针捕获异常
      }
    }
    const mapped = mapPointerToBoard(
      e.clientX,
      e.clientY,
      viewportRef.current.getBoundingClientRect(),
    );
    isPointerDownRef.current = true;
    lastBoardPointRef.current = { x: mapped.x, y: mapped.y };
    showRipple(mapped.pctX, mapped.pctY);
    void onSendTouch({ action: "down", x: mapped.x, y: mapped.y });
  };

  const handlePointerMove = (e: React.PointerEvent<HTMLDivElement>): void => {
    if (!isPointerDownRef.current || !isStreaming || paused || !viewportRef.current) {
      return;
    }
    const mapped = mapPointerToBoard(
      e.clientX,
      e.clientY,
      viewportRef.current.getBoundingClientRect(),
    );
    lastBoardPointRef.current = { x: mapped.x, y: mapped.y };
    const now = Date.now();
    if (now - lastMoveSentRef.current >= 45) {
      lastMoveSentRef.current = now;
      void onSendTouch({ action: "move", x: mapped.x, y: mapped.y });
    }
  };

  const handlePointerUp = (e: React.PointerEvent<HTMLDivElement>): void => {
    const wasDown = isPointerDownRef.current;
    isPointerDownRef.current = false;
    if (!wasDown || !viewportRef.current || !isStreaming || paused) {
      return;
    }
    const point =
      Number.isFinite(e.clientX) && Number.isFinite(e.clientY)
        ? mapPointerToBoard(e.clientX, e.clientY, viewportRef.current.getBoundingClientRect())
        : lastBoardPointRef.current;
    void onSendTouch({ action: "up", x: point.x, y: point.y });
  };

  const handlePointerCancel = (e: React.PointerEvent<HTMLDivElement>): void => {
    const wasDown = isPointerDownRef.current;
    isPointerDownRef.current = false;
    if (!wasDown || !viewportRef.current || !isStreaming || paused) {
      return;
    }
    const point =
      Number.isFinite(e.clientX) && Number.isFinite(e.clientY)
        ? mapPointerToBoard(e.clientX, e.clientY, viewportRef.current.getBoundingClientRect())
        : lastBoardPointRef.current;
    void onSendTouch({ action: "up", x: point.x, y: point.y });
  };

  const handleQuickConnectSubmit = async (
    e?: React.FormEvent<HTMLFormElement>,
  ): Promise<void> => {
    e?.preventDefault();
    if (connecting) {
      return;
    }
    const secret = quickPassword;
    setQuickPassword("");
    setConnecting(true);
    try {
      await onQuickConnect(secret);
    } finally {
      setConnecting(false);
    }
  };

  const handleCaptureScreenshot = useCallback(async (): Promise<void> => {
    const activeCanvas = streamRenderMode === "canvas" ? streamCanvasRef.current : null;
    const img = streamImgRef.current;
    if ((!activeCanvas && !img) || !isStreaming || paused) {
      onNotify?.("warn", "当前没有可截取的实时画面");
      return;
    }
    try {
      let blob: Blob | null = null;
      if (activeCanvas) {
        blob = await new Promise<Blob | null>((resolve) => {
          activeCanvas.toBlob((out) => resolve(out), "image/png");
        });
      } else if (img) {
        const width = img.naturalWidth > 0 ? img.naturalWidth : BOARD_SCREEN_WIDTH;
        const height = img.naturalHeight > 0 ? img.naturalHeight : BOARD_SCREEN_HEIGHT;
        const canvas = document.createElement("canvas");
        canvas.width = width;
        canvas.height = height;
        const ctx = canvas.getContext("2d");
        if (!ctx) {
          onNotify?.("warn", "当前环境暂不支持截屏导出");
          return;
        }
        ctx.drawImage(img, 0, 0, width, height);
        blob = await new Promise<Blob | null>((resolve) => {
          canvas.toBlob((out) => resolve(out), "image/png");
        });
      }
      if (!blob) {
        onNotify?.("warn", "生成截图失败，请稍后重试");
        return;
      }

      const canWriteClipboardImage =
        typeof ClipboardItem !== "undefined" &&
        typeof navigator !== "undefined" &&
        Boolean(navigator.clipboard) &&
        typeof navigator.clipboard.write === "function";

      if (canWriteClipboardImage) {
        try {
          await navigator.clipboard.write([new ClipboardItem({ "image/png": blob })]);
          onNotify?.("info", "已截屏并复制到剪贴板");
          return;
        } catch {
          // 剪贴板写入图片权限受限时降级为直接下载 PNG
        }
      }

      triggerPngDownload(blob);
      onNotify?.("info", "当前环境不支持图片剪贴板，已自动下载 PNG 截图");
    } catch {
      onNotify?.("warn", "当前画面暂无法截屏");
    }
  }, [isStreaming, paused, streamRenderMode, onNotify]);

  const viewportMenuItems = useMemo<ContextMenuItem[]>(() => {
    const canStop = isStreaming || mirrorStatus.state === "starting";
    return [
      {
        id: "return-desktop",
        label: "返回设备桌面",
        icon: <HomeIcon width={14} height={14} />,
        onSelect: () => {
          void onReturnDesktop();
        },
      },
      {
        id: "key-short",
        label: "物理键短按",
        icon: <KeyIcon width={14} height={14} />,
        onSelect: () => {
          void onSendKey({ key: "func", action: "short_press" });
        },
      },
      {
        id: "key-long",
        label: "物理键长按",
        icon: <KeyIcon width={14} height={14} />,
        onSelect: () => {
          void onSendKey({ key: "func", action: "long_press", hold_ms: 2100 });
        },
      },
      {
        id: "toggle-pause",
        label: paused ? "恢复画面" : "暂停画面",
        icon: paused ? <PlayIcon width={14} height={14} /> : <PauseIcon width={14} height={14} />,
        disabled: !isStreaming,
        separatorBefore: true,
        onSelect: () => {
          setPaused((prev) => !prev);
        },
      },
      {
        id: "capture-frame",
        label: "截屏并复制画面",
        icon: <CameraIcon width={14} height={14} />,
        disabled: !isStreaming || paused,
        onSelect: () => {
          void handleCaptureScreenshot();
        },
      },
      {
        id: "stop-mirror",
        label: "停止投屏",
        icon: <PowerIcon width={14} height={14} />,
        danger: true,
        disabled: !canStop,
        separatorBefore: true,
        onSelect: () => {
          setPaused(false);
          void onStopMirror();
        },
      },
    ];
  }, [
    isStreaming,
    mirrorStatus.state,
    paused,
    onReturnDesktop,
    onSendKey,
    onStopMirror,
    handleCaptureScreenshot,
  ]);

  const primaryActionClass = promotePrimaryCta ? "btn-primary" : "btn-secondary";
  const hostSubtitle = boardHost?.trim() || null;

  const paneBody = (
    <>
      <div className="companion-header">
        <div className="companion-header-title">
          <h2 className="companion-title">
            {boardConnected ? "实时投屏" : "连接设备"}
          </h2>
          {boardConnected && hostSubtitle ? (
            <span className="companion-subtitle mono" title={hostSubtitle}>
              {hostSubtitle}
            </span>
          ) : null}
        </div>
        <button
          type="button"
          className="btn btn-ghost btn-icon-xs"
          aria-label="收起投屏栏"
          title="收起投屏栏"
          onClick={onClose}
        >
          <CloseIcon />
        </button>
      </div>

      {boardConnected ? (
        <div className="companion-body">
          <ContextMenu items={viewportMenuItems}>
            <div
              ref={viewportRef}
              className="mirror-viewport"
              onPointerDown={handlePointerDown}
              onPointerMove={handlePointerMove}
              onPointerUp={handlePointerUp}
              onPointerCancel={handlePointerCancel}
            >
              {shouldConnectStream ? (
                <>
                  <canvas
                    ref={streamCanvasRef}
                    width={BOARD_SCREEN_WIDTH}
                    height={BOARD_SCREEN_HEIGHT}
                    aria-label="松果 CAM 实时画面"
                    className={`mirror-stream-canvas${
                      streamRenderMode === "canvas" ? "" : " is-hidden"
                    }`}
                  />
                  {streamRenderMode === "mjpeg" && isStreaming ? (
                    <img
                      ref={streamImgRef}
                      src={mirrorStreamUrl}
                      alt="松果 CAM 实时画面"
                      className="mirror-stream-img"
                      draggable={false}
                    />
                  ) : null}
                  {streamRenderMode !== "canvas" &&
                  !(streamRenderMode === "mjpeg" && isStreaming) ? (
                    <div className="mirror-placeholder">
                      <MonitorIcon width={24} height={24} className="mirror-placeholder-icon" />
                      <p className="mirror-placeholder-text">正在连接画面...</p>
                    </div>
                  ) : null}
                </>
              ) : (
                <div className="mirror-placeholder">
                  {paused ? (
                    <>
                      <PauseIcon width={24} height={24} className="mirror-placeholder-icon" />
                      <p className="mirror-placeholder-text">画面已暂停</p>
                      <button
                        type="button"
                        className="btn btn-secondary btn-sm"
                        onClick={() => setPaused(false)}
                      >
                        恢复画面
                      </button>
                    </>
                  ) : (
                    <>
                      {mirrorStatus.last_error ? (
                        <>
                          <AlertCircleIcon width={22} height={22} className="mirror-placeholder-icon" />
                          <p className="mirror-placeholder-error">{mirrorStatus.last_error}</p>
                        </>
                      ) : (
                        <MonitorIcon width={26} height={26} className="mirror-placeholder-icon" />
                      )}
                      <button
                        type="button"
                        className={`btn btn-sm ${primaryActionClass}`}
                        onClick={() => {
                          setPaused(false);
                          void onStartMirror({ fps: targetFps, quality });
                        }}
                      >
                        开启投屏
                      </button>
                    </>
                  )}
                </div>
              )}

              {ripple ? (
                <span
                  className="mirror-ripple"
                  style={{ left: `${ripple.pctX}%`, top: `${ripple.pctY}%` }}
                />
              ) : null}
            </div>
          </ContextMenu>

          <div className="companion-controls-bar" role="toolbar" aria-label="设备操控">
            {isStreaming ? (
              <button
                type="button"
                className="btn btn-danger btn-sm"
                aria-label="停止投屏"
                title="停止投屏"
                onClick={() => {
                  setPaused(false);
                  void onStopMirror();
                }}
              >
                停止
              </button>
            ) : null}

            <button
              type="button"
              className="btn btn-secondary btn-sm"
              aria-label="返回桌面"
              title="返回设备桌面"
              onClick={() => void onReturnDesktop()}
            >
              桌面
            </button>

            <HoldActionButton
              label="物理键"
              holdingLabel="长按蓄力"
              completedLabel="已长按"
              size="sm"
              className="companion-hold-btn"
              onTap={() => void onSendKey({ key: "func", action: "short_press" })}
              onHoldComplete={() =>
                void onSendKey({ key: "func", action: "long_press", hold_ms: 2100 })
              }
            />

            <Popover
              open={qualityMenuOpen}
              onOpenChange={setQualityMenuOpen}
              side="top"
              align="end"
              ariaLabel="投屏画质设置"
              className="companion-quality-popover"
              trigger={
                <button
                  type="button"
                  className={`btn btn-ghost btn-sm${qualityMenuOpen ? " is-active" : ""}`}
                  aria-label="画质"
                  title="投屏画质设置"
                >
                  <SlidersIcon width={14} height={14} />
                  <span>画质</span>
                </button>
              }
            >
              <div className="companion-quality-section">
                <span className="companion-quality-label">帧率</span>
                <SegmentedControl
                  id="mirror-fps"
                  ariaLabel="帧率"
                  size="sm"
                  fullWidth
                  mono
                  options={FPS_OPTIONS}
                  value={String(targetFps)}
                  onChange={(next) => {
                    const fps = Number(next);
                    setTargetFps(fps);
                    if (isStreaming) {
                      void onUpdateMirrorOptions({ fps, quality });
                    }
                  }}
                />
              </div>

              <div className="companion-quality-section">
                <span className="companion-quality-label">压缩画质</span>
                <SegmentedControl
                  id="mirror-quality"
                  ariaLabel="压缩画质"
                  size="sm"
                  fullWidth
                  mono
                  options={QUALITY_OPTIONS}
                  value={String(quality)}
                  onChange={(next) => {
                    const q = Number(next);
                    setQuality(q);
                    if (isStreaming) {
                      void onUpdateMirrorOptions({ fps: targetFps, quality: q });
                    }
                  }}
                />
              </div>
            </Popover>
          </div>
        </div>
      ) : (
        <form
          className="companion-body companion-connect"
          onSubmit={(e) => void handleQuickConnectSubmit(e)}
        >
          <p className="companion-connect-msg" title={boardError ?? undefined}>
            {boardError || "通过 USB 直连或局域网连接松果 CAM 后，即可管理应用与实时投屏。"}
          </p>

          <div className="schema-field">
            <label className="schema-label" htmlFor={passwordInputId}>
              设备密码
            </label>
            <input
              id={passwordInputId}
              type="password"
              className="input"
              autoComplete="off"
              value={quickPassword}
              placeholder="留空将尝试免密登录"
              onChange={(e) => setQuickPassword(e.target.value)}
            />
          </div>

          <div className="companion-connect-actions">
            <button
              type="submit"
              className={`btn btn-sm ${primaryActionClass}`}
              disabled={connecting}
            >
              {connecting ? "连接中..." : "连接设备"}
            </button>
            <button
              type="button"
              className="btn btn-ghost btn-sm"
              onClick={onOpenSettings}
            >
              连接设置
            </button>
          </div>
        </form>
      )}
    </>
  );

  return (
    <AnimatePresence initial={false}>
      {open ? (
        drawerMode ? (
          <div key="companion-drawer-shell" className="companion-drawer-shell">
            <motion.div
              className="companion-backdrop"
              aria-hidden="true"
              initial={{ opacity: 0 }}
              animate={{ opacity: 1 }}
              exit={{ opacity: 0 }}
              transition={{ duration: 0.16 }}
              onClick={onClose}
            />
            <motion.aside
              className="companion-pane is-drawer"
              aria-label={boardConnected ? "实时投屏与设备控制" : "快捷连接设备"}
              initial={{ x: 340, opacity: 0.6 }}
              animate={{ x: 0, opacity: 1 }}
              exit={{ x: 340, opacity: 0.6 }}
              transition={DRAWER_SPRING}
            >
              {paneBody}
            </motion.aside>
          </div>
        ) : (
          <motion.aside
            key="companion-dock"
            className="companion-pane"
            aria-label={boardConnected ? "实时投屏与设备控制" : "快捷连接设备"}
            initial={{ opacity: 0, x: 16 }}
            animate={{ opacity: 1, x: 0 }}
            exit={{ opacity: 0, x: 16 }}
            transition={DOCK_TRANSITION}
          >
            {paneBody}
          </motion.aside>
        )
      ) : null}
    </AnimatePresence>
  );
}
