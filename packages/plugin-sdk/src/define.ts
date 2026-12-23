import type { PineaPluginModule, PluginPageContribution } from "./types.js";

const IDENTIFIER_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;

/** 插件契约定义校验失败错误。 */
export class PluginDefinitionError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PluginDefinitionError";
  }
}

function assertValidIdentifier(field: string, value: string): void {
  if (!IDENTIFIER_PATTERN.test(value)) {
    throw new PluginDefinitionError(`非法标识符（${field}）: ${JSON.stringify(value)}`);
  }
}

function validatePages(pages: readonly PluginPageContribution[]): void {
  const seen = new Set<string>();
  for (const page of pages) {
    assertValidIdentifier("pages[].id", page.id);
    if (seen.has(page.id)) {
      throw new PluginDefinitionError(`插件页面 ID 重复: ${page.id}`);
    }
    seen.add(page.id);
    if (!page.title.trim()) {
      throw new PluginDefinitionError(`插件页面标题不能为空: ${page.id}`);
    }
    if (typeof page.mount !== "function") {
      throw new PluginDefinitionError(`插件页面缺少 mount 挂载函数: ${page.id}`);
    }
  }
}

/**
 * 声明并校验一个 PineaDeck 动态 ESM 插件 UI 模块。
 * 返回冻结后的只读模块对象，供桌面工作台直接加载注册。
 */
export function definePineaPlugin(module: PineaPluginModule): PineaPluginModule {
  assertValidIdentifier("plugin.id", module.id);

  if (module.pages) {
    validatePages(module.pages);
  }
  if (module.setup !== undefined && typeof module.setup !== "function") {
    throw new PluginDefinitionError("插件 setup 必须为函数");
  }

  return Object.freeze({
    ...module,
    pages: module.pages ? Object.freeze([...module.pages]) : undefined,
  });
}
