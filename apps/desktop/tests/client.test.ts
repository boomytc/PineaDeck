import { PluginRpcError } from "@pinea-deck/plugin-sdk";
import { afterEach, describe, expect, it, vi } from "vitest";

import { PineaClient, resolveDaemonBaseUrl } from "../src/api/client";

describe("PineaClient 同源 HTTP", () => {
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

  it("getDiagnostics 通过 HTTP 访问 /api/diagnostics", async () => {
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
  });

  it("插件旧调用映射为受限 HTTP 并绑定自身 ID", async () => {
    const fetchImpl = vi.fn(async (_url: RequestInfo | URL, _init?: RequestInit) => Response.json({}));
    const rpc = new PineaClient({ baseUrl: "", fetchImpl }).createPluginRpcClient("demo");
    for (const name of ["device_set_password", "plugin_restart", "get_config", "daemon_shutdown"]) {
      await expect(rpc.invoke(name)).rejects.toBeInstanceOf(PluginRpcError);
    }
    expect(fetchImpl).not.toHaveBeenCalled();
    await rpc.invoke("daemon_status");
    await rpc.invoke("plugin_get_settings", { plugin_id: "other" });
    await rpc.invoke("plugin_save_settings", { plugin_id: "other", settings: { n: 1 } });
    expect(fetchImpl.mock.calls.map(([url]) => url)).toEqual([
      "/api/daemon/status",
      "/api/plugins/demo/settings",
      "/api/plugins/demo/settings",
    ]);
    expect(fetchImpl.mock.calls[2][1]?.body).toBe('{"n":1}');
  });
});
