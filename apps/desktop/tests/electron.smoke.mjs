import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { once } from "node:events";
import { join, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { app, BrowserWindow, session } from "electron";
import { Desktop } from "../dist-main/desktop.js";

async function until(test, description) {
  for (let n = 0; n < 120; n++) {
    if (await test()) return;
    await sleep(75);
  }
  throw new Error("超时 " + description);
}

const tmp = process.env.PINEA_DECK_HOME;
assert(tmp && tmp.includes("pinea-smoke-"));
const meta = join(tmp, "state/daemon.json");
const current = () => BrowserWindow.getAllWindows()[0];
const run = (script) => current().webContents.executeJavaScript(script);
const textIncludes = (label) => run(`document.body.innerText.includes(${JSON.stringify(label)})`);
const click = (selector) => run(`document.querySelector(${JSON.stringify(selector)})?.click()`);
const ready = () => until(() => current()?.isVisible(), "显示主窗口");

app.enableSandbox();
app.on("window-all-closed", () => {});
app.setPath("logs", join(tmp, "logs"));
app.setPath("crashDumps", join(tmp, "crashes"));
void app
  .whenReady()
  .then(async () => {
    const desktop = new Desktop(resolve(import.meta.dirname, "../../.."), 550);
    let exit = 0;
    try {
      mkdirSync(join(tmp, "config"), { recursive: true });
      const probe = createServer().listen(0, "127.0.0.1");
      await once(probe, "listening");
      const port = probe.address().port;
      probe.close();
      await once(probe, "close");
      writeFileSync(
        join(tmp, "config/config.yaml"),
        `server:\n  host: 127.0.0.1\n  port: ${port}\ntray:\n  start_minimized: true\n`,
      );
      // Never consult the user's system keychain in smoke tests.
      session
        .fromPartition("workbench")
        .webRequest.onBeforeSendHeaders((req, done) =>
          done({ cancel: req.url.endsWith("/credential/status") }),
        );
      desktop.start();
      await until(() => existsSync(meta), "创建私有实例");
      await sleep(420);
      assert.equal(current(), undefined, "托盘启动不应创建渲染进程");
      const initial = JSON.parse(readFileSync(meta, "utf8"));
      desktop.show();
      await ready();
      await until(() => textIncludes("连接松果 CAM"), "离线首页");
      assert.equal(await run("typeof require + ':' + typeof process"), "undefined:undefined");
      assert.equal(await run("location.port"), String(initial.http_port));
      assert.equal(
        await run(
          "new Promise(resolve=>{const w=new WebSocket('/api/events');w.onmessage=e=>{resolve(JSON.parse(e.data).type);w.close()};setTimeout(()=>resolve('timeout'),2000)})",
        ),
        "daemon_state_changed",
      );
      await click(".topbar-nav-btn:nth-child(2)");
      await until(() => textIncludes("系统监控"), "插件列表");
      await click(".plugin-grid [role=listitem]");
      await until(() => textIncludes("处理器"), "动态 ESM 插件与真实遥测");
      current().close();
      await until(() => !current(), "收起托盘后释放空闲窗口");
      assert.equal(JSON.parse(readFileSync(meta, "utf8")).pid, initial.pid);
      desktop.show();
      await ready();
      await until(() => textIncludes("处理器"), "重建窗口后恢复插件页面");
      await click(".topbar-brand");
      await until(() => textIncludes("连接松果 CAM"), "返回首页");
      await run("document.querySelector('input').dispatchEvent(new Event('input', { bubbles:true }))");
      current().close();
      await sleep(900);
      assert.ok(current() && !current().isVisible(), "未完成的编辑不能被驱逐");
      desktop.show();
      await ready();
      const original = current();
      original.webContents.forcefullyCrashRenderer();
      await until(() => current() && current() !== original && current().isVisible(), "渲染进程恢复");
      assert.equal(JSON.parse(readFileSync(meta, "utf8")).pid, initial.pid);
      await until(() => textIncludes("连接松果 CAM"), "恢复后离线首页");
      console.log("Electron smoke OK: tray, sandbox, HTTP/WS, plugin, eviction, restore, draft, renderer recovery");
    } catch (error) {
      console.error(error);
      exit = 1;
    } finally {
      await desktop.shutdown();
      if (existsSync(meta)) {
        console.error("服务状态未清理");
        exit = 1;
      }
      app.exit(exit);
    }
  })
  .catch((error) => {
    console.error(error);
    app.exit(1);
  });
