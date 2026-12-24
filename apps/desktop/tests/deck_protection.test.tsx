import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { isAppProtected } from "../src/api/protection";
import type { BoardAppInfo, MirrorKeyEvent, MirrorStatus, MirrorTouchEvent } from "../src/api/types";
import { DeviceCompanionPane } from "../src/components/DeviceCompanionPane";
import { DeckView } from "../src/views/DeckView";
import { splitCommandLine } from "../src/views/PluginsView";

const SAMPLE_APPS: BoardAppInfo[] = [
  {
    id: "launcher",
    name: "设备桌面",
    version: "1.0.0",
    author: "Sipeed",
    description: "",
    icon_path: null,
    icon_hash: null,
    running: true,
    protected: true,
    order_index: 0,
  },
  {
    id: "camera",
    name: "相机",
    version: "1.2.0",
    author: "Sipeed Ltd",
    description: "内置相机应用",
    icon_path: null,
    icon_hash: null,
    running: false,
    protected: false,
    order_index: 1,
  },
  {
    id: "sys_monitor",
    name: "系统监控",
    version: "0.2.0",
    author: "PineaDeck",
    description: "本机资源实时概览",
    icon_path: null,
    icon_hash: null,
    running: false,
    protected: false,
    order_index: 2,
  },
];

function pointer(target: Element | Window, type: string, x: number, id = 1) {
  const event = new MouseEvent(type, { bubbles: true, clientX: x, clientY: 10 });
  Object.defineProperty(event, "pointerId", { value: id });
  fireEvent(target, event);
}

function hover(tile: Element | null) {
  // jsdom 没有布局引擎，给目标槽位设置固定几何尺寸。
  if (tile) {
    const cells = tile.closest(".app-grid")!.querySelectorAll(".app-tile-cell");
    for (const cell of cells) {
      Object.defineProperties(cell, {
        offsetLeft: { configurable: true, value: cell.contains(tile) ? 100 : 0 },
        offsetWidth: { configurable: true, value: 90 },
        offsetHeight: { configurable: true, value: 68 },
      });
    }
  }
  Object.defineProperty(document, "elementFromPoint", { configurable: true, value: () => tile });
}

function drag(source: Element, target: Element) {
  hover(target);
  pointer(source, "pointerdown", 10);
  pointer(window, "pointermove", 110);
  pointer(window, "pointermove", 111);
  pointer(window, "pointerup", 111);
}

const IDLE_MIRROR: MirrorStatus = {
  state: "idle",
  host: null,
  fps: 0,
  target_fps: 10,
  quality: 75,
  viewers: 0,
  osd_active: false,
  kbps: 0,
  last_error: null,
};

function makeManyApps(count: number): BoardAppInfo[] {
  return Array.from({ length: count }, (_, idx) => ({
    id: `app_${idx + 1}`,
    name: `示例应用 ${idx + 1}`,
    version: "1.0.0",
    author: "PineaDeck",
    description: `应用说明 ${idx + 1}`,
    icon_path: null,
    icon_hash: null,
    running: false,
    protected: false,
    order_index: idx,
  }));
}

