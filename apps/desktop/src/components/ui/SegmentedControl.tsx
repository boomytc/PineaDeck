import { motion } from "motion/react";
import type { KeyboardEvent, ReactNode } from "react";

export interface SegmentedOption<T extends string = string> {
  value: T;
  label: string;
  icon?: ReactNode;
  disabled?: boolean;
}

export interface SegmentedControlProps<T extends string = string> {
  /** 用于生成唯一 `layoutId`，避免同屏多个分段控件共享滑块动画。 */
  id: string;
  options: readonly SegmentedOption<T>[];
  value: T;
  onChange: (value: T) => void;
  ariaLabel: string;
  size?: "sm" | "md";
  fullWidth?: boolean;
  mono?: boolean;
  className?: string;
}

const PILL_SPRING = {
  type: "spring" as const,
  stiffness: 520,
  damping: 38,
};

/**
 * 基于 `motion/react` `layoutId` 弹簧滑块的分段控件：
 * - 全态锁定 `font-weight: 500`，切换零文字宽度抖动；
 * - 支持左右方向键与 Home/End 键盘切换。
 */
export function SegmentedControl<T extends string = string>({
  id,
  options,
  value,
  onChange,
  ariaLabel,
  size = "md",
  fullWidth = false,
  mono = false,
  className,
}: SegmentedControlProps<T>) {
  const handleKeyDown = (event: KeyboardEvent<HTMLButtonElement>, currentIndex: number): void => {
    const enabledIndices = options
      .map((opt, idx) => (opt.disabled ? -1 : idx))
      .filter((idx) => idx >= 0);
    if (enabledIndices.length <= 1) {
      return;
    }

    const pos = enabledIndices.indexOf(currentIndex);
    if (pos === -1) {
      return;
    }

    let nextIndex: number | null = null;
    if (event.key === "ArrowRight" || event.key === "ArrowDown") {
      nextIndex = enabledIndices[(pos + 1) % enabledIndices.length];
    } else if (event.key === "ArrowLeft" || event.key === "ArrowUp") {
      nextIndex = enabledIndices[(pos - 1 + enabledIndices.length) % enabledIndices.length];
    } else if (event.key === "Home") {
      nextIndex = enabledIndices[0];
    } else if (event.key === "End") {
      nextIndex = enabledIndices[enabledIndices.length - 1];
    }

    if (nextIndex !== null) {
      event.preventDefault();
      const target = options[nextIndex];
      if (target && target.value !== value) {
        onChange(target.value);
      }
      const group = event.currentTarget.parentElement;
      const buttons = group?.querySelectorAll<HTMLButtonElement>('[role="radio"]');
      buttons?.[nextIndex]?.focus();
    }
  };

  const rootClasses = [
    "ui-segmented",
    `ui-segmented-${size}`,
    fullWidth ? "ui-segmented-full" : "",
    className ?? "",
  ]
    .filter(Boolean)
    .join(" ");

  return (
    <div className={rootClasses} role="radiogroup" aria-label={ariaLabel}>
      {options.map((option, index) => {
        const active = option.value === value;
        const itemClasses = [
          "ui-segmented-item",
          active ? "is-active" : "",
          mono ? "mono" : "",
        ]
          .filter(Boolean)
          .join(" ");

        return (
          <button
            key={option.value}
            type="button"
            role="radio"
            aria-checked={active}
            tabIndex={active ? 0 : -1}
            disabled={option.disabled}
            className={itemClasses}
            onClick={() => {
              if (!option.disabled && option.value !== value) {
                onChange(option.value);
              }
            }}
            onKeyDown={(event) => handleKeyDown(event, index)}
          >
            {active ? (
              <motion.span
                layoutId={`segmented-${id}`}
                className="ui-segmented-pill"
                transition={PILL_SPRING}
                aria-hidden="true"
              />
            ) : null}
            <span className="ui-segmented-label">
              {option.icon}
              <span>{option.label}</span>
            </span>
          </button>
        );
      })}
    </div>
  );
}
