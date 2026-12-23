import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { BoardAppInfo, PluginConsoleItem } from "../src/api/types";
import { CommandPalette } from "../src/components/CommandPalette";
import { HardwareOnboarding } from "../src/components/HardwareOnboarding";
import { HoldActionButton } from "../src/components/HoldActionButton";
import { ContextMenu } from "../src/components/ui/ContextMenu";
import { ConfirmDialog, ModalDialog } from "../src/components/ui/Dialog";
import { Popover } from "../src/components/ui/Popover";
import { SegmentedControl } from "../src/components/ui/SegmentedControl";
import type { RegisteredPluginPage } from "../src/plugins/registry";

const SAMPLE_APPS: BoardAppInfo[] = [
  {
    id: "camera_demo",
    name: "相机预览",
    version: "1.0.0",
    author: "TestAuthor",
    description: "查看实时画面",
    icon_path: null,
    icon_hash: null,
    running: true,
    protected: false,
    order_index: 0,
  },
  {
    id: "clock_widget",
    name: "桌面时钟",
    version: "1.2.0",
    author: "TestAuthor",
    description: "极简数字时钟",
    icon_path: null,
    icon_hash: null,
    running: false,
    protected: false,
    order_index: 1,
  },
];

const SAMPLE_PLUGINS: PluginConsoleItem[] = [
  {
    id: "custom_plugin",
    name: "自定义示例插件",
    version: "0.1.0",
    source: "external",
    enabled: true,
    lifecycle_state: "running",
    health: "healthy",
    board_installed: false,
    ui_bundle_url: "/api/plugins/custom_plugin/ui/index.js",
    external_web_url: null,
    last_error: null,
    description: "动态注入测试插件",
  },
];

const SAMPLE_PAGES: RegisteredPluginPage[] = [
  {
    id: "overview",
    title: "插件实时看板",
    pluginId: "custom_plugin",
    pluginName: "自定义示例插件",
    key: "custom_plugin:overview",
    reloadToken: 1,
    mount: () => {},
  },
];

