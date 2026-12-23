import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type KeyboardEvent,
  type PointerEvent,
  type ReactNode,
} from "react";

const DEFAULT_HOLD_MS = 950;
const DEFAULT_TAP_THRESHOLD_MS = 240;
const COMPLETE_FLASH_MS = 260;
const POINTER_SLOP_PX = 6;

export interface HoldActionButtonProps {
  label: string;
  holdingLabel?: string;
  completedLabel?: string;
  icon?: ReactNode;
  onTap: () => void;
  onHoldComplete: () => void;
  /** 蓄力触发长按所需时长（毫秒），默认 950ms。 */
  holdMs?: number;
  /** 轻点短按阈值（毫秒），按下后小于该时长抬起触发 `onTap`，默认 240ms。 */
  tapThresholdMs?: number;
  disabled?: boolean;
  title?: string;
  ariaLabel?: string;
  className?: string;
  size?: "xs" | "sm" | "md";
  tone?: "secondary" | "warn" | "danger";
}

function safeSetPointerCapture(target: HTMLButtonElement, pointerId: number): void {
  if (typeof target.setPointerCapture !== "function") {
    return;
  }
  try {
    target.setPointerCapture(pointerId);
  } catch {
    // 合成事件或无活跃指针的测试环境忽略捕获异常
  }
}

function safeReleasePointerCapture(target: HTMLButtonElement, pointerId: number): void {
  if (typeof target.releasePointerCapture !== "function") {
    return;
  }
  try {
    if (typeof target.hasPointerCapture !== "function" || target.hasPointerCapture(pointerId)) {
      target.releasePointerCapture(pointerId);
    }
  } catch {
    // 已释放指针时忽略
  }
}

/**
 * LightUI `confirm-taxonomy` 蓄力确认按钮：
 * - 轻点（按下后 `< 240ms` 抬起且未移出）触发 `onTap`；
 * - 按住期间平滑推进内部填充层宽度（`0% → 100%`），满格立即触发 `onHoldComplete` 并短暂完成闪动；
 * - 提前松手、移出或被中断立即归零取消，不误触发任何长按回调。
 */
