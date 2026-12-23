import type { SettingFieldSchema } from "@pinea-deck/plugin-sdk";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { SettingsSchemaForm } from "../src/components/SettingsSchemaForm";

const SAMPLE_SCHEMA: SettingFieldSchema[] = [
  {
    key: "interval_s",
    label: "刷新间隔（秒）",
    description: "本机监控数据采样与刷新周期",
    type: "number",
    default: 1.0,
    min: 0.5,
    max: 10.0,
    step: 0.5,
  },
  {
    key: "host_label",
    label: "设备显示名",
    type: "string",
    default: "",
    placeholder: "留空自动使用系统名称",
  },
  {
    key: "auto_start",
    label: "自动启动服务",
    type: "boolean",
    default: false,
  },
  {
    key: "preferred_nic_prefixes",
    label: "优先物理网卡前缀",
    type: "string_list",
    default: ["en", "eth"],
  },
  {
    key: "mode",
    label: "采样模式",
    type: "select",
    default: "normal",
    options: [
      { label: "标准", value: "normal" },
      { label: "低功耗", value: "eco" },
    ],
  },
];

describe("SettingsSchemaForm 声明式设置表单", () => {
  afterEach(() => {
    cleanup();
  });

  it("正确渲染全部字段类型、tooltip 说明与默认按钮文案，修改后提交强类型配置", async () => {
    const onSave = vi.fn(async () => {});
    const { container } = render(
      <SettingsSchemaForm
        schema={SAMPLE_SCHEMA}
        initialValues={{ interval_s: 1.0, preferred_nic_prefixes: ["en"] }}
        onSave={onSave}
      />,
    );

    // 不渲染常驻 .schema-help 子标签，说明迁入无障碍 tooltip
    expect(container.querySelector(".schema-help")).toBeNull();
    expect(screen.getByRole("button", { name: "刷新间隔（秒）说明" })).toBeDefined();
    expect(screen.getByRole("tooltip").textContent).toContain("本机监控数据采样与刷新周期");

    const intervalInput = screen.getByLabelText("刷新间隔（秒）") as HTMLInputElement;
    const hostInput = screen.getByLabelText("设备显示名") as HTMLInputElement;
    const autoCheck = screen.getByLabelText("自动启动服务") as HTMLInputElement;
    const listInput = screen.getByLabelText("优先物理网卡前缀") as HTMLInputElement;
    const modeSelect = screen.getByLabelText("采样模式") as HTMLSelectElement;

    // 仅机器字段使用 .mono，普通中文文本字段不使用 .mono
    expect(listInput.classList.contains("mono")).toBe(true);
    expect(hostInput.classList.contains("mono")).toBe(false);

    fireEvent.change(intervalInput, { target: { value: "2.5" } });
    fireEvent.change(hostInput, { target: { value: "Workstation" } });
    fireEvent.click(autoCheck);
    fireEvent.change(listInput, { target: { value: "wlan" } });
    fireEvent.click(screen.getByRole("button", { name: "添加条目" }));
    fireEvent.change(modeSelect, { target: { value: "eco" } });

    const submitBtn = screen.getByRole("button", { name: "保存设置" });
    expect(submitBtn.classList.contains("btn-primary")).toBe(true);
    expect(screen.getByRole("button", { name: "还原更改" })).toBeDefined();
    fireEvent.click(submitBtn);

    await vi.waitFor(() => {
      expect(onSave).toHaveBeenCalledTimes(1);
    });

    expect(onSave).toHaveBeenCalledWith({
      interval_s: 2.5,
      host_label: "Workstation",
      auto_start: true,
      preferred_nic_prefixes: ["en", "wlan"],
      mode: "eco",
    });
  });

  it("拦截超出 min/max 范围的数值并在字段就地标记 aria-invalid 与校验错误", async () => {
    const onSave = vi.fn(async () => {});
    render(
      <SettingsSchemaForm
        schema={SAMPLE_SCHEMA}
        initialValues={{ interval_s: 1.0 }}
        onSave={onSave}
      />,
    );

    const intervalInput = screen.getByLabelText("刷新间隔（秒）") as HTMLInputElement;
    fireEvent.change(intervalInput, { target: { value: "99" } });
    fireEvent.submit(intervalInput.closest("form")!);

    expect(intervalInput.getAttribute("aria-invalid")).toBe("true");
    expect(screen.getByRole("alert").textContent).toContain("不能大于 10");
    expect(onSave).not.toHaveBeenCalled();

    // 修正字段后清除错误态
    fireEvent.change(intervalInput, { target: { value: "2" } });
    expect(intervalInput.getAttribute("aria-invalid")).toBeNull();
  });

  it("空 schema 返回 null，空列表不渲染 chips 容器，多实例 useId 不冲突且支持次级提交按钮", () => {
    const { container: emptyContainer } = render(
      <SettingsSchemaForm schema={[]} initialValues={{}} onSave={async () => {}} />,
    );
    expect(emptyContainer.firstChild).toBeNull();
    cleanup();

    const { container } = render(
      <>
        <SettingsSchemaForm
          schema={SAMPLE_SCHEMA}
          initialValues={{ interval_s: 1.0, preferred_nic_prefixes: [] }}
          primarySubmit={false}
          onSave={async () => {}}
        />
        <SettingsSchemaForm
          schema={SAMPLE_SCHEMA}
          initialValues={{ interval_s: 2.0, preferred_nic_prefixes: [] }}
          onSave={async () => {}}
        />
      </>,
    );

    expect(container.querySelector(".schema-list-chips")).toBeNull();

    const intervalInputs = screen.getAllByLabelText("刷新间隔（秒）");
    expect(intervalInputs).toHaveLength(2);
    expect(intervalInputs[0]!.id).not.toBe(intervalInputs[1]!.id);

    const submitButtons = screen.getAllByRole("button", { name: "保存设置" });
    expect(submitButtons[0]!.classList.contains("btn-secondary")).toBe(true);
    expect(submitButtons[1]!.classList.contains("btn-primary")).toBe(true);
  });

  it("还原更改与切换初始配置时同步清空 string_list 未提交草稿", () => {
    const { rerender } = render(
      <SettingsSchemaForm
        schema={SAMPLE_SCHEMA}
        initialValues={{ interval_s: 1.0, preferred_nic_prefixes: ["en"] }}
        onSave={async () => {}}
      />,
    );

    const intervalInput = screen.getByLabelText("刷新间隔（秒）") as HTMLInputElement;
    const listInput = screen.getByLabelText("优先物理网卡前缀") as HTMLInputElement;
    fireEvent.change(intervalInput, { target: { value: "3" } });
    fireEvent.change(listInput, { target: { value: "draft_nic" } });
    expect(listInput.value).toBe("draft_nic");

    fireEvent.click(screen.getByRole("button", { name: "还原更改" }));
    expect(listInput.value).toBe("");

    fireEvent.change(listInput, { target: { value: "stale_draft" } });
    rerender(
      <SettingsSchemaForm
        schema={SAMPLE_SCHEMA}
        initialValues={{ interval_s: 2.0, preferred_nic_prefixes: ["eth"] }}
        onSave={async () => {}}
      />,
    );
    expect((screen.getByLabelText("优先物理网卡前缀") as HTMLInputElement).value).toBe("");
  });
});
