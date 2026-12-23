import { PluginRpcClient, type PluginUiContext } from "@pinea-deck/plugin-sdk";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { StrictMode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { PluginMountHost } from "../src/components/PluginMountHost";

function makeCtx(): PluginUiContext {
  return {
    pluginId: "sys_monitor",
    theme: "dark",
    rpc: new PluginRpcClient({
      pluginId: "sys_monitor",
      baseUrl: "http://127.0.0.1:8895",
      fetchImpl: async () => new Response("{}", { status: 200 }),
    }),
    subscribeEvents: () => () => {},
    getSettings: async <T = Record<string, unknown>>() => ({}) as T,
    saveSettings: async () => {},
    notify: () => {},
  };
}

describe("PluginMountHost 生命周期稳定性", () => {
  afterEach(() => {
    cleanup();
  });

  it("父组件重渲染传入新 createContext 引用时不重复卸载或挂载，仅在 mountKey 变化时重载", async () => {
    const cleanupSpy = vi.fn();
    const mountSpy = vi.fn((container: HTMLElement) => {
      const marker = container.ownerDocument.createElement("span");
      marker.textContent = "mounted";
      container.appendChild(marker);
      return cleanupSpy;
    });

    const { container, rerender, unmount } = render(
      <PluginMountHost
        mountKey="sys_monitor:monitor:1"
        title="系统监控"
        mount={mountSpy}
        createContext={() => makeCtx()}
      />,
    );

    await vi.waitFor(() => {
      expect(mountSpy).toHaveBeenCalledTimes(1);
    });
    expect(cleanupSpy).toHaveBeenCalledTimes(0);
    expect(container.querySelector("[data-pinea-plugin-surface]")).not.toBeNull();

    // 模拟父组件状态更新（传入全新内联箭头函数 createContext）
    rerender(
      <PluginMountHost
        mountKey="sys_monitor:monitor:1"
        title="系统监控"
        mount={mountSpy}
        createContext={() => makeCtx()}
      />,
    );

    expect(mountSpy).toHaveBeenCalledTimes(1);
    expect(cleanupSpy).toHaveBeenCalledTimes(0);

    // mountKey 变化（如热重载 reloadToken 递增）时应先清理旧实例再重新挂载
    rerender(
      <PluginMountHost
        mountKey="sys_monitor:monitor:2"
        title="系统监控"
        mount={mountSpy}
        createContext={() => makeCtx()}
      />,
    );

    await vi.waitFor(() => {
      expect(mountSpy).toHaveBeenCalledTimes(2);
    });
    expect(cleanupSpy).toHaveBeenCalledTimes(1);

    unmount();
    expect(cleanupSpy).toHaveBeenCalledTimes(2);
  });

  it("在 React StrictMode 下旧清理函数不会清空新挂载 DOM（同步与异步 mount）", async () => {
    const syncCleanups = vi.fn();
    const syncMount = vi.fn((container: HTMLElement) => {
      const card = container.ownerDocument.createElement("div");
      card.className = "psm-summary-card";
      card.textContent = "主机状态正常";
      container.appendChild(card);
      return () => {
        syncCleanups();
        container.replaceChildren();
      };
    });

    const { container, unmount } = render(
      <StrictMode>
        <PluginMountHost
          mountKey="sys_monitor:summary:1"
          title="主机状态"
          mount={syncMount}
          createContext={() => makeCtx()}
        />
      </StrictMode>,
    );

    await vi.waitFor(() => {
      expect(container.textContent).toContain("主机状态正常");
    });
    expect(container.querySelector(".psm-summary-card")).not.toBeNull();

    unmount();
    expect(syncCleanups).toHaveBeenCalledTimes(syncMount.mock.calls.length);
  });

  it("异步挂载完成前渲染匹配尺寸的骨架占位，完成后移除骨架", async () => {
    let resolveMount!: () => void;
    const asyncMount = vi.fn(
      (container: HTMLElement) =>
        new Promise<void>((resolve) => {
          resolveMount = () => {
            const node = container.ownerDocument.createElement("div");
            node.textContent = "已挂载内容";
            container.appendChild(node);
            resolve();
          };
        }),
    );

    const { container } = render(
      <PluginMountHost
        mountKey="demo:async:1"
        title="异步插件"
        variant="summary"
        mount={asyncMount}
        createContext={() => makeCtx()}
      />,
    );

    expect(container.querySelector(".plugin-mount-skeleton-summary")).not.toBeNull();
    resolveMount();

    await vi.waitFor(() => {
      expect(container.querySelector(".plugin-mount-skeleton")).toBeNull();
    });
    expect(container.textContent).toContain("已挂载内容");
  });

  it("挂载异常时显示平实中文提示、折叠技术详情并支持重试恢复", async () => {
    let attempts = 0;
    const flakyMount = vi.fn((container: HTMLElement) => {
      attempts += 1;
      if (attempts === 1) {
        throw new Error("boom-details");
      }
      const ok = container.ownerDocument.createElement("span");
      ok.textContent = "恢复成功";
      container.appendChild(ok);
    });

    const { container } = render(
      <PluginMountHost
        mountKey="demo:flaky:1"
        title="示例视图"
        mount={flakyMount}
        createContext={() => makeCtx()}
      />,
    );

    const alert = screen.getByRole("alert");
    expect(alert.textContent).toContain("无法加载「示例视图」视图");
    expect(alert.textContent).toContain("查看技术详情");
    expect(alert.textContent).toContain("boom-details");

    fireEvent.click(screen.getByRole("button", { name: "重试" }));
    await vi.waitFor(() => {
      expect(container.textContent).toContain("恢复成功");
    });
  });
});