export function HoldActionButton({
  label,
  holdingLabel,
  completedLabel,
  icon,
  onTap,
  onHoldComplete,
  holdMs = DEFAULT_HOLD_MS,
  tapThresholdMs = DEFAULT_TAP_THRESHOLD_MS,
  disabled = false,
  title = "轻点短按，按住长按",
  ariaLabel,
  className,
  size = "sm",
  tone = "secondary",
}: HoldActionButtonProps) {
  const [holding, setHolding] = useState(false);
  const [progress, setProgress] = useState(0);
  const [completedFlash, setCompletedFlash] = useState(false);

  const activeRef = useRef(false);
  const completedRef = useRef(false);
  const startTimeRef = useRef(0);
  const pointerIdRef = useRef<number | null>(null);
  const rafIdRef = useRef<number | null>(null);
  const flashTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const buttonRef = useRef<HTMLButtonElement | null>(null);

  const onTapRef = useRef(onTap);
  const onHoldCompleteRef = useRef(onHoldComplete);
  onTapRef.current = onTap;
  onHoldCompleteRef.current = onHoldComplete;

  const stopAnimation = useCallback(() => {
    if (rafIdRef.current !== null && typeof cancelAnimationFrame === "function") {
      cancelAnimationFrame(rafIdRef.current);
      rafIdRef.current = null;
    }
  }, []);

  const clearFlashTimer = useCallback(() => {
    if (flashTimerRef.current !== null) {
      clearTimeout(flashTimerRef.current);
      flashTimerRef.current = null;
    }
  }, []);

  const resetHold = useCallback(() => {
    stopAnimation();
    const activePointerId = pointerIdRef.current;
    if (activePointerId !== null && buttonRef.current) {
      safeReleasePointerCapture(buttonRef.current, activePointerId);
    }
    activeRef.current = false;
    pointerIdRef.current = null;
    setHolding(false);
    setProgress(0);
  }, [stopAnimation]);

  const triggerComplete = useCallback(() => {
    stopAnimation();
    const activePointerId = pointerIdRef.current;
    if (activePointerId !== null && buttonRef.current) {
      safeReleasePointerCapture(buttonRef.current, activePointerId);
    }
    activeRef.current = false;
    completedRef.current = true;
    pointerIdRef.current = null;
    setHolding(false);
    setProgress(1);
    setCompletedFlash(true);

    clearFlashTimer();
    flashTimerRef.current = setTimeout(() => {
      flashTimerRef.current = null;
      setCompletedFlash(false);
      setProgress(0);
    }, COMPLETE_FLASH_MS);

    onHoldCompleteRef.current();
  }, [clearFlashTimer, stopAnimation]);

  const startHold = useCallback(
    (pointerId: number | null) => {
      if (disabled || activeRef.current) {
        return;
      }
      clearFlashTimer();
      setCompletedFlash(false);
      activeRef.current = true;
      completedRef.current = false;
      pointerIdRef.current = pointerId;
      startTimeRef.current = Date.now();
      setHolding(true);
      setProgress(0);

      const safeHoldMs = Math.max(100, holdMs);
      const tick = (): void => {
        if (!activeRef.current) {
          return;
        }
        const elapsed = Date.now() - startTimeRef.current;
        const nextProgress = Math.min(1, Math.max(0, elapsed / safeHoldMs));
        if (nextProgress >= 1) {
          triggerComplete();
          return;
        }
        setProgress(nextProgress);
        if (typeof requestAnimationFrame === "function") {
          rafIdRef.current = requestAnimationFrame(tick);
        }
      };

      if (typeof requestAnimationFrame === "function") {
        rafIdRef.current = requestAnimationFrame(tick);
      }
    },
    [clearFlashTimer, disabled, holdMs, triggerComplete],
  );

  const finishPress = useCallback(() => {
    if (!activeRef.current) {
      return;
    }
    const elapsed = Date.now() - startTimeRef.current;
    const wasCompleted = completedRef.current;
    resetHold();
    if (!wasCompleted && elapsed < tapThresholdMs) {
      onTapRef.current();
    }
  }, [resetHold, tapThresholdMs]);

  useEffect(() => {
    if (disabled && activeRef.current) {
      resetHold();
    }
  }, [disabled, resetHold]);

  useEffect(() => {
    return () => {
      stopAnimation();
      clearFlashTimer();
    };
  }, [clearFlashTimer, stopAnimation]);

  const handlePointerDown = (event: PointerEvent<HTMLButtonElement>): void => {
    if (disabled) {
      return;
    }
    // 仅响应主按键，保留右键菜单行为
    if (event.pointerType === "mouse" && event.button !== 0) {
      return;
    }
    safeSetPointerCapture(event.currentTarget, event.pointerId);
    startHold(event.pointerId);
  };

  const handlePointerMove = (event: PointerEvent<HTMLButtonElement>): void => {
    if (!activeRef.current || !buttonRef.current) {
      return;
    }
    const rect = buttonRef.current.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) {
      return;
    }
    const outside =
      event.clientX < rect.left - POINTER_SLOP_PX ||
      event.clientX > rect.right + POINTER_SLOP_PX ||
      event.clientY < rect.top - POINTER_SLOP_PX ||
      event.clientY > rect.bottom + POINTER_SLOP_PX;
    if (outside) {
      resetHold();
    }
  };

  const handlePointerUp = (): void => {
    finishPress();
  };

  const handlePointerCancel = (): void => {
    if (activeRef.current) {
      resetHold();
    }
  };

  const handlePointerLeave = (): void => {
    if (activeRef.current) {
      resetHold();
    }
  };

  const handleKeyDown = (event: KeyboardEvent<HTMLButtonElement>): void => {
    if (disabled || event.repeat) {
      return;
    }
    if (event.key === " " || event.key === "Enter") {
      event.preventDefault();
      startHold(null);
    }
  };

  const handleKeyUp = (event: KeyboardEvent<HTMLButtonElement>): void => {
    if (event.key === " " || event.key === "Enter") {
      event.preventDefault();
      finishPress();
    }
  };

  const displayLabel = completedFlash
    ? (completedLabel ?? label)
    : holding
      ? (holdingLabel ?? label)
      : label;

  const sizeClass = size === "xs" ? "btn-xs" : size === "sm" ? "btn-sm" : "";
  const toneClass =
    tone === "danger" ? "btn-danger" : tone === "warn" ? "btn-warn" : "btn-secondary";
  const classes = [
    "btn",
    sizeClass,
    toneClass,
    "hold-action-btn",
    holding ? "is-holding" : "",
    completedFlash ? "is-completed" : "",
    className ?? "",
  ]
    .filter(Boolean)
    .join(" ");

  const fillPercent = Math.round(progress * 1000) / 10;

  return (
    <button
      ref={buttonRef}
      type="button"
      className={classes}
      disabled={disabled}
      title={title}
      aria-label={ariaLabel ?? `${label}（${title}）`}
      data-holding={holding ? "true" : "false"}
      data-completed={completedFlash ? "true" : "false"}
      onContextMenu={(event) => event.preventDefault()}
      onPointerDown={handlePointerDown}
      onPointerMove={handlePointerMove}
      onPointerUp={handlePointerUp}
      onPointerCancel={handlePointerCancel}
      onPointerLeave={handlePointerLeave}
      onKeyDown={handleKeyDown}
      onKeyUp={handleKeyUp}
      onBlur={() => {
        if (activeRef.current) {
          resetHold();
        }
      }}
    >
      <span
        className="hold-action-fill"
        style={{ width: `${fillPercent}%` }}
        aria-hidden="true"
      />
      <span className="hold-action-content">
        {icon}
        <span>{displayLabel}</span>
      </span>
    </button>
  );
}
