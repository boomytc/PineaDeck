import * as PopoverPrimitive from "@radix-ui/react-popover";
import type { ComponentPropsWithoutRef, ReactNode } from "react";

export const PopoverRoot = PopoverPrimitive.Root;
export const PopoverTrigger = PopoverPrimitive.Trigger;
export const PopoverAnchor = PopoverPrimitive.Anchor;
export const PopoverClose = PopoverPrimitive.Close;

export type PopoverContentProps = ComponentPropsWithoutRef<typeof PopoverPrimitive.Content>;

/** Radix Popover 浮层内容：自带碰撞避让、偏移与触发点方向入场动效。 */
export function PopoverContent({
  className,
  sideOffset = 6,
  collisionPadding = 8,
  align = "end",
  ...props
}: PopoverContentProps) {
  return (
    <PopoverPrimitive.Portal>
      <PopoverPrimitive.Content
        sideOffset={sideOffset}
        collisionPadding={collisionPadding}
        align={align}
        className={className ? `ui-popover-content ${className}` : "ui-popover-content"}
        {...props}
      />
    </PopoverPrimitive.Portal>
  );
}

export interface PopoverProps {
  open?: boolean;
  defaultOpen?: boolean;
  onOpenChange?: (open: boolean) => void;
  trigger: ReactNode;
  children: ReactNode;
  side?: "top" | "right" | "bottom" | "left";
  align?: "start" | "center" | "end";
  sideOffset?: number;
  collisionPadding?: number;
  className?: string;
  ariaLabel?: string;
}

/** 快捷组合浮层容器，适用于画质选择、轻量过滤与辅助配置。 */
export function Popover({
  open,
  defaultOpen,
  onOpenChange,
  trigger,
  children,
  side = "bottom",
  align = "end",
  sideOffset = 6,
  collisionPadding = 8,
  className,
  ariaLabel,
}: PopoverProps) {
  return (
    <PopoverPrimitive.Root
      open={open}
      defaultOpen={defaultOpen}
      onOpenChange={onOpenChange}
    >
      <PopoverPrimitive.Trigger asChild>{trigger}</PopoverPrimitive.Trigger>
      <PopoverContent
        side={side}
        align={align}
        sideOffset={sideOffset}
        collisionPadding={collisionPadding}
        className={className}
        aria-label={ariaLabel}
      >
        {children}
      </PopoverContent>
    </PopoverPrimitive.Root>
  );
}
