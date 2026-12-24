import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import electron from "electron";

const tmp = mkdtempSync(join(tmpdir(), "pinea-smoke-"));
try {
  const env = { ...process.env };
  for (const k of Object.keys(env))
    if (k.startsWith("PINEA_") || k === "ELECTRON_RUN_AS_NODE") delete env[k];
  const result = spawnSync(electron, [`--user-data-dir=${tmp}/chromium`, "tests/electron.smoke.mjs"], {
    stdio: "inherit",
    env: { ...env, PINEA_DECK_HOME: tmp },
    timeout: 60_000,
  });
  if (result.error) throw result.error;
  process.exitCode = result.status ?? 1;
} finally {
  rmSync(tmp, { recursive: true, force: true });
}