describe("桌面端 v2 交互原语与基础组件单测", () => {
  beforeEach(() => {
    if (typeof Element !== "undefined" && typeof Element.prototype.scrollIntoView !== "function") {
      Element.prototype.scrollIntoView = vi.fn();
    }
    if (typeof window !== "undefined" && typeof window.ResizeObserver !== "function") {
      window.ResizeObserver = class ResizeObserver {
        observe() {}
        unobserve() {}
        disconnect() {}
      };
    }
  });

  afterEach(() => {
    vi.useRealTimers();
    cleanup();
  });

  describe("HoldActionButton 蓄力确认按钮", () => {
    it("轻点（< 240ms）触发 onTap 且不触发 onHoldComplete", () => {
      vi.useFakeTimers();
      const onTap = vi.fn();
      const onHoldComplete = vi.fn();

      render(
        <HoldActionButton
          label="物理键"
          onTap={onTap}
          onHoldComplete={onHoldComplete}
          holdMs={950}
        />,
      );

      const button = screen.getByRole("button", { name: /物理键/ });
      fireEvent.pointerDown(button, { button: 0, pointerId: 1, pointerType: "mouse" });
      act(() => {
        vi.advanceTimersByTime(120);
      });
      fireEvent.pointerUp(button, { button: 0, pointerId: 1, pointerType: "mouse" });

      expect(onTap).toHaveBeenCalledTimes(1);
      expect(onHoldComplete).not.toHaveBeenCalled();

      const fill = button.querySelector<HTMLSpanElement>(".hold-action-fill");
      expect(fill?.style.width).toBe("0%");
    });

    it("按住持续蓄力推进填充层并在满格时立即触发 onHoldComplete", () => {
      vi.useFakeTimers();
      const onTap = vi.fn();
      const onHoldComplete = vi.fn();

      render(
        <HoldActionButton
          label="物理键"
          onTap={onTap}
          onHoldComplete={onHoldComplete}
          holdMs={950}
        />,
      );

      const button = screen.getByRole("button", { name: /物理键/ });
      const fill = button.querySelector<HTMLSpanElement>(".hold-action-fill")!;

      fireEvent.pointerDown(button, { button: 0, pointerId: 2, pointerType: "mouse" });
      act(() => {
        vi.advanceTimersByTime(475);
      });

      const midWidth = Number.parseFloat(fill.style.width);
      expect(midWidth).toBeGreaterThan(35);
      expect(midWidth).toBeLessThan(80);
      expect(onHoldComplete).not.toHaveBeenCalled();

      act(() => {
        vi.advanceTimersByTime(520);
      });

      expect(onHoldComplete).toHaveBeenCalledTimes(1);
      expect(onTap).not.toHaveBeenCalled();
      expect(button.getAttribute("data-completed")).toBe("true");

      // 松手不重复触发 onTap
      fireEvent.pointerUp(button, { button: 0, pointerId: 2, pointerType: "mouse" });
      expect(onTap).not.toHaveBeenCalled();
      expect(onHoldComplete).toHaveBeenCalledTimes(1);

      // 闪动结束后填充层归零
      act(() => {
        vi.advanceTimersByTime(300);
      });
      expect(fill.style.width).toBe("0%");
    });

    it("蓄力中途提前松手或离开立即归零取消且不触发任何回调", () => {
      vi.useFakeTimers();
      const onTap = vi.fn();
      const onHoldComplete = vi.fn();

      render(
        <HoldActionButton
          label="物理键"
          onTap={onTap}
          onHoldComplete={onHoldComplete}
          holdMs={950}
        />,
      );

      const button = screen.getByRole("button", { name: /物理键/ });
      const fill = button.querySelector<HTMLSpanElement>(".hold-action-fill")!;

      // 中途松手（介于 240ms 与 950ms 之间）
      fireEvent.pointerDown(button, { button: 0, pointerId: 3, pointerType: "mouse" });
      act(() => {
        vi.advanceTimersByTime(500);
      });
      expect(Number.parseFloat(fill.style.width)).toBeGreaterThan(40);

      fireEvent.pointerUp(button, { button: 0, pointerId: 3, pointerType: "mouse" });
      expect(fill.style.width).toBe("0%");
      expect(onTap).not.toHaveBeenCalled();
      expect(onHoldComplete).not.toHaveBeenCalled();

      // 指针取消 / 移出同样立即归零取消
      fireEvent.pointerDown(button, { button: 0, pointerId: 4, pointerType: "mouse" });
      act(() => {
        vi.advanceTimersByTime(300);
      });
      fireEvent.pointerLeave(button, { pointerId: 4 });
      act(() => {
        vi.advanceTimersByTime(900);
      });
      expect(fill.style.width).toBe("0%");
      expect(onTap).not.toHaveBeenCalled();
      expect(onHoldComplete).not.toHaveBeenCalled();
    });
  });

  describe("SegmentedControl 弹簧滑块分段控件", () => {
    it("支持点击与方向键切换，并保持全态选中语义与滑块挂载", () => {
      const onChange = vi.fn();
      const options = [
        { value: "all", label: "全部" },
        { value: "user", label: "用户应用" },
      ] as const;

      const { rerender } = render(
        <SegmentedControl
          id="deck-filter"
          ariaLabel="应用筛选"
          options={options}
          value="all"
          onChange={onChange}
        />,
      );

      const allBtn = screen.getByRole("radio", { name: "全部" });
      const userBtn = screen.getByRole("radio", { name: "用户应用" });
      expect(allBtn.getAttribute("aria-checked")).toBe("true");
      expect(userBtn.getAttribute("aria-checked")).toBe("false");
      expect(allBtn.querySelector(".ui-segmented-pill")).not.toBeNull();
      expect(userBtn.querySelector(".ui-segmented-pill")).toBeNull();

      fireEvent.click(userBtn);
      expect(onChange).toHaveBeenCalledWith("user");

      rerender(
        <SegmentedControl
          id="deck-filter"
          ariaLabel="应用筛选"
          options={options}
          value="user"
          onChange={onChange}
        />,
      );
      expect(screen.getByRole("radio", { name: "用户应用" }).getAttribute("aria-checked")).toBe("true");
      expect(screen.getByRole("radio", { name: "用户应用" }).querySelector(".ui-segmented-pill")).not.toBeNull();

      // 方向键向左切回第一项
      fireEvent.keyDown(screen.getByRole("radio", { name: "用户应用" }), { key: "ArrowLeft" });
      expect(onChange).toHaveBeenCalledWith("all");
    });
  });

  describe("CommandPalette 全局命令面板", () => {
    it("响应 ⌘K / Ctrl+K 唤出与关闭，支持搜索筛选并执行动态命令", () => {
      const onOpenChange = vi.fn();
      const onLaunchApp = vi.fn();
      const onOpenPluginSettings = vi.fn();
      const onSelectRoute = vi.fn();
      const onToggleMirror = vi.fn();
      const onReturnDesktop = vi.fn();
      const onToggleCompanion = vi.fn();
      const onConnectDevice = vi.fn();
      const onChangeTheme = vi.fn();
      const onCopyDiagnostics = vi.fn();

      const commonProps = {
        boardConnected: true,
        mirrorStreaming: false,
        companionOpen: true,
        theme: "system" as const,
        apps: SAMPLE_APPS,
        plugins: SAMPLE_PLUGINS,
        pluginPages: SAMPLE_PAGES,
        onOpenChange,
        onSelectRoute,
        onOpenPluginSettings,
        onLaunchApp,
        onToggleMirror,
        onReturnDesktop,
        onToggleCompanion,
        onConnectDevice,
        onChangeTheme,
        onCopyDiagnostics,
      };

      const { rerender } = render(<CommandPalette open={false} {...commonProps} />);

      // 全局 ⌘K 唤出
      fireEvent.keyDown(window, { key: "k", metaKey: true });
      expect(onOpenChange).toHaveBeenCalledWith(true);

      rerender(<CommandPalette open={true} {...commonProps} />);
      const input = screen.getByPlaceholderText(/搜索设备应用/);
      expect(input).toBeTruthy();

      // 动态展示设备应用、动态插件页与动态插件设置
      expect(screen.getByText("相机预览")).toBeTruthy();
      expect(screen.getByText("插件实时看板")).toBeTruthy();
      expect(screen.getByText("自定义示例插件 设置")).toBeTruthy();

      // 输入框内按 Ctrl+K 也能直接关闭
      fireEvent.keyDown(input, { key: "k", ctrlKey: true });
      expect(onOpenChange).toHaveBeenCalledWith(false);

      // 输入关键词筛选，空分组带有 hidden 属性以便 CSS 完整隐藏
      fireEvent.change(input, { target: { value: "桌面时钟" } });
      expect(screen.getByText("桌面时钟")).toBeTruthy();
      expect(screen.queryByText("相机预览")).toBeNull();
      const hiddenGroups = document.querySelectorAll(".cmdk-group[hidden]");
      expect(hiddenGroups.length).toBeGreaterThan(0);

      fireEvent.click(screen.getByText("桌面时钟"));
      expect(onLaunchApp).toHaveBeenCalledWith("clock_widget");
      expect(onOpenChange).toHaveBeenLastCalledWith(false);
    });
  });

  describe("HardwareOnboarding 未连接硬件引导舞台", () => {
    it("提交密码后立即清空输入框并触发 onConnect，点击连接设置跳转", async () => {
      const onConnect = vi.fn(async () => {});
      const onOpenSettings = vi.fn();

      render(
        <HardwareOnboarding
          defaultHostHint="10.79.64.1"
          onConnect={onConnect}
          onOpenSettings={onOpenSettings}
        />,
      );

      const passwordInput = screen.getByLabelText("设备密码") as HTMLInputElement;
      fireEvent.change(passwordInput, { target: { value: "secret-pass" } });
      expect(passwordInput.value).toBe("secret-pass");

      fireEvent.click(screen.getByRole("button", { name: "连接设备" }));

      // 提交瞬间立即清空密码，绝不滞留 DOM 状态
      expect(passwordInput.value).toBe("");
      await waitFor(() => {
        expect(onConnect).toHaveBeenCalledWith("secret-pass");
      });

      fireEvent.click(screen.getByRole("button", { name: "连接设置" }));
      expect(onOpenSettings).toHaveBeenCalledTimes(1);
    });
  });

  describe("Dialog 与 ConfirmDialog 焦点与防误触规则", () => {
    it("ConfirmDialog 打开默认聚焦取消按钮且支持确认执行", async () => {
      const onOpenChange = vi.fn();
      const onConfirm = vi.fn();

      render(
        <ConfirmDialog
          open={true}
          onOpenChange={onOpenChange}
          title="卸载应用"
          description="卸载后设备端文件将被移除，是否继续？"
          confirmLabel="卸载"
          onConfirm={onConfirm}
        />,
      );

      const cancelBtn = screen.getByRole("button", { name: "取消" });
      await waitFor(() => {
        expect(document.activeElement).toBe(cancelBtn);
      });

      fireEvent.click(screen.getByRole("button", { name: "卸载" }));
      await waitFor(() => {
        expect(onConfirm).toHaveBeenCalledTimes(1);
        expect(onOpenChange).toHaveBeenCalledWith(false);
      });
    });

    it("ModalDialog 展示标题、正文与关闭按钮", () => {
      const onOpenChange = vi.fn();
      render(
        <ModalDialog open={true} onOpenChange={onOpenChange} title="添加插件">
          <div>表单正文</div>
        </ModalDialog>,
      );

      expect(screen.getByText("添加插件")).toBeTruthy();
      expect(screen.getByText("表单正文")).toBeTruthy();
      fireEvent.click(screen.getByRole("button", { name: "关闭弹窗" }));
      expect(onOpenChange).toHaveBeenCalledWith(false);
    });
  });

  describe("ContextMenu 与 Popover 浮层原语", () => {
    it("ContextMenu 右键展开声明式菜单项、分隔线与 danger 项并触发 onSelect", async () => {
      const onLaunch = vi.fn();
      const onUninstall = vi.fn();

      render(
        <ContextMenu
          items={[
            { label: "启动应用", onSelect: onLaunch },
            { label: "卸载...", onSelect: onUninstall, danger: true, separatorBefore: true },
          ]}
        >
          <div data-testid="app-tile">相机预览</div>
        </ContextMenu>,
      );

      fireEvent.contextMenu(screen.getByTestId("app-tile"));

      const uninstallItem = await screen.findByRole("menuitem", { name: "卸载..." });
      expect(uninstallItem.className).toContain("is-danger");
      expect(screen.getByRole("separator")).toBeTruthy();

      fireEvent.click(uninstallItem);
      expect(onUninstall).toHaveBeenCalledTimes(1);
      expect(onLaunch).not.toHaveBeenCalled();
    });

    it("Popover 点击触发按钮展开并展示浮层内容", async () => {
      render(
        <Popover
          ariaLabel="画质设置"
          trigger={<button type="button">画质</button>}
        >
          <div>帧率选择区</div>
        </Popover>,
      );

      fireEvent.click(screen.getByRole("button", { name: "画质" }));
      expect(await screen.findByText("帧率选择区")).toBeTruthy();
    });
  });
});