describe("v2 DeckView 网格、直接拖拽重排、右键/弹窗卸载与伴随栏回归测试", () => {
  beforeEach(() => {
    window.history.replaceState(null, "", "/");
    if (typeof window.ResizeObserver !== "function") {
      window.ResizeObserver = class ResizeObserver {
        observe() {}
        unobserve() {}
        disconnect() {}
      };
    }
  });

  afterEach(() => {
    vi.useRealTimers();
    Reflect.deleteProperty(document, "elementFromPoint");
    cleanup();
    window.history.replaceState(null, "", "/");
  });

  it("isAppProtected 强制识别受保护标志、不可变系统 ID 与预装作者", () => {
    expect(isAppProtected({ id: "launcher", author: "custom", protected: false })).toBe(true);
    expect(isAppProtected({ id: "settings", author: "", protected: false })).toBe(true);
    expect(isAppProtected({ id: "app_store", author: "", protected: false })).toBe(true);
    expect(isAppProtected({ id: "camera", author: "Sipeed Ltd", protected: false })).toBe(true);
    expect(isAppProtected({ id: "custom_app", author: "PineaDeck", protected: false })).toBe(
      false,
    );
  });

  it("移除「桌面排序」Tab，使用 .app-grid，日常隐藏卸载按钮并通过右键与居中 ConfirmDialog 完成安全卸载", async () => {
    const onLaunchApp = vi.fn(async () => {});
    const onUninstallApp = vi.fn(async () => {});
    const onSaveDesktopOrder = vi.fn(async () => {});

    const { container } = render(
      <DeckView
        boardConnected={true}
        apps={SAMPLE_APPS}
        getAppIconUrl={(id) => `/api/board/apps/${id}/icon`}
        onRefreshApps={async () => {}}
        onLaunchApp={onLaunchApp}
        onUninstallApp={onUninstallApp}
        onSaveDesktopOrder={onSaveDesktopOrder}
      />,
    );

    // 彻底移除「桌面排序」Tab，仅保留「全部」与「用户应用」分段滑块
    expect(screen.queryByText("桌面排序")).toBeNull();
    expect(screen.getByRole("radio", { name: "全部" })).toBeDefined();
    expect(screen.getByRole("radio", { name: "用户应用" })).toBeDefined();
    expect(container.querySelector(".app-grid")).not.toBeNull();

    // 日常完全隐藏任何内联卸载按钮；预装应用无 ⋯ 更多按钮
    expect(screen.queryByRole("button", { name: /^卸载/ })).toBeNull();
    expect(screen.queryByRole("button", { name: "设备桌面 更多操作" })).toBeNull();
    expect(screen.queryByRole("button", { name: "相机 更多操作" })).toBeNull();

    const launcherTile = container.querySelector('[data-app-id="launcher"]')!;
    const cameraTile = container.querySelector('[data-app-id="camera"]')!;
    const monitorTile = container.querySelector('[data-app-id="sys_monitor"]')!;
    expect(launcherTile.getAttribute("title")).toContain("系统预装应用不可卸载");
    expect(cameraTile.getAttribute("title")).toContain("系统预装应用不可卸载");

    // 预装应用右键菜单仅提供启动，不提供卸载
    fireEvent.contextMenu(cameraTile);
    expect(await screen.findByRole("menuitem", { name: "启动应用" })).toBeDefined();
    expect(screen.queryByRole("menuitem", { name: "卸载..." })).toBeNull();
    fireEvent.keyDown(document, { key: "Escape" });

    // 点击应用格启动应用，且无 · 分隔符
    fireEvent.click(cameraTile);
    await waitFor(() => {
      expect(onLaunchApp).toHaveBeenCalledWith("camera");
    });
    expect(cameraTile.textContent).not.toContain("·");

    // 用户应用右键菜单提供「卸载...」，点击唤起居中 ConfirmDialog（默认聚焦取消）
    onLaunchApp.mockClear();
    fireEvent.contextMenu(monitorTile);
    const uninstallMenuItem = await screen.findByRole("menuitem", { name: "卸载..." });
    fireEvent.click(uninstallMenuItem);

    const dialog = await screen.findByRole("alertdialog");
    expect(dialog.textContent).toContain("系统监控");
    const cancelBtn = screen.getByRole("button", { name: "取消" });
    await waitFor(() => {
      expect(document.activeElement).toBe(cancelBtn);
    });
    expect(onUninstallApp).not.toHaveBeenCalled();
    expect(onLaunchApp).not.toHaveBeenCalled();

    // 点取消不卸载
    fireEvent.click(cancelBtn);
    await waitFor(() => {
      expect(screen.queryByRole("alertdialog")).toBeNull();
    });

    // 通过悬停 ⋯ Popover 触发卸载并确认执行
    fireEvent.click(screen.getByRole("button", { name: "系统监控 更多操作" }));
    const popoverUninstall = await screen.findByRole("button", { name: "卸载..." });
    fireEvent.click(popoverUninstall);
    await screen.findByRole("alertdialog");
    fireEvent.click(screen.getByRole("button", { name: "卸载" }));

    await waitFor(() => {
      expect(onUninstallApp).toHaveBeenCalledWith("sys_monitor");
    });
  });

  it("支持在 .app-grid 直接拖拽重排、滑出浮动保存条、还原与保存排序并协调 onReorderModeChange", async () => {
    const onSaveDesktopOrder = vi.fn(async () => {});
    const onReorderModeChange = vi.fn();

    const { container } = render(
      <DeckView
        boardConnected={true}
        apps={SAMPLE_APPS}
        getAppIconUrl={(id) => `/api/board/apps/${id}/icon`}
        onRefreshApps={async () => {}}
        onLaunchApp={async () => {}}
        onUninstallApp={async () => {}}
        onSaveDesktopOrder={onSaveDesktopOrder}
        onReorderModeChange={onReorderModeChange}
      />,
    );

    expect(screen.queryByRole("button", { name: "保存排序" })).toBeNull();
    expect(onReorderModeChange).toHaveBeenLastCalledWith(false);

    const monitorTile = container.querySelector('[data-app-id="sys_monitor"]')!;
    const launcherTile = container.querySelector('[data-app-id="launcher"]')!;

    drag(monitorTile, launcherTile);
    expect(container.querySelector("[data-app-id]")).toBe(monitorTile);

    expect(await screen.findByText("已调整桌面顺序")).toBeDefined();
    expect(onReorderModeChange).toHaveBeenLastCalledWith(true);

    // 点击还原恢复初始顺序并收起浮动条，且任意应用格不残留 scale() 内联变形
    fireEvent.click(screen.getByRole("button", { name: "还原" }));
    await waitFor(() => {
      expect(screen.queryByRole("button", { name: "保存排序" })).toBeNull();
      expect(onReorderModeChange).toHaveBeenLastCalledWith(false);
    });
    for (const cell of container.querySelectorAll<HTMLElement>(".app-tile-cell")) {
      expect(cell.style.transform).not.toContain("scale(");
    }

    // 再次拖拽并保存排序
    const monitorTile2 = container.querySelector('[data-app-id="sys_monitor"]')!;
    const cameraTile2 = container.querySelector('[data-app-id="camera"]')!;
    drag(monitorTile2, cameraTile2);

    const saveBtn = await screen.findByRole("button", { name: "保存排序" });
    fireEvent.click(saveBtn);
    await waitFor(() => {
      expect(onSaveDesktopOrder).toHaveBeenCalledWith(["launcher", "sys_monitor", "camera"]);
    });
  });

  it("拖动时实时挤开卡片，取消或拖回原位不保存、不启动", () => {
    const launch = vi.fn();
    const { container } = render(
      <DeckView boardConnected apps={SAMPLE_APPS} getAppIconUrl={() => ""}
        onRefreshApps={vi.fn()} onLaunchApp={launch} onUninstallApp={vi.fn()}
        onSaveDesktopOrder={vi.fn()} />,
    );
    const first = container.querySelector('[data-app-id="launcher"]')!;
    const last = container.querySelector('[data-app-id="sys_monitor"]')!;
    const ids = () => Array.from(container.querySelectorAll<HTMLElement>("[data-app-id]"), el => el.dataset.appId);
    const initial = ids();
    expect(first.getAttribute("draggable")).toBe("false");
    for (const cancel of ["pointercancel", "lostpointercapture", "blur", "escape", "outside"]) {
      hover(last);
      pointer(first, "pointerdown", 10);
      pointer(window, "pointermove", 12);
      expect(container.querySelector(".is-dragging")).toBeNull();
      pointer(window, "pointermove", 101);
      pointer(window, "pointermove", 102);
      expect(ids()).toEqual(["camera", "sys_monitor", "launcher"]);
      expect(first.classList.contains("is-dragging")).toBe(true);
      expect(container.querySelector(".app-drag-floating .app-tile-name")?.textContent).toBe("设备桌面");
      expect(screen.queryByText("保存排序")).toBeNull();
      pointer(window, "pointermove", 101);
      expect(ids()).toEqual(["camera", "sys_monitor", "launcher"]);
      if (cancel === "escape") fireEvent.keyDown(window, { key: "Escape" });
      else if (cancel === "outside") hover(null);
      else if (cancel === "blur") fireEvent.blur(window);
      else pointer(first.closest(".app-grid")!, cancel, 102);
      pointer(window, "pointerup", 102);
      fireEvent.click(first);
      expect(container.querySelector(".is-dragging")).toBeNull();
      expect(ids()).toEqual(initial);
      expect(screen.queryByText("保存排序")).toBeNull();
    }
    expect(launch).not.toHaveBeenCalled();
    drag(first, last);
    expect(ids()).toEqual(["camera", "sys_monitor", "launcher"]);
    fireEvent.click(first);
    expect(launch).not.toHaveBeenCalled();
    drag(first, container.querySelector('[data-app-id="camera"]')!);
    expect(ids()).toEqual(initial);
    pointer(first, "pointerdown", 10);
    pointer(window, "pointerup", 10);
    fireEvent.click(first);
    expect(launch).toHaveBeenCalledWith("launcher");
  });

  it("筛选排序保留隐藏项的位置，保存期间锁定，失败后重试原草稿", async () => {
    const apps = makeManyApps(26);
    apps[1] = SAMPLE_APPS[1]!;
    let reject!: () => void;
    const save = vi.fn<() => Promise<void>>()
      .mockImplementationOnce(() => new Promise<void>((_, fail) => { reject = () => fail(new Error("离线")); }))
      .mockResolvedValue(undefined);
    const { container } = render(
      <DeckView boardConnected apps={apps} getAppIconUrl={() => ""}
        onRefreshApps={vi.fn()} onLaunchApp={vi.fn()} onUninstallApp={vi.fn()}
        onSaveDesktopOrder={save} />,
    );
    fireEvent.click(screen.getByRole("radio", { name: "用户应用" }));
    const first = container.querySelector('[data-app-id="app_1"]')!;
    const next = container.querySelector('[data-app-id="app_3"]')!;
    drag(first, next);
    fireEvent.click(screen.getByText("保存排序"));
    expect(screen.getByText("保存中...")).toBeDefined();
    drag(first, next);
    await act(async () => reject());
    fireEvent.click(screen.getByText("保存排序"));
    const expected = ["app_3", "camera", "app_1", ...apps.slice(3).map(app => app.id)];
    await waitFor(() => expect(save).toHaveBeenCalledTimes(2));
    expect(save).toHaveBeenNthCalledWith(1, expected);
    expect(save).toHaveBeenNthCalledWith(2, expected);
  });

  it("默认可见上限为 24 项，超 24 项才展示「显示更多」且搜索展示全部匹配项", () => {
    const manyApps = makeManyApps(27);
    const { container } = render(
      <DeckView
        boardConnected={true}
        apps={manyApps}
        getAppIconUrl={(id) => `/api/board/apps/${id}/icon`}
        onRefreshApps={async () => {}}
        onLaunchApp={async () => {}}
        onUninstallApp={async () => {}}
        onSaveDesktopOrder={async () => {}}
      />,
    );

    expect(container.querySelectorAll("[data-app-id]").length).toBe(24);
    fireEvent.click(screen.getByRole("button", { name: "显示更多" }));
    expect(container.querySelectorAll("[data-app-id]").length).toBe(27);
    expect(screen.queryByRole("button", { name: "显示更多" })).toBeNull();
  });

  it("未连接态隐藏空工具栏并居中渲染 HardwareOnboarding，提交密码后立即清空输入", async () => {
    const onQuickConnect = vi.fn(async () => {});
    const onOpenSettings = vi.fn();

    render(
      <DeckView
        boardConnected={false}
        defaultHostHint="10.79.64.1"
        apps={[]}
        getAppIconUrl={(id) => `/api/board/apps/${id}/icon`}
        onQuickConnect={onQuickConnect}
        onOpenSettings={onOpenSettings}
        onRefreshApps={async () => {}}
        onLaunchApp={async () => {}}
        onUninstallApp={async () => {}}
        onSaveDesktopOrder={async () => {}}
      />,
    );

    // 隐藏空工具栏
    expect(screen.queryByLabelText("筛选设备应用")).toBeNull();
    expect(screen.queryByRole("button", { name: "刷新应用" })).toBeNull();

    // 渲染 HardwareOnboarding 并执行密码连接
    expect(screen.getByText("连接松果 CAM")).toBeDefined();
    const pwdInput = screen.getByLabelText("设备密码") as HTMLInputElement;
    fireEvent.change(pwdInput, { target: { value: "sipeed" } });
    fireEvent.click(screen.getByRole("button", { name: "连接设备" }));

    expect(pwdInput.value).toBe("");
    await waitFor(() => {
      expect(onQuickConnect).toHaveBeenCalledWith("sipeed");
    });

    fireEvent.click(screen.getByRole("button", { name: "连接设置" }));
    expect(onOpenSettings).toHaveBeenCalledTimes(1);
  });

  it("无图标与 Lottie JSON 图标静默回退占位，有效栅格图标正常渲染", () => {
    const appsWithLottie: BoardAppInfo[] = [
      ...SAMPLE_APPS,
      {
        id: "app_store",
        name: "应用商店",
        version: "1.0.0",
        author: "Sipeed",
        description: "",
        icon_path: "/maixapp/apps/app_store/icon.json",
        icon_hash: "abc",
        running: false,
        protected: true,
        order_index: 3,
      },
      {
        id: "photo_viewer",
        name: "相册",
        version: "1.0.0",
        author: "Sipeed",
        description: "",
        icon_path: "/maixapp/apps/photo_viewer/icon.png",
        icon_hash: "def",
        running: false,
        protected: true,
        order_index: 4,
      },
    ];

    const { container } = render(
      <DeckView
        boardConnected={true}
        apps={appsWithLottie}
        getAppIconUrl={(id) => `/api/board/apps/${id}/icon`}
        onRefreshApps={async () => {}}
        onLaunchApp={async () => {}}
        onUninstallApp={async () => {}}
        onSaveDesktopOrder={async () => {}}
      />,
    );

    expect(container.querySelector('[data-app-id="launcher"] img')).toBeNull();
    expect(container.querySelector('[data-app-id="app_store"] img')).toBeNull();
    expect(
      container.querySelector('[data-app-id="photo_viewer"] img')?.getAttribute("src"),
    ).toBe("/api/board/apps/photo_viewer/icon");
  });

  it("DeviceCompanionPane 待机画布直接展示开启投屏，推流单行 4 控件含蓄力物理键、Radix 画质浮层与画布右键菜单", async () => {
    const onSendTouch = vi.fn(async (_event: MirrorTouchEvent) => {});
    const onSendKey = vi.fn(async (_event: MirrorKeyEvent) => {});
    const onStartMirror = vi.fn(async () => {});
    const onStopMirror = vi.fn(async () => {});

    const baseProps = {
      open: true,
      isDrawer: false,
      boardConnected: true,
      boardHost: "10.79.64.1",
      boardEndpointKind: "usb" as const,
      mirrorStreamUrl: "/api/board/mirror/stream",
      promotePrimaryCta: true,
      onClose: () => {},
      onQuickConnect: async () => {},
      onOpenSettings: () => {},
      onReturnDesktop: async () => {},
      onStartMirror,
      onStopMirror,
      onUpdateMirrorOptions: async () => {},
      onSendTouch,
      onSendKey,
    };

    // 1. 待机画布移除 15 字解释文案，直接提供开启投屏按钮
    const { container, rerender } = render(
      <DeviceCompanionPane {...baseProps} mirrorStatus={IDLE_MIRROR} />,
    );
    expect(container.textContent).not.toContain("开启投屏以查看并操控松果 CAM 画面");
    fireEvent.click(screen.getByRole("button", { name: "开启投屏" }));
    expect(onStartMirror).toHaveBeenCalledWith({ fps: 10, quality: 75 });

    // 2. 推流态：单行 4 控件 + 画质 Popover（内嵌 SegmentedControl）
    rerender(
      <DeviceCompanionPane
        {...baseProps}
        mirrorStatus={{ ...IDLE_MIRROR, state: "streaming", fps: 10, target_fps: 10, quality: 75 }}
      />,
    );

    const subtitle = container.querySelector(".companion-subtitle");
    expect(subtitle?.textContent).toBe("10.79.64.1");
    expect(subtitle?.classList.contains("mono")).toBe(true);

    const toolbar = screen.getByRole("toolbar", { name: "设备操控" });
    expect(toolbar.querySelectorAll("button").length).toBe(4);

    // 打开画质 Popover，确认对齐硬件上限（<=15fps, <=85%）
    fireEvent.click(screen.getByRole("button", { name: "画质" }));
    expect(await screen.findByRole("radio", { name: "15fps" })).toBeDefined();
    expect(screen.getByRole("radio", { name: "85%" })).toBeDefined();
    expect(screen.queryByRole("radio", { name: "20fps" })).toBeNull();
    expect(screen.queryByRole("radio", { name: "90%" })).toBeNull();
    fireEvent.keyDown(document, { key: "Escape" });

    // 物理键 HoldActionButton 轻点触发短按、蓄力触发长按
    vi.useFakeTimers();
    const holdBtn = screen.getByRole("button", { name: /物理键/ });
    fireEvent.pointerDown(holdBtn, { button: 0, pointerId: 1, pointerType: "mouse" });
    act(() => {
      vi.advanceTimersByTime(100);
    });
    fireEvent.pointerUp(holdBtn, { button: 0, pointerId: 1, pointerType: "mouse" });
    expect(onSendKey).toHaveBeenLastCalledWith({ key: "func", action: "short_press" });

    fireEvent.pointerDown(holdBtn, { button: 0, pointerId: 2, pointerType: "mouse" });
    act(() => {
      vi.advanceTimersByTime(1000);
    });
    expect(onSendKey).toHaveBeenLastCalledWith({
      key: "func",
      action: "long_press",
      hold_ms: 2100,
    });
    vi.useRealTimers();

    // 投屏画布触控 down/up 与 pointerCancel 补发 up，且右键菜单不误发触控
    const viewport = container.querySelector(".mirror-viewport") as HTMLDivElement;
    vi.spyOn(viewport, "getBoundingClientRect").mockReturnValue({
      left: 0,
      top: 0,
      width: 640,
      height: 480,
      right: 640,
      bottom: 480,
      x: 0,
      y: 0,
      toJSON: () => ({}),
    });

    const dispatchPointer = (type: string, clientX: number, clientY: number, button = 0) => {
      fireEvent(
        viewport,
        new MouseEvent(type, { bubbles: true, cancelable: true, clientX, clientY, button }),
      );
    };

    dispatchPointer("pointerdown", 320, 240, 2); // 右键不发触控
    expect(onSendTouch).not.toHaveBeenCalled();

    dispatchPointer("pointerdown", 320, 240);
    dispatchPointer("pointerup", 320, 240);
    dispatchPointer("pointerdown", 100, 120);
    dispatchPointer("pointercancel", 100, 120);

    expect(onSendTouch.mock.calls.map((c) => c[0])).toEqual([
      { action: "down", x: 320, y: 240 },
      { action: "up", x: 320, y: 240 },
      { action: "down", x: 100, y: 120 },
      { action: "up", x: 100, y: 120 },
    ]);

    // 右击投屏画布展开 ContextMenu
    fireEvent.contextMenu(viewport);
    expect(await screen.findByRole("menuitem", { name: "返回设备桌面" })).toBeDefined();
    expect(screen.getByRole("menuitem", { name: "物理键短按" })).toBeDefined();
    expect(screen.getByRole("menuitem", { name: "物理键长按" })).toBeDefined();
    expect(screen.getByRole("menuitem", { name: "暂停画面" })).toBeDefined();
    expect(screen.getByRole("menuitem", { name: "截屏并复制画面" })).toBeDefined();
    const stopMenuItem = screen.getByRole("menuitem", { name: "停止投屏" });
    fireEvent.click(stopMenuItem);
    expect(onStopMirror).toHaveBeenCalledTimes(1);
  });

  it("DeviceCompanionPane 未连接态提交密码后立即清空输入框", () => {
    const received: string[] = [];
    render(
      <DeviceCompanionPane
        open={true}
        isDrawer={false}
        boardConnected={false}
        boardError="尚未输入设备密码"
        mirrorStatus={IDLE_MIRROR}
        mirrorStreamUrl="/api/board/mirror/stream"
        promotePrimaryCta={true}
        onClose={() => {}}
        onQuickConnect={async (pwd) => {
          received.push(pwd);
        }}
        onOpenSettings={() => {}}
        onReturnDesktop={async () => {}}
        onStartMirror={async () => {}}
        onStopMirror={async () => {}}
        onUpdateMirrorOptions={async () => {}}
        onSendTouch={async () => {}}
        onSendKey={async () => {}}
      />,
    );

    const pwdInput = screen.getByLabelText("设备密码") as HTMLInputElement;
    fireEvent.change(pwdInput, { target: { value: "sipeed" } });
    fireEvent.click(screen.getByRole("button", { name: "连接设备" }));
    expect(received).toEqual(["sipeed"]);
    expect(pwdInput.value).toBe("");
  });

  it("DeviceCompanionPane 优先经 WebSocket 二进制帧直绘 canvas 并自动请求关键帧，无 WS 时回退无 crossOrigin 的 MJPEG img", async () => {
    const sentMessages: string[] = [];
    const sockets: Array<{
      url: string;
      readyState: number;
      binaryType: string;
      listeners: Record<string, Array<(ev: unknown) => void>>;
      send: (data: string) => void;
      close: () => void;
      emit: (type: string, ev: unknown) => void;
    }> = [];

    class FakeWebSocket {
      static readonly CONNECTING = 0;
      static readonly OPEN = 1;
      static readonly CLOSING = 2;
      static readonly CLOSED = 3;
      readyState = FakeWebSocket.CONNECTING;
      binaryType = "blob";
      listeners: Record<string, Array<(ev: unknown) => void>> = {};
      url: string;
      constructor(url: string) {
        this.url = url;
        sockets.push(this);
      }
      addEventListener(type: string, fn: (ev: unknown) => void) {
        (this.listeners[type] ??= []).push(fn);
      }
      send(data: string) {
        sentMessages.push(data);
      }
      close() {
        this.readyState = FakeWebSocket.CLOSED;
      }
      emit(type: string, ev: unknown) {
        for (const fn of this.listeners[type] ?? []) {
          fn(ev);
        }
      }
    }

    const drawImage = vi.fn();
    const bitmapClose = vi.fn();
    const origWebSocket = globalThis.WebSocket;
    const origCreateImageBitmap = globalThis.createImageBitmap;
    const origGetContext = HTMLCanvasElement.prototype.getContext;

    globalThis.WebSocket = FakeWebSocket as unknown as typeof WebSocket;
    globalThis.createImageBitmap = vi.fn(async () => ({
      width: 640,
      height: 480,
      close: bitmapClose,
    })) as unknown as typeof createImageBitmap;
    HTMLCanvasElement.prototype.getContext = vi.fn(() => ({
      drawImage,
    })) as unknown as typeof HTMLCanvasElement.prototype.getContext;

    try {
      const { container } = render(
        <DeviceCompanionPane
          open={true}
          isDrawer={false}
          boardConnected={true}
          mirrorStatus={{ ...IDLE_MIRROR, state: "streaming", host: "10.79.64.1" }}
          mirrorStreamUrl="http://127.0.0.1:8895/api/board/mirror/stream?v=1"
          mirrorWsUrl="ws://127.0.0.1:8895/api/board/mirror/ws"
          promotePrimaryCta={false}
          onClose={() => {}}
          onQuickConnect={async () => {}}
          onOpenSettings={() => {}}
          onReturnDesktop={async () => {}}
          onStartMirror={async () => {}}
          onStopMirror={async () => {}}
          onUpdateMirrorOptions={async () => {}}
          onSendTouch={async () => {}}
          onSendKey={async () => {}}
        />,
      );

      expect(sockets.length).toBe(1);
      expect(sockets[0]!.url).toBe("ws://127.0.0.1:8895/api/board/mirror/ws");
      expect(sockets[0]!.binaryType).toBe("blob");

      // 连接打开立即请求关键帧
      sockets[0]!.readyState = FakeWebSocket.OPEN;
      sockets[0]!.emit("open", {});
      expect(sentMessages).toEqual([JSON.stringify({ type: "keyframe" })]);

      // 推送两帧二进制 JPEG，验证直绘到 <canvas> 并释放 ImageBitmap
      sockets[0]!.emit("message", { data: new Blob(["frame1"], { type: "image/jpeg" }) });
      sockets[0]!.emit("message", { data: new Blob(["frame2"], { type: "image/jpeg" }) });

      await vi.waitFor(() => {
        expect(drawImage).toHaveBeenCalled();
        expect(bitmapClose).toHaveBeenCalled();
      });

      const canvas = container.querySelector("canvas.mirror-stream-canvas");
      expect(canvas).not.toBeNull();
      expect(canvas?.classList.contains("is-hidden")).toBe(false);
      expect(container.querySelector("img.mirror-stream-img")).toBeNull();

      // 无可用 WS 端点时平滑回退到不带 crossOrigin 的 MJPEG <img>
      cleanup();
      const fallback = render(
        <DeviceCompanionPane
          open={true}
          isDrawer={false}
          boardConnected={true}
          mirrorStatus={{ ...IDLE_MIRROR, state: "streaming", host: "10.79.64.1" }}
          mirrorStreamUrl="/api/board/mirror/stream?v=2"
          promotePrimaryCta={false}
          onClose={() => {}}
          onQuickConnect={async () => {}}
          onOpenSettings={() => {}}
          onReturnDesktop={async () => {}}
          onStartMirror={async () => {}}
          onStopMirror={async () => {}}
          onUpdateMirrorOptions={async () => {}}
          onSendTouch={async () => {}}
          onSendKey={async () => {}}
        />,
      );

      const fallbackImg = fallback.container.querySelector("img.mirror-stream-img");
      expect(fallbackImg).not.toBeNull();
      expect(fallbackImg?.getAttribute("crossorigin")).toBeNull();
    } finally {
      globalThis.WebSocket = origWebSocket;
      globalThis.createImageBitmap = origCreateImageBitmap;
      HTMLCanvasElement.prototype.getContext = origGetContext;
    }
  });

  it("splitCommandLine 支持引号包裹含空格的跨平台启动路径与参数", () => {
    expect(
      splitCommandLine('"C:\\Program Files\\Python\\python.exe" "my server.py" --port 9100'),
    ).toEqual(["C:\\Program Files\\Python\\python.exe", "my server.py", "--port", "9100"]);
    expect(splitCommandLine("'/Users/a b/run.sh' --flag='hello world'")).toEqual([
      "/Users/a b/run.sh",
      "--flag=hello world",
    ]);
  });
});
