import type { BoardAppInfo } from "./types";

/** 与后端 `pinea_protocol` 保持一致的硬编码不可变系统应用保护规则（前端双重防线）。 */
export const IMMUTABLE_PROTECTED_APP_IDS: ReadonlySet<string> = new Set([
  "launcher",
  "settings",
  "app_store",
]);

export const IMMUTABLE_PROTECTED_AUTHOR_KEYWORDS: readonly string[] = [
  "sipeed",
  "modelbest",
  "neucrack",
];

/** 判断板端应用是否受保护（受保护应用在前端与后端双重严禁卸载）。 */
export function isAppProtected(app: Pick<BoardAppInfo, "id" | "author" | "protected">): boolean {
  if (app.protected) {
    return true;
  }
  const normalizedId = app.id.trim().toLowerCase();
  if (IMMUTABLE_PROTECTED_APP_IDS.has(normalizedId)) {
    return true;
  }
  const normalizedAuthor = (app.author ?? "").trim().toLowerCase();
  if (!normalizedAuthor) {
    return false;
  }
  return IMMUTABLE_PROTECTED_AUTHOR_KEYWORDS.some((kw) => normalizedAuthor.includes(kw));
}
