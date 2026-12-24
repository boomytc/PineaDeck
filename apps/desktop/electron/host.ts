import { spawn, type ChildProcessByStdio } from "node:child_process";
import { join } from "node:path";
import { createInterface } from "node:readline";
import type { Readable, Writable } from "node:stream";

export interface HostState {
  pid: number;
  port: number;
  tray: { enabled: boolean; close_to_tray: boolean; start_minimized: boolean };
  label: string;
}

export function parseState(line: string, pid: number | undefined): HostState {
  const frame = JSON.parse(line);
  if (
    !pid ||
    frame?.pid !== pid ||
    !Number.isInteger(frame.port) ||
    frame.port < 1 ||
    frame.port > 65535 ||
    typeof frame.label !== "string" ||
    typeof frame.tray?.enabled !== "boolean" ||
    typeof frame.tray.close_to_tray !== "boolean" ||
    typeof frame.tray.start_minimized !== "boolean"
  ) {
    throw new Error("无效的守护进程握手");
  }
  return frame;
}

type HostProcess = ChildProcessByStdio<Writable, Readable, null>;

/** No shared PID file, port probing or process-name based termination. */
export class DesktopHost {
  private readonly child: HostProcess;
  private readonly closed: Promise<void>;
  private stopping = false;

  constructor(
    root: string,
    packaged: boolean,
    onState: (state: HostState) => void,
    onExit: (message?: string) => void,
  ) {
    const binary = join(
      root,
      packaged ? "bin" : "target/debug",
      process.platform === "win32" ? "pinea.exe" : "pinea",
    );
    const renderer = join(root, packaged ? "renderer" : "apps/desktop/dist");
    const child = (this.child = spawn(binary, ["desktop", "--resources", root, "--renderer", renderer], {
      stdio: ["pipe", "pipe", "inherit"],
      cwd: root,
      windowsHide: true,
    }));
    let port: number | undefined;
    let failure: string | undefined;
    const timer = setTimeout(() => fail("本地服务启动超时"), 30_000);
    const fail = (message: string) => {
      failure ??= message;
      child.stdin.end();
      if (child.pid && child.exitCode === null) child.kill();
    };
    child.on("error", () => {
      failure = "无法启动或管理随附的 pinea 程序";
    });
    child.stdin.on("error", () => {
      /* The host may have already exited. */
    });
    const lines = createInterface({ input: child.stdout });
    lines.on("line", (line) => {
      if (this.stopping || failure) return;
      try {
        const state = parseState(line, child.pid);
        if (port && port !== state.port) throw new Error();
        port = state.port;
        clearTimeout(timer);
        onState(state);
      } catch {
        fail("桌面服务握手或初始化失败");
      }
    });
    this.closed = new Promise((resolve) => {
      child.once("close", (code) => {
        clearTimeout(timer);
        lines.close();
        resolve();
        if (!this.stopping) onExit(failure ?? (code === 0 && port ? undefined : "本地服务意外停止"));
      });
    });
  }

  async stop(): Promise<void> {
    if (this.stopping) return this.closed;
    this.stopping = true;
    this.child.stdin.end();
    const timer = setTimeout(() => this.child.kill("SIGKILL"), 10_000);
    await this.closed;
    clearTimeout(timer);
  }
}
