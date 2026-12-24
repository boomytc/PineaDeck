import { PluginRpcError } from "@pinea-deck/plugin-sdk";
import { afterEach, describe, expect, it, vi } from "vitest";

import { PineaClient, resolveDaemonBaseUrl } from "../src/api/client";

describe("PineaClient 双传输层（HTTP 回环与 Tauri invoke）", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("浏览器回环开发端口默认走同源空串代理，避免跨端口 Origin 触发 403", () => {
    vi.stubGlobal("window", {
      location: { protocol: "http:", hostname: "127.0.0.1", port: "1420" },
    });
    expect(resolveDaemonBaseUrl()).toBe("");
    expect(resolveDaemonBaseUrl(1420)).toBe("");
    expect(resolveDaemonBaseUrl(8895)).toBe("http://127.0.0.1:8895");

    const client = new PineaClient();
    expect(client.baseUrl).toBe("");
  });

  it("Tauri Vite 开发窗口在回退端口下仍使用同源代理", async () => {
    vi.stubGlobal("window", { location: { origin: "http://127.0.0.1:1420" } });
    const client = new PineaClient({ invokeImpl: async <T,>() => "http://127.0.0.1:18895" as T });
    expect(await client.syncDaemonBaseUrl()).toBe("");
    expect(client.getMirrorStreamUrl(1)).toBe("/api/board/mirror/stream?v=1");
  });

  it("HTTP 模式向回环地址发送规范请求且 savePluginSettings 直接发送设置 JSON", async () => {
    const calls: Array<{ url: string; method: string; body?: string }> = [];
    const fetchMock: typeof fetch = async (input, init) => {
      calls.push({
        url: typeof input === "string" ? input : input.toString(),
        method: init?.method ?? "GET",
        body: typeof init?.body === "string" ? init.body : undefined,
      });
      return new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    };

    const client = new PineaClient({
      baseUrl: "http://127.0.0.1:8895",
      fetchImpl: fetchMock,
    });

    expect(client.transport).toBe("http");
    await client.savePluginSettings("sys_monitor", { interval_s: 2.0 });
    await client.uninstallBoardApp("custom_app");

    expect(calls[0]).toEqual({
      url: "http://127.0.0.1:8895/api/plugins/sys_monitor/settings",
      method: "POST",
      body: JSON.stringify({ interval_s: 2.0 }),
    });
    expect(calls[1]).toEqual({
      url: "http://127.0.0.1:8895/api/board/apps/custom_app",
      method: "DELETE",
      body: undefined,
    });
  });

  it("Tauri 模式自动切换为 invoke 命令并传递完整参数", async () => {
    const invokeSpy = vi.fn(
      async (command: string, args?: Record<string, unknown>) => ({ command, args }),
    );

    const client = new PineaClient({
      invokeImpl: async <T,>(command: string, args?: Record<string, unknown>) =>
        (await invokeSpy(command, args)) as T,
    });

    expect(client.transport).toBe("tauri");
    await client.savePluginSettings("sys_monitor", { interval_s: 1.5 });
    await client.uninstallBoardApp("custom_app");

    expect(invokeSpy).toHaveBeenNthCalledWith(1, "plugin_save_settings", {
      plugin_id: "sys_monitor",
      settings: { interval_s: 1.5 },
    });
    expect(invokeSpy).toHaveBeenNthCalledWith(2, "board_uninstall_app", {
      app_id: "custom_app",
    });
  });

  it("Tauri 模式通过 get_daemon_base_url 同步真实回环端口用于投屏流、图标与插件 RPC", async () => {
    const client = new PineaClient({
      invokeImpl: async <T,>(command: string) => {
        if (command === "get_daemon_base_url") {
          return "http://127.0.0.1:18895" as T;
        }
        return undefined as T;
      },
    });

    const synced = await client.syncDaemonBaseUrl();
    expect(synced).toBe("http://127.0.0.1:18895");
    expect(client.baseUrl).toBe("http://127.0.0.1:18895");
    expect(client.getMirrorStreamUrl(3)).toBe(
      "http://127.0.0.1:18895/api/board/mirror/stream?v=3",
    );
    expect(client.getMirrorWsUrl()).toBe(
      "ws://127.0.0.1:18895/api/board/mirror/ws",
    );
    expect(client.getBoardAppIconUrl("sys_monitor", "abc")).toBe(
      "http://127.0.0.1:18895/api/board/apps/sys_monitor/icon?h=abc",
    );
  });

  it("getDiagnostics 在 HTTP 与 Tauri 模式下分别对齐 /api/diagnostics 与 get_diagnostics", async () => {
    const sample = {
      generated_at_ms: 1700000000000,
      daemon: null,
      paths: null,
      plugins: [],
      recent_logs: [],
    };
    const fetchSpy = vi.fn<typeof fetch>(async () => {
      return new Response(JSON.stringify(sample), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    });
    const httpClient = new PineaClient({
      baseUrl: "http://127.0.0.1:8895",
      fetchImpl: fetchSpy,
    });
    const httpDiag = await httpClient.getDiagnostics();
    expect(httpDiag.generated_at_ms).toBe(1700000000000);
    expect(fetchSpy).toHaveBeenCalledWith(
      "http://127.0.0.1:8895/api/diagnostics",
      expect.objectContaining({ method: "GET" }),
    );

    const invokeSpy = vi.fn(
      async (_command: string, _args?: Record<string, unknown>) => sample,
    );
    const tauriClient = new PineaClient({
      invokeImpl: async <T,>(command: string, args?: Record<string, unknown>) =>
        (await invokeSpy(command, args)) as T,
    });
    await tauriClient.getDiagnostics();
    expect(invokeSpy).toHaveBeenCalledWith("get_diagnostics", undefined);
  });

  it("createPluginRpcClient 收紧 Tauri invoke 白名单并强制绑定当前 plugin_id", async () => {
    const invokeSpy = vi.fn(
      async (command: string, args?: Record<string, unknown>) => ({ command, args }),
    );
    const client = new PineaClient({
      baseUrl: "http://127.0.0.1:8895",
      invokeImpl: async <T,>(command: string, args?: Record<string, unknown>) =>
        (await invokeSpy(command, args)) as T,
    });

    const pluginRpc = client.createPluginRpcClient("sys_monitor");

    // 禁止调用任何非白名单宿主原生命令
    for (const forbidden of [
      "device_set_password",
      "update_config",
      "board_uninstall_app",
      "plugin_remove_external",
      "get_diagnostics",
    ]) {
      await expect(pluginRpc.invoke(forbidden, { password: "leak" })).rejects.toSatisfy(
        (err: unknown) => err instanceof PluginRpcError && err.code === "INVOKE_UNAVAILABLE",
      );
    }
    expect(invokeSpy).not.toHaveBeenCalled();

    // 白名单命令允许放行，且设置类命令强制锁定到当前插件 ID
    await pluginRpc.invoke("daemon_status", { ignored: true });
    await pluginRpc.invoke("plugin_get_settings", { plugin_id: "other_plugin" });
    await pluginRpc.invoke("plugin_save_settings", {
      plugin_id: "other_plugin",
      settings: { interval_s: 2 },
    });

    expect(invokeSpy).toHaveBeenNthCalledWith(1, "daemon_status", undefined);
    expect(invokeSpy).toHaveBeenNthCalledWith(2, "plugin_get_settings", {
      plugin_id: "sys_monitor",
    });
    expect(invokeSpy).toHaveBeenNthCalledWith(3, "plugin_save_settings", {
      plugin_id: "sys_monitor",
      settings: { interval_s: 2 },
    });

    // HTTP 模式下不提供 invoke 桥接
    const httpClient = new PineaClient({
      baseUrl: "http://127.0.0.1:8895",
      fetchImpl: async () => new Response(JSON.stringify({ ok: true }), { status: 200 }),
    });
    const httpPluginRpc = httpClient.createPluginRpcClient("sys_monitor");
    await expect(httpPluginRpc.invoke("daemon_status")).rejects.toSatisfy(
      (err: unknown) => err instanceof PluginRpcError && err.code === "INVOKE_UNAVAILABLE",
    );
    await expect(httpPluginRpc.getJson<{ ok: boolean }>("/api/health")).resolves.toEqual({
      ok: true,
    });
  });
});
