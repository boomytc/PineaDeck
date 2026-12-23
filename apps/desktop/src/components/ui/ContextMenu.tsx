import * as ContextMenuPrimitive from "@radix-ui/react-context-menu";
import { Fragment, type ComponentPropsWithoutRef, type ReactNode } from "react";

export interface ContextMenuItem {
  id?: string;
  label: string;
  icon?: ReactNode;
  onSelect: () => void;
  danger?: boolean;
  disabled?: boolean;
  shortcut?: string;
  separatorBefore?: boolean;
}

export interface ContextMenuProps {
  items: readonly ContextMenuItem[];
  disabled?: boolean;
  contentClassName?: string;
  onOpenChange?: (open: boolean) => void;
  children: ReactNode;
}

export const ContextMenuRoot = ContextMenuPrimitive.Root;
export const ContextMenuTrigger = ContextMenuPrimitive.Trigger;
export const ContextMenuPortal = ContextMenuPrimitive.Portal;

export type ContextMenuContentProps = ComponentPropsWithoutRef<typeof ContextMenuPrimitive.Content>;

export function ContextMenuContent({
  className,
  collisionPadding = 8,
  ...props
}: ContextMenuContentProps) {
  return (
    <ContextMenuPrimitive.Portal>
      <ContextMenuPrimitive.Content
        collisionPadding={collisionPadding}
        className={className ? `ui-context-menu ${className}` : "ui-context-menu"}
        {...props}
      />
    </ContextMenuPrimitive.Portal>
  );
}

export interface ContextMenuActionItemProps
  extends Omit<ComponentPropsWithoutRef<typeof ContextMenuPrimitive.Item>, "children"> {
  label: string;
  icon?: ReactNode;
  danger?: boolean;
  shortcut?: string;
}

export function ContextMenuActionItem({
  label,
  icon,
  danger = false,
  shortcut,
  className,
  ...props
}: ContextMenuActionItemProps) {
  const classes = [
    "ui-context-menu-item",
    danger ? "is-danger" : "",
    className ?? "",
  ]
    .filter(Boolean)
    .join(" ");

  return (
    <ContextMenuPrimitive.Item className={classes} {...props}>
      {icon ? <span className="ui-context-menu-icon">{icon}</span> : null}
      <span className="ui-context-menu-label">{label}</span>
      {shortcut ? <span className="ui-context-menu-shortcut mono">{shortcut}</span> : null}
    </ContextMenuPrimitive.Item>
  );
}

export function ContextMenuSeparator({
  className,
  ...props
}: ComponentPropsWithoutRef<typeof ContextMenuPrimitive.Separator>) {
  return (
    <ContextMenuPrimitive.Separator
      className={className ? `ui-context-menu-separator ${className}` : "ui-context-menu-separator"}
      {...props}
    />
  );
}

export function ContextMenuLabel({
  className,
  ...props
}: ComponentPropsWithoutRef<typeof ContextMenuPrimitive.Label>) {
  return (
    <ContextMenuPrimitive.Label
      className={className ? `ui-context-menu-group-label ${className}` : "ui-context-menu-group-label"}
      {...props}
    />
  );
}

/** 声明式右键上下文菜单：基于 Radix ContextMenu，自动视口碰撞翻转并支持键盘导航。 */
export function ContextMenu({
  items,
  disabled = false,
  contentClassName,
  onOpenChange,
  children,
}: ContextMenuProps) {
  if (disabled || items.length === 0) {
    return <>{children}</>;
  }

  return (
    <ContextMenuPrimitive.Root onOpenChange={onOpenChange}>
      <ContextMenuPrimitive.Trigger asChild>{children}</ContextMenuPrimitive.Trigger>
      <ContextMenuContent className={contentClassName}>
        {items.map((item, index) => {
          const itemKey = item.id ?? `${item.label}-${index}`;
          return (
            <Fragment key={itemKey}>
              {item.separatorBefore && index > 0 ? <ContextMenuSeparator /> : null}
              <ContextMenuActionItem
                label={item.label}
                icon={item.icon}
                danger={item.danger}
                disabled={item.disabled}
                shortcut={item.shortcut}
                onSelect={item.onSelect}
              />
            </Fragment>
          );
        })}
      </ContextMenuContent>
    </ContextMenuPrimitive.Root>
  );
}
