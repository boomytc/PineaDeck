import type { SettingFieldSchema } from "@pinea-deck/plugin-sdk";
import { useEffect, useId, useState } from "react";

import { CloseIcon, HelpCircleIcon } from "./Icons";

export interface SettingsSchemaFormProps {
  schema: readonly SettingFieldSchema[];
  initialValues: Record<string, unknown>;
  onSave: (values: Record<string, unknown>) => Promise<void>;
  saving?: boolean;
  /** 控制提交按钮是否使用全屏唯一填充主按钮样式，默认 true。 */
  primarySubmit?: boolean;
  /** 提交按钮文案，默认「保存设置」。 */
  submitLabel?: string;
  /** 还原按钮文案，默认「还原更改」。 */
  resetLabel?: string;
}

const MACHINE_KEY_PATTERN =
  /(^|_)(id|ip|host|port|path|dir|cmd|command|url|uri|nic|prefix|prefixes|interface|key|token|endpoint|addr|address)s?$/i;

function isMachineFieldKey(key: string): boolean {
  return MACHINE_KEY_PATTERN.test(key);
}

function normalizeInitialValues(
  schema: readonly SettingFieldSchema[],
  initial: Record<string, unknown>,
): Record<string, unknown> {
  const result: Record<string, unknown> = {};
  for (const field of schema) {
    const raw = initial[field.key] !== undefined ? initial[field.key] : field.default;
    switch (field.type) {
      case "boolean":
        result[field.key] = Boolean(raw);
        break;
      case "number":
      case "integer":
        result[field.key] = typeof raw === "number" && Number.isFinite(raw) ? raw : 0;
        break;
      case "string_list":
        result[field.key] = Array.isArray(raw)
          ? raw.map((item) => String(item)).filter((item) => item.trim().length > 0)
          : [];
        break;
      default:
        result[field.key] = raw === undefined || raw === null ? "" : String(raw);
        break;
    }
  }
  return result;
}

function FieldDescriptionTip({
  label,
  description,
  tipId,
}: {
  label: string;
  description: string;
  tipId: string;
}) {
  const [pinned, setPinned] = useState(false);

  return (
    <span className={`info-tip${pinned ? " is-open" : ""}`}>
      <button
        type="button"
        className="info-tip-btn"
        aria-label={`${label}说明`}
        aria-describedby={tipId}
        aria-expanded={pinned}
        title={description}
        onClick={() => setPinned((prev) => !prev)}
        onBlur={() => setPinned(false)}
        onKeyDown={(e) => {
          if (e.key === "Escape") {
            setPinned(false);
          }
        }}
      >
        <HelpCircleIcon width={14} height={14} />
      </button>
      <span id={tipId} role="tooltip" className="info-tip-bubble">
        {description}
      </span>
    </span>
  );
}

