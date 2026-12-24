import assert from "node:assert/strict";
import test from "node:test";

import {
  definePineaPlugin,
  PINEA_TOKENS,
  PluginDefinitionError,
  PluginRpcClient,
  PluginRpcError,
  resolveSafeRpcUrl,
} from "../src/index.js";
import type { DaemonEvent, PluginUiContext, TauriInvokeFn } from "../src/index.js";

test("definePineaPlugin 校验合法模块并冻结返回", () => {
  const plugin = definePineaPlugin({
    id: "sys_monitor",
    name: "系统监控副屏",
    version: "0.2.0",
    pages: [
      {
        id: "overview",
        title: "实时监控",
        order: 10,
        mount(_container, _ctx: PluginUiContext) {
          return () => {};
        },
      },
    ],
  });

  assert.equal(plugin.id, "sys_monitor");
  assert.equal(plugin.pages?.length, 1);
  assert.equal(Object.isFrozen(plugin), true);
  assert.equal(Object.isFrozen(plugin.pages), true);
});

test("PINEA_TOKENS 冻结导出完整 --pinea-* 公共变量引用", () => {
  assert.equal(Object.isFrozen(PINEA_TOKENS), true);
  const values = Object.values(PINEA_TOKENS);
  assert.equal(values.length, 31);
  for (const tokenRef of values) {
    assert.match(tokenRef, /^var\(--pinea-[a-z0-9-]+\)$/);
  }
  assert.equal(PINEA_TOKENS.bg, "var(--pinea-bg)");
  assert.equal(PINEA_TOKENS.accentBorder, "var(--pinea-accent-border)");
  assert.equal(PINEA_TOKENS.track, "var(--pinea-track)");
  assert.equal(PINEA_TOKENS.space4, "var(--pinea-space-4)");
});

test("definePineaPlugin 拒绝非法 ID 与重复页面 ID", () => {
  assert.throws(
    () =>
      definePineaPlugin({
        id: "../evil",
      }),
    PluginDefinitionError,
  );

  assert.throws(
    () =>
      definePineaPlugin({
        id: "dup_plugin",
        pages: [
          { id: "home", title: "首页 1", mount() {} },
          { id: "home", title: "首页 2", mount() {} },
        ],
      }),
    PluginDefinitionError,
  );
});

test("resolveSafeRpcUrl 仅允许站内相对路径与回环地址", () => {
  assert.equal(
    resolveSafeRpcUrl("http://127.0.0.1:8895", "/api/plugins/sys_monitor/settings"),
    "http://127.0.0.1:8895/api/plugins/sys_monitor/settings",
  );
  assert.equal(
    resolveSafeRpcUrl("", "/api/daemon/status"),
    "/api/daemon/status",
  );
  assert.equal(
    resolveSafeRpcUrl("", "http://localhost:8895/health"),
    "http://localhost:8895/health",
  );

  for (const dangerous of [
    "javascript:alert(1)",
    "data:text/html,<h1>x</h1>",
    "https://example.com/steal",
    "//evil.example/api",
    "/\\evil.example",
    "/\\evil.example/api",
    "http://user:pass@127.0.0.1:8895/api/health",
    "http://user@localhost:8895/api/health",
    "http://:secret@127.0.0.1:8895/api/health",
  ]) {
    assert.throws(
      () => resolveSafeRpcUrl("", dangerous),
      (err: unknown) =>
        err instanceof PluginRpcError && err.code === "INVALID_URL",
    );
  }

  for (const badBase of [
    "http://user:pass@127.0.0.1:8895",
    "http://admin@localhost:8895",
  ]) {
    assert.throws(
      () => resolveSafeRpcUrl(badBase, "/api/health"),
      (err: unknown) =>
        err instanceof PluginRpcError && err.code === "INVALID_URL",
    );
    assert.throws(
      () =>
        new PluginRpcClient({
          pluginId: "sys_monitor",
          baseUrl: badBase,
          fetchImpl: async () => new Response("{}", { status: 200 }),
        }),
      (err: unknown) =>
        err instanceof PluginRpcError && err.code === "INVALID_URL",
    );
  }
});

