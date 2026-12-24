import {
  definePineaPlugin,
  PluginRpcClient,
  type PluginRuntimeInfo,
  type PluginUiContext,
} from "@pinea-deck/plugin-sdk";
import { describe, expect, it, vi } from "vitest";

import {
  PluginUiRegistry,
  PluginUrlSecurityError,
  validateExternalWebUrl,
  validatePluginBundleUrl,
} from "../src/plugins/registry";

function makeContext(pluginId: string): PluginUiContext {
  return {
    pluginId,
    theme: "dark",
    rpc: new PluginRpcClient({
      pluginId,
      baseUrl: "http://127.0.0.1:8895",
      fetchImpl: async () => new Response(JSON.stringify({ ok: true }), { status: 200 }),
    }),
    subscribeEvents: () => () => {},
    getSettings: async <T = Record<string, unknown>>() => ({}) as T,
    saveSettings: async () => {},
    notify: () => {},
  };
}

function makePluginInfo(
  id: string,
  overrides: Partial<PluginRuntimeInfo> = {},
): PluginRuntimeInfo {
  return {
    id,
    name: id,
    version: "0.2.0",
    source: "builtin",
    enabled: true,
    lifecycle_state: "running",
    health: "healthy",
    board_installed: true,
    ui_bundle_url: `http://127.0.0.1:8895/api/plugins/${id}/ui/index.js`,
    external_web_url: null,
    last_error: null,
    ...overrides,
  };
}

describe("PluginUiRegistry 安全校验、动态加载、热重载与错误隔离", () => {
  it("validatePluginBundleUrl 仅允许同源相对路径与本机回环地址", () => {
    expect(
      validatePluginBundleUrl("/api/plugins/sys_monitor/ui/index.js", "http://127.0.0.1:8895"),
    ).toBe("/api/plugins/sys_monitor/ui/index.js");
    expect(
      validatePluginBundleUrl("http://127.0.0.1:8895/api/plugins/sys_monitor/ui/index.js"),
    ).toBe("http://127.0.0.1:8895/api/plugins/sys_monitor/ui/index.js");
    expect(validatePluginBundleUrl("http://localhost:8895/ui.js")).toBe(
      "http://localhost:8895/ui.js",
    );

    for (const bad of [
      "",
      "javascript:alert(1)",
      "data:text/javascript,export default {}",
      "https://evil.example/plugin.js",
      "//evil.example/plugin.js",
      "/\\evil.example/plugin.js",
      "http://user:pass@127.0.0.1:8895/plugin.js",
    ]) {
      expect(() => validatePluginBundleUrl(bad, "http://127.0.0.1:8895")).toThrow(
        PluginUrlSecurityError,
      );
    }
  });

  it("validateExternalWebUrl 仅允许回环地址嵌入外部面板", () => {
    expect(validateExternalWebUrl("http://127.0.0.1:9100/dashboard")).toBe(
      "http://127.0.0.1:9100/dashboard",
    );
    expect(validateExternalWebUrl("http://localhost:3000/")).toBe("http://localhost:3000/");

    for (const bad of [
      "https://example.com/",
      "http://192.168.1.20:8080/",
      "javascript:alert(1)",
      "file:///etc/passwd",
      "http://admin:secret@127.0.0.1:9000/",
    ]) {
      expect(() => validateExternalWebUrl(bad)).toThrow(PluginUrlSecurityError);
    }
  });

  it("动态加载多个插件并严格隔离单个插件加载/初始化异常", async () => {
    const setupCleanup = vi.fn();
    const loadedUrls: string[] = [];

    const registry = new PluginUiRegistry({
      createContext: makeContext,
      moduleLoader: async (url) => {
        loadedUrls.push(url);
        if (url.includes("broken_plugin")) {
          throw new Error("模拟模块语法损坏");
        }
        if (url.includes("named_plugin")) {
          return {
            plugin: definePineaPlugin({
              id: "named_plugin",
              name: "具名导出插件",
              pages: [{ id: "home", title: "扩展页", order: 20, mount: () => {} }],
            }),
          };
        }
        if (url.includes("legacy_register")) {
          return {
            register: () => ({
              id: "legacy_register",
              pages: [{ id: "old", title: "旧入口", mount: () => {} }],
            }),
          };
        }
        const mod = definePineaPlugin({
          id: "sys_monitor",
          name: "系统监控副屏",
          version: "0.2.0",
          pages: [{ id: "monitor", title: "系统监控", order: 10, mount: () => {} }],
          setup: () => setupCleanup,
        });
        return { default: mod };
      },
    });

    const snap = await registry.syncPlugins([
      makePluginInfo("sys_monitor"),
      makePluginInfo("broken_plugin"),
      makePluginInfo("named_plugin"),
      makePluginInfo("legacy_register"),
      makePluginInfo("unsafe_remote", {
        ui_bundle_url: "https://cdn.evil.example/payload.js",
        external_web_url: "https://evil.example/panel",
      }),
      makePluginInfo("local_panel", {
        ui_bundle_url: null,
        external_web_url: "http://127.0.0.1:9100/",
      }),
    ]);

    // 健康插件全部正常注册，且按 order 排序
    expect(snap.loadedIds).toEqual(["sys_monitor", "named_plugin"]);
    expect(snap.pages.map((p) => p.key)).toEqual(["sys_monitor:monitor", "named_plugin:home"]);
    expect(snap.externalPanels).toEqual([
      { pluginId: "local_panel", pluginName: "local_panel", url: "http://127.0.0.1:9100/" },
    ]);

    // 异常、遗留格式与不安全插件被隔离记录错误，未影响宿主，且报错为平实中文
    expect(snap.errors.broken_plugin).toContain("模拟模块语法损坏");
    expect(snap.errors.legacy_register).toContain("加载插件界面失败");
    expect(snap.errors.legacy_register).not.toContain("PineaPluginModule");
    expect(snap.errors.legacy_register).not.toContain("register(ctx)");
    expect(snap.errors.unsafe_remote).toContain("非本机回环");
    expect(loadedUrls.some((u) => u.includes("cdn.evil.example"))).toBe(false);

    // 热重载递增 ?v= token 并调用旧 setup cleanup
    const reloaded = await registry.reloadPlugin(makePluginInfo("sys_monitor"));
    expect(setupCleanup).toHaveBeenCalledTimes(1);
    expect(reloaded.pages.find((p) => p.key === "sys_monitor:monitor")?.reloadToken).toBe(2);
    expect(loadedUrls.filter((u) => u.includes("sys_monitor"))).toEqual([
      "http://127.0.0.1:8895/api/plugins/sys_monitor/ui/index.js?v=1",
      "http://127.0.0.1:8895/api/plugins/sys_monitor/ui/index.js?v=2",
    ]);

    registry.disposeAll();
    expect(setupCleanup).toHaveBeenCalledTimes(2);
  });

  it("指定基础地址下自动将相对插件 UI 入口解析为回环绝对地址", async () => {
    const loadedUrls: string[] = [];
    const registry = new PluginUiRegistry({
      createContext: makeContext,
      currentOrigin: "http://127.0.0.1:18895",
      resolveBaseUrl: () => "http://127.0.0.1:18895",
      moduleLoader: async (url) => {
        loadedUrls.push(url);
        return {
          default: definePineaPlugin({
            id: "sys_monitor",
            name: "系统监控副屏",
            version: "0.2.0",
            pages: [{ id: "monitor", title: "系统监控", order: 10, mount: () => {} }],
          }),
        };
      },
    });

    const snap = await registry.syncPlugins([
      makePluginInfo("sys_monitor", {
        ui_bundle_url: "/api/plugins/sys_monitor/ui/dist/index.js?v=1",
      }),
    ]);

    expect(snap.loadedIds).toEqual(["sys_monitor"]);
    expect(loadedUrls).toEqual([
      "http://127.0.0.1:18895/api/plugins/sys_monitor/ui/dist/index.js?v=1",
    ]);
    registry.disposeAll();
  });

  it("守护进程回环端口变化后，相同相对 ui_bundle_url 也会重新按新地址加载", async () => {
    let baseUrl = "http://127.0.0.1:8895";
    const loadedUrls: string[] = [];
    const registry = new PluginUiRegistry({
      createContext: makeContext,
      currentOrigin: "http://127.0.0.1:18895",
      resolveBaseUrl: () => baseUrl,
      moduleLoader: async (url) => {
        loadedUrls.push(url);
        return {
          default: definePineaPlugin({
            id: "sys_monitor",
            name: "系统监控副屏",
            version: "0.2.0",
            pages: [{ id: "monitor", title: "系统监控", order: 10, mount: () => {} }],
          }),
        };
      },
    });

    const info = makePluginInfo("sys_monitor", {
      ui_bundle_url: "/api/plugins/sys_monitor/ui/index.js",
    });
    await registry.syncPlugins([info]);
    baseUrl = "http://127.0.0.1:18897";
    await registry.syncPlugins([info]);

    expect(loadedUrls).toEqual([
      "http://127.0.0.1:8895/api/plugins/sys_monitor/ui/index.js?v=1",
      "http://127.0.0.1:18897/api/plugins/sys_monitor/ui/index.js?v=2",
    ]);
    registry.disposeAll();
  });
});