/** 声明式插件设置表单（支持 string / number / integer / boolean / string_list / select）。 */
export function SettingsSchemaForm({
  schema,
  initialValues,
  onSave,
  saving = false,
  primarySubmit = true,
  submitLabel = "保存设置",
  resetLabel = "还原更改",
}: SettingsSchemaFormProps) {
  const idPrefix = useId();
  const [values, setValues] = useState<Record<string, unknown>>(() =>
    normalizeInitialValues(schema, initialValues),
  );
  const [listDrafts, setListDrafts] = useState<Record<string, string>>({});
  const [dirty, setDirty] = useState(false);
  const [fieldErrors, setFieldErrors] = useState<Record<string, string>>({});

  useEffect(() => {
    setValues(normalizeInitialValues(schema, initialValues));
    setListDrafts({});
    setDirty(false);
    setFieldErrors({});
  }, [schema, initialValues]);

  if (schema.length === 0) {
    return null;
  }

  const setField = (key: string, nextVal: unknown): void => {
    setValues((prev) => ({ ...prev, [key]: nextVal }));
    setDirty(true);
    setFieldErrors((prev) => {
      if (!(key in prev)) {
        return prev;
      }
      const next = { ...prev };
      delete next[key];
      return next;
    });
  };

  const handleAddListItem = (key: string): void => {
    const draft = (listDrafts[key] ?? "").trim();
    if (!draft) {
      return;
    }
    const existing = Array.isArray(values[key]) ? (values[key] as string[]) : [];
    if (!existing.includes(draft)) {
      setField(key, [...existing, draft]);
    }
    setListDrafts((prev) => ({ ...prev, [key]: "" }));
  };

  const handleRemoveListItem = (key: string, item: string): void => {
    const existing = Array.isArray(values[key]) ? (values[key] as string[]) : [];
    setField(
      key,
      existing.filter((entry) => entry !== item),
    );
  };

  const handleSubmit = async (e: React.FormEvent<HTMLFormElement>): Promise<void> => {
    e.preventDefault();
    const payload: Record<string, unknown> = {};
    const nextErrors: Record<string, string> = {};

    for (const field of schema) {
      const val = values[field.key];
      if (field.type === "number" || field.type === "integer") {
        const isEmpty = val === "" || val === null || val === undefined;
        const num = typeof val === "number" ? val : Number(val);
        if (isEmpty || !Number.isFinite(num)) {
          nextErrors[field.key] = `「${field.label}」必须为有效数字`;
          continue;
        }
        const coerced = field.type === "integer" ? Math.round(num) : num;
        if (field.min !== undefined && coerced < field.min) {
          nextErrors[field.key] = `「${field.label}」不能小于 ${field.min}`;
          continue;
        }
        if (field.max !== undefined && coerced > field.max) {
          nextErrors[field.key] = `「${field.label}」不能大于 ${field.max}`;
          continue;
        }
        payload[field.key] = coerced;
      } else if (field.type === "boolean") {
        payload[field.key] = Boolean(val);
      } else if (field.type === "string_list") {
        payload[field.key] = Array.isArray(val) ? val : [];
      } else {
        payload[field.key] = String(val ?? "");
      }
    }

    if (Object.keys(nextErrors).length > 0) {
      setFieldErrors(nextErrors);
      return;
    }

    setFieldErrors({});
    try {
      await onSave(payload);
      setDirty(false);
    } catch {
      // 错误提示已由宿主统一通知，保留表单修改态便于重试
    }
  };

  return (
    <form className="schema-form" noValidate onSubmit={(e) => void handleSubmit(e)}>
      {schema.map((field) => {
        const inputId = `${idPrefix}-${field.key}`;
        const tipId = `${inputId}-tip`;
        const errorId = `${inputId}-err`;
        const errorMessage = fieldErrors[field.key];
        const hasError = Boolean(errorMessage);
        const machineInputClass = isMachineFieldKey(field.key) ? " mono" : "";

        if (field.type === "boolean") {
          return (
            <div key={field.key} className="schema-field">
              <div className="toggle-row">
                <span className="toggle-switch">
                  <input
                    id={inputId}
                    type="checkbox"
                    className="toggle-input"
                    checked={Boolean(values[field.key])}
                    aria-invalid={hasError || undefined}
                    aria-describedby={hasError ? errorId : undefined}
                    onChange={(e) => setField(field.key, e.target.checked)}
                  />
                  <span className="toggle-track" aria-hidden="true" />
                </span>
                <label className="schema-label" htmlFor={inputId}>
                  {field.label}
                </label>
                {field.description ? (
                  <FieldDescriptionTip
                    label={field.label}
                    description={field.description}
                    tipId={tipId}
                  />
                ) : null}
              </div>
              {errorMessage ? (
                <span id={errorId} className="field-error" role="alert">
                  {errorMessage}
                </span>
              ) : null}
            </div>
          );
        }

        if (field.type === "number" || field.type === "integer") {
          return (
            <div key={field.key} className="schema-field">
              <div className="schema-label-row">
                <label className="schema-label" htmlFor={inputId}>
                  {field.label}
                </label>
                {field.description ? (
                  <FieldDescriptionTip
                    label={field.label}
                    description={field.description}
                    tipId={tipId}
                  />
                ) : null}
              </div>
              <input
                id={inputId}
                className={`input input-numeric${hasError ? " is-invalid" : ""}`}
                type="number"
                value={values[field.key] === undefined ? "" : String(values[field.key])}
                min={field.min}
                max={field.max}
                step={field.step ?? (field.type === "integer" ? 1 : "any")}
                placeholder={field.placeholder}
                aria-invalid={hasError || undefined}
                aria-describedby={hasError ? errorId : undefined}
                onChange={(e) => {
                  const next = e.target.value;
                  setField(field.key, next === "" ? "" : Number(next));
                }}
              />
              {errorMessage ? (
                <span id={errorId} className="field-error" role="alert">
                  {errorMessage}
                </span>
              ) : null}
            </div>
          );
        }

        if (field.type === "select") {
          return (
            <div key={field.key} className="schema-field">
              <div className="schema-label-row">
                <label className="schema-label" htmlFor={inputId}>
                  {field.label}
                </label>
                {field.description ? (
                  <FieldDescriptionTip
                    label={field.label}
                    description={field.description}
                    tipId={tipId}
                  />
                ) : null}
              </div>
              <select
                id={inputId}
                className={`select${hasError ? " is-invalid" : ""}`}
                value={String(values[field.key] ?? "")}
                aria-invalid={hasError || undefined}
                aria-describedby={hasError ? errorId : undefined}
                onChange={(e) => setField(field.key, e.target.value)}
              >
                {(field.options ?? []).map((opt) => (
                  <option key={opt.value} value={opt.value}>
                    {opt.label}
                  </option>
                ))}
              </select>
              {errorMessage ? (
                <span id={errorId} className="field-error" role="alert">
                  {errorMessage}
                </span>
              ) : null}
            </div>
          );
        }

        if (field.type === "string_list") {
          const items = Array.isArray(values[field.key]) ? (values[field.key] as string[]) : [];
          return (
            <div key={field.key} className="schema-field">
              <div className="schema-label-row">
                <label className="schema-label" htmlFor={inputId}>
                  {field.label}
                </label>
                {field.description ? (
                  <FieldDescriptionTip
                    label={field.label}
                    description={field.description}
                    tipId={tipId}
                  />
                ) : null}
              </div>
              {items.length > 0 ? (
                <div className="schema-list-chips">
                  {items.map((item) => (
                    <span
                      key={item}
                      className={`schema-chip${machineInputClass}`}
                    >
                      <span>{item}</span>
                      <button
                        type="button"
                        className="schema-chip-del"
                        aria-label={`移除 ${item}`}
                        onClick={() => handleRemoveListItem(field.key, item)}
                      >
                        <CloseIcon width={12} height={12} />
                      </button>
                    </span>
                  ))}
                </div>
              ) : null}
              <div className="schema-list-add">
                <input
                  id={inputId}
                  className={`input${machineInputClass}${hasError ? " is-invalid" : ""}`}
                  type="text"
                  value={listDrafts[field.key] ?? ""}
                  placeholder={field.placeholder || "输入内容后添加"}
                  aria-invalid={hasError || undefined}
                  aria-describedby={hasError ? errorId : undefined}
                  onChange={(e) =>
                    setListDrafts((prev) => ({ ...prev, [field.key]: e.target.value }))
                  }
                  onKeyDown={(e) => {
                    if (e.key === "Enter") {
                      e.preventDefault();
                      handleAddListItem(field.key);
                    }
                  }}
                />
                <button
                  type="button"
                  className="btn btn-secondary btn-sm"
                  onClick={() => handleAddListItem(field.key)}
                >
                  添加条目
                </button>
              </div>
              {errorMessage ? (
                <span id={errorId} className="field-error" role="alert">
                  {errorMessage}
                </span>
              ) : null}
            </div>
          );
        }

        return (
          <div key={field.key} className="schema-field">
            <div className="schema-label-row">
              <label className="schema-label" htmlFor={inputId}>
                {field.label}
              </label>
              {field.description ? (
                <FieldDescriptionTip
                  label={field.label}
                  description={field.description}
                  tipId={tipId}
                />
              ) : null}
            </div>
            <input
              id={inputId}
              className={`input${machineInputClass}${hasError ? " is-invalid" : ""}`}
              type="text"
              value={String(values[field.key] ?? "")}
              placeholder={field.placeholder}
              aria-invalid={hasError || undefined}
              aria-describedby={hasError ? errorId : undefined}
              onChange={(e) => setField(field.key, e.target.value)}
            />
            {errorMessage ? (
              <span id={errorId} className="field-error" role="alert">
                {errorMessage}
              </span>
            ) : null}
          </div>
        );
      })}

      <div className="schema-actions">
        <button
          type="button"
          className="btn btn-ghost btn-sm"
          disabled={!dirty || saving}
          onClick={() => {
            setValues(normalizeInitialValues(schema, initialValues));
            setListDrafts({});
            setDirty(false);
            setFieldErrors({});
          }}
        >
          {resetLabel}
        </button>
        <button
          type="submit"
          className={`btn btn-sm ${primarySubmit ? "btn-primary" : "btn-secondary"}`}
          disabled={!dirty || saving}
        >
          {saving ? "保存中..." : submitLabel}
        </button>
      </div>
    </form>
  );
}
