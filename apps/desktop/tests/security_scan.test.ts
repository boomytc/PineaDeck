import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

function collectFiles(rootDir: string, extensions: ReadonlySet<string>): string[] {
  const results: string[] = [];
  if (!fs.existsSync(rootDir)) {
    return results;
  }
  const stack = [rootDir];
  while (stack.length > 0) {
    const current = stack.pop()!;
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      const fullPath = path.join(current, entry.name);
      if (entry.isDirectory()) {
        stack.push(fullPath);
      } else if (extensions.has(path.extname(entry.name))) {
        results.push(fullPath);
      }
    }
  }
  return results;
}

describe("前端静态安全扫描（零危险注入与零外部 CDN）", () => {
  const currentDir = path.dirname(fileURLToPath(import.meta.url));
  const repoRoot = path.resolve(currentDir, "../../..");

  const targetFiles = [
    path.join(repoRoot, "apps/desktop/index.html"),
    ...collectFiles(path.join(repoRoot, "apps/desktop/electron"), new Set([".ts"])),
    ...collectFiles(path.join(repoRoot, "packages/plugin-sdk/src"), new Set([".ts"])),
    ...collectFiles(path.join(repoRoot, "apps/desktop/src"), new Set([".ts", ".tsx", ".css"])),
    ...collectFiles(path.join(repoRoot, "plugins/sys_monitor/ui/src"), new Set([".ts", ".css"])),
  ];

  const forbiddenPatterns: Array<{ label: string; regex: RegExp }> = [
    { label: "innerHTML", regex: /\binnerHTML\b/ },
    { label: "outerHTML", regex: /\bouterHTML\b/ },
    { label: "insertAdjacentHTML", regex: /\binsertAdjacentHTML\b/ },
    { label: "document.write", regex: /\bdocument\.write\b/ },
    { label: "dangerouslySetInnerHTML", regex: /\bdangerouslySetInnerHTML\b/ },
    { label: "eval(", regex: /\beval\s*\(/ },
    { label: "new Function", regex: /\bnew\s+Function\b/ },
    {
      label: "外部非回环 HTTP(S) / CDN 资源链接",
      regex: /https?:\/\/(?!127\.0\.0\.1|localhost|\[::1\]|www\.w3\.org\/2000\/svg)/i,
    },
  ];

  it("apps/desktop/src、index.html 与 plugins/sys_monitor/ui/src 全部通过静态安全红线", () => {
    expect(targetFiles.length).toBeGreaterThan(10);

    for (const filePath of targetFiles) {
      const relPath = path.relative(repoRoot, filePath);
      const content = fs.readFileSync(filePath, "utf8");
      for (const rule of forbiddenPatterns) {
        expect(content, `${relPath} 违反安全规则: ${rule.label}`).not.toMatch(rule.regex);
      }
    }
  });
});
