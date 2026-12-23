import * as DialogPrimitive from "@radix-ui/react-dialog";
import { useRef, useState, type ReactNode } from "react";

import { CloseIcon } from "../Icons";

export const DialogRoot = DialogPrimitive.Root;
export const DialogTrigger = DialogPrimitive.Trigger;
export const DialogPortal = DialogPrimitive.Portal;
export const DialogOverlay = DialogPrimitive.Overlay;
export const DialogContent = DialogPrimitive.Content;
export const DialogTitle = DialogPrimitive.Title;
export const DialogDescription = DialogPrimitive.Description;
export const DialogClose = DialogPrimitive.Close;

export interface ModalDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  title: string;
  description?: string;
  size?: "sm" | "md" | "lg";
  showCloseButton?: boolean;
  closeOnOverlayClick?: boolean;
  closeOnEscape?: boolean;
  className?: string;
  footer?: ReactNode;
  children: ReactNode;
}

/** 通用居中模态弹窗：支持焦点锁、Esc 与点击遮罩关闭。 */
export function ModalDialog({
  open,
  onOpenChange,
  title,
  description,
  size = "md",
  showCloseButton = true,
  closeOnOverlayClick = true,
  closeOnEscape = true,
  className,
  footer,
  children,
}: ModalDialogProps) {
  const contentClasses = [
    "ui-dialog-content",
    `ui-dialog-${size}`,
    className ?? "",
  ]
    .filter(Boolean)
    .join(" ");

  return (
    <DialogPrimitive.Root open={open} onOpenChange={onOpenChange}>
      <DialogPrimitive.Portal>
        <DialogPrimitive.Overlay className="ui-dialog-overlay" />
        <DialogPrimitive.Content
          className={contentClasses}
          {...(description ? {} : { "aria-describedby": undefined })}
          onPointerDownOutside={(event) => {
            if (!closeOnOverlayClick) {
              event.preventDefault();
            }
          }}
          onInteractOutside={(event) => {
            if (!closeOnOverlayClick) {
              event.preventDefault();
            }
          }}
          onEscapeKeyDown={(event) => {
            if (!closeOnEscape) {
              event.preventDefault();
            }
          }}
        >
          <div className="ui-dialog-header">
            <div className="ui-dialog-header-text">
              <DialogPrimitive.Title className="ui-dialog-title">{title}</DialogPrimitive.Title>
              {description ? (
                <DialogPrimitive.Description className="ui-dialog-description">
                  {description}
                </DialogPrimitive.Description>
              ) : null}
            </div>
            {showCloseButton ? (
              <DialogPrimitive.Close asChild>
                <button
                  type="button"
                  className="btn btn-ghost btn-icon-xs ui-dialog-close"
                  aria-label="关闭弹窗"
                >
                  <CloseIcon />
                </button>
              </DialogPrimitive.Close>
            ) : null}
          </div>

          <div className="ui-dialog-body">{children}</div>

          {footer ? <div className="ui-dialog-footer">{footer}</div> : null}
        </DialogPrimitive.Content>
      </DialogPrimitive.Portal>
    </DialogPrimitive.Root>
  );
}

export interface ConfirmDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  title: string;
  description: ReactNode;
  confirmLabel?: string;
  cancelLabel?: string;
  tone?: "danger" | "primary";
  busy?: boolean;
  onConfirm: () => void | Promise<void>;
}

/**
 * 危险操作二次确认弹窗：
 * - 禁止点击遮罩误关；
 * - 打开时默认将焦点置于「取消」按钮；
 * - 确认按钮语义清晰，无嵌套边框。
 */
export function ConfirmDialog({
  open,
  onOpenChange,
  title,
  description,
  confirmLabel = "确认",
  cancelLabel = "取消",
  tone = "danger",
  busy: externalBusy = false,
  onConfirm,
}: ConfirmDialogProps) {
  const cancelButtonRef = useRef<HTMLButtonElement | null>(null);
  const [pending, setPending] = useState(false);
  const isBusy = externalBusy || pending;

  const handleConfirmClick = async (): Promise<void> => {
    if (isBusy) {
      return;
    }
    setPending(true);
    try {
      await onConfirm();
      onOpenChange(false);
    } finally {
      setPending(false);
    }
  };

  return (
    <DialogPrimitive.Root
      open={open}
      onOpenChange={(nextOpen) => {
        if (isBusy && !nextOpen) {
          return;
        }
        onOpenChange(nextOpen);
      }}
    >
      <DialogPrimitive.Portal>
        <DialogPrimitive.Overlay className="ui-dialog-overlay" />
        <DialogPrimitive.Content
          role="alertdialog"
          className="ui-dialog-content ui-dialog-sm"
          onOpenAutoFocus={(event) => {
            event.preventDefault();
            cancelButtonRef.current?.focus();
          }}
          onPointerDownOutside={(event) => {
            event.preventDefault();
          }}
          onInteractOutside={(event) => {
            event.preventDefault();
          }}
          onEscapeKeyDown={(event) => {
            if (isBusy) {
              event.preventDefault();
            }
          }}
        >
          <div className="ui-dialog-header">
            <div className="ui-dialog-header-text">
              <DialogPrimitive.Title className="ui-dialog-title">{title}</DialogPrimitive.Title>
              <DialogPrimitive.Description className="ui-dialog-description">
                {description}
              </DialogPrimitive.Description>
            </div>
          </div>

          <div className="ui-dialog-footer">
            <button
              ref={cancelButtonRef}
              type="button"
              className="btn btn-secondary btn-sm"
              disabled={isBusy}
              onClick={() => onOpenChange(false)}
            >
              {cancelLabel}
            </button>
            <button
              type="button"
              className={`btn btn-sm ${tone === "danger" ? "btn-danger-solid" : "btn-primary"}`}
              disabled={isBusy}
              onClick={() => {
                void handleConfirmClick();
              }}
            >
              {isBusy ? "处理中..." : confirmLabel}
            </button>
          </div>
        </DialogPrimitive.Content>
      </DialogPrimitive.Portal>
    </DialogPrimitive.Root>
  );
}