it("移除插件后迟到的加载和 setup 不会重新注册，并释放已创建资源", async () => {
  for (const delaySetup of [false, true]) {
    let resume!: () => void;
    const gate = new Promise<void>((resolve) => { resume = resolve; });
    const cleanup = vi.fn();
    const setup = vi.fn(async () => { await gate; return cleanup; });
    const registry = new PluginUiRegistry({
      createContext: makeContext,
      moduleLoader: async () => {
        if (!delaySetup) await gate;
        return { default: { id: "slow", name: "Slow", setup, pages: [] } };
      },
    });
    const loading = registry.syncPlugins([makePluginInfo("slow"), makePluginInfo("later")]);
    await Promise.resolve();
    await registry.syncPlugins([]);
    resume();
    await loading;
    expect(registry.getSnapshot().loadedIds).toEqual([]);
    expect(setup).toHaveBeenCalledTimes(delaySetup ? 1 : 0);
    expect(cleanup).toHaveBeenCalledTimes(delaySetup ? 1 : 0);
  }
});

it("其他插件加载阻塞时立即卸载已移除或被禁用的插件和面板", async () => {
  let resume!: () => void;
  const gate = new Promise<void>((resolve) => { resume = resolve; });
  const cleanup = vi.fn();
  const registry = new PluginUiRegistry({
    createContext: makeContext,
    moduleLoader: async (url) => {
      if (url.includes("/slow/")) await gate;
      return { default: { id: "demo", setup: () => cleanup, pages: [] } };
    },
  });
  const panel = { external_web_url: "http://127.0.0.1:9100/" };
  await registry.syncPlugins([makePluginInfo("removed", panel), makePluginInfo("disabled", panel)]);
  const changed = vi.fn();
  registry.subscribe(changed);
  const pending = registry.syncPlugins([
    makePluginInfo("slow"),
    makePluginInfo("disabled", { ...panel, enabled: false }),
  ]);
  expect(cleanup).toHaveBeenCalledTimes(2);
  expect(changed).toHaveBeenCalledWith(expect.objectContaining({ loadedIds: [], externalPanels: [] }));
  resume();
  await pending;
  registry.disposeAll();
});