test("PluginRpcClient 封装安全 fetch、settings 并兼容旧版 invoke 类型", async () => {
  const calls: Array<{ url: string; method: string; body?: string }> = [];

  const mockFetch: typeof fetch = async (input, init) => {
    const url = typeof input === "string" ? input : input.toString();
    calls.push({
      url,
      method: init?.method ?? "GET",
      body: typeof init?.body === "string" ? init.body : undefined,
    });
    if (url.endsWith("/settings") && (init?.method ?? "GET") === "GET") {
      return new Response(JSON.stringify({ interval_s: 1.5 }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }
    return new Response(JSON.stringify({ ok: true }), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
  };

  const legacyInvoke: TauriInvokeFn = async <T>(command: string, args?: Record<string, unknown>) =>
    ({ command, args }) as T;
  const client = new PluginRpcClient({
    pluginId: "sys_monitor",
    baseUrl: "http://127.0.0.1:8895",
    fetchImpl: mockFetch,
    invokeImpl: legacyInvoke,
  });

  const settings = await client.getPluginSettings<{ interval_s: number }>();
  assert.equal(settings.interval_s, 1.5);

  await client.savePluginSettings({ interval_s: 2.0 });
  assert.equal(calls.length, 2);
  assert.equal(
    calls[1]?.url,
    "http://127.0.0.1:8895/api/plugins/sys_monitor/settings",
  );
  assert.equal(calls[1]?.method, "POST");
  assert.equal(calls[1]?.body, JSON.stringify({ interval_s: 2.0 }));

  const invoked = await client.invoke<{ command: string; args: unknown }>(
    "daemon_status",
    { verbose: true },
  );
  assert.equal(invoked.command, "daemon_status");
});

test("PluginRpcClient 语义化上报 HTTP 错误与未注册 invoke 错误", async () => {
  const client = new PluginRpcClient({
    pluginId: "sys_monitor",
    baseUrl: "http://127.0.0.1:8895",
    fetchImpl: async () => new Response("内部故障", { status: 500 }),
  });

  await assert.rejects(
    () => client.getJson("/api/daemon/status"),
    (err: unknown) =>
      err instanceof PluginRpcError &&
      err.code === "HTTP_ERROR" &&
      err.status === 500,
  );

  await assert.rejects(
    () => client.invoke("daemon_status"),
    (err: unknown) =>
      err instanceof PluginRpcError && err.code === "INVOKE_UNAVAILABLE",
  );
});

test("PluginRpcClient 调用 fetch 时不绑定 PluginRpcClient 实例为 this", async () => {
  let capturedCustomThis: unknown = "unset";
  function strictCustomFetch(
    this: unknown,
    _input: RequestInfo | URL,
    _init?: RequestInit,
  ): Promise<Response> {
    capturedCustomThis = this;
    return Promise.resolve(
      new Response(JSON.stringify({ ok: true }), { status: 200 }),
    );
  }

  const customClient = new PluginRpcClient({
    pluginId: "sys_monitor",
    baseUrl: "http://127.0.0.1:8895",
    fetchImpl: strictCustomFetch,
  });
  await customClient.getJson("/api/health");
  assert.notEqual(capturedCustomThis, customClient);
  assert.equal(capturedCustomThis, undefined);

  // 模拟浏览器 / WebView 要求 globalThis.fetch 必须以 globalThis 为 this
  const originalFetch = globalThis.fetch;
  let capturedGlobalThis: unknown = "unset";
  try {
    globalThis.fetch = function (
      this: unknown,
      _input: RequestInfo | URL,
      _init?: RequestInit,
    ): Promise<Response> {
      if (this !== globalThis) {
        throw new TypeError("Illegal invocation");
      }
      capturedGlobalThis = this;
      return Promise.resolve(
        new Response(JSON.stringify({ ok: true }), { status: 200 }),
      );
    };

    const defaultClient = new PluginRpcClient({
      pluginId: "sys_monitor",
      baseUrl: "http://127.0.0.1:8895",
    });
    const res = await defaultClient.getJson<{ ok: boolean }>("/api/health");
    assert.equal(res.ok, true);
    assert.equal(capturedGlobalThis, globalThis);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("DaemonEvent 判别联合与 Rust 协议 JSON 契约一致", () => {
  const event: DaemonEvent = {
    type: "log_appended",
    payload: {
      timestamp_ms: 1760000000000,
      level: "info",
      source: "daemon",
      plugin_id: "sys_monitor",
      message: "已启动",
    },
  };
  assert.equal(event.type, "log_appended");
  assert.equal(event.payload.level, "info");
});

test("PluginUiContext 兼容旧宿主并支持可选主题订阅、页内跳转与查询参数同步", () => {
  const rpc = new PluginRpcClient({
    pluginId: "sys_monitor",
    baseUrl: "http://127.0.0.1:8895",
    fetchImpl: async () => new Response("{}", { status: 200 }),
  });

  const minimalCtx: PluginUiContext = {
    pluginId: "sys_monitor",
    theme: "dark",
    rpc,
    subscribeEvents: () => () => {},
    getSettings: async <T = Record<string, unknown>>() => ({}) as T,
    saveSettings: async () => {},
    notify: () => {},
  };
  assert.equal(minimalCtx.theme, "dark");

  const params = new URLSearchParams("metric=cpu");
  let lastTarget: { pageId: string; params?: Record<string, string> } | null = null;
  const fullCtx: PluginUiContext = {
    ...minimalCtx,
    getTheme: () => "light",
    subscribeTheme: (listener) => {
      listener("light");
      return () => {};
    },
    navigate: (target) => {
      lastTarget = target;
    },
    getQueryParams: () => params,
    setQueryParam: (key, value) => {
      if (value === null) {
        params.delete(key);
      } else {
        params.set(key, value);
      }
    },
  };

  assert.equal(fullCtx.getTheme?.(), "light");
  let observedTheme = "";
  const unsub = fullCtx.subscribeTheme?.((t) => {
    observedTheme = t;
  });
  assert.equal(observedTheme, "light");
  unsub?.();

  fullCtx.navigate?.({ pageId: "monitor", params: { metric: "mem" } });
  assert.deepEqual(lastTarget, { pageId: "monitor", params: { metric: "mem" } });

  assert.equal(fullCtx.getQueryParams?.().get("metric"), "cpu");
  fullCtx.setQueryParam?.("nic", "en0");
  assert.equal(fullCtx.getQueryParams?.().get("nic"), "en0");
  fullCtx.setQueryParam?.("metric", null);
  assert.equal(fullCtx.getQueryParams?.().get("metric"), null);
});
