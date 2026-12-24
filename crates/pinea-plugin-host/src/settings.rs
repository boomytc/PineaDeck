//! 插件配置持久化与 Schema 默认值合并/类型校验。
//!
//! 每个插件的配置独立存储在 `<data_dir>/plugin_settings/<plugin_id>.json`，
//! 通过临时文件 + 原子重命名写盘，避免断电或并发写入导致 JSON 损坏。

use std::fs;
use std::io::Write;
use std::path::{Path, PathBuf};

use pinea_protocol::{validate_identifier, SettingFieldSchema, SettingFieldType};
use serde_json::{Map, Value};

use crate::error::{PluginHostError, PluginHostResult};

/// 插件设置文件存储目录名（位于 `AppPaths.data_dir` 下）。
pub const PLUGIN_SETTINGS_DIR_NAME: &str = "plugin_settings";

/// 计算指定插件的配置文件路径（校验 `plugin_id` 防止路径穿越）。
pub fn plugin_settings_path(data_dir: &Path, plugin_id: &str) -> PluginHostResult<PathBuf> {
    validate_identifier("plugin.id", plugin_id)?;
    Ok(data_dir
        .join(PLUGIN_SETTINGS_DIR_NAME)
        .join(format!("{plugin_id}.json")))
}

/// 根据 `settings_schema` 构建默认值对象。
pub fn default_settings_from_schema(schema: &[SettingFieldSchema]) -> Map<String, Value> {
    let mut defaults = Map::new();
    for field in schema {
        let value = if field.default.is_null() {
            fallback_default_for_type(field.field_type)
        } else {
            field.default.clone()
        };
        defaults.insert(field.key.clone(), value);
    }
    defaults
}

/// 读取插件配置并与 `settings_schema` 默认值合并。
pub fn load_plugin_settings(
    data_dir: &Path,
    plugin_id: &str,
    schema: &[SettingFieldSchema],
) -> PluginHostResult<Value> {
    let path = plugin_settings_path(data_dir, plugin_id)?;
    let mut merged = default_settings_from_schema(schema);

    if path.is_file() {
        let content = fs::read_to_string(&path).map_err(|source| PluginHostError::Io {
            path: path.clone(),
            source,
        })?;
        let parsed: Value = serde_json::from_str(&content)?;
        if let Value::Object(stored) = parsed {
            for (k, v) in stored {
                merged.insert(k, v);
            }
        }
    }

    Ok(Value::Object(merged))
}

/// 校验并原子保存插件配置（合并已有配置与默认值后全量落盘，返回最终生效配置）。
pub fn save_plugin_settings(
    data_dir: &Path,
    plugin_id: &str,
    schema: &[SettingFieldSchema],
    patch: &Value,
) -> PluginHostResult<Value> {
    let patch_obj = patch.as_object().ok_or_else(|| {
        PluginHostError::InvalidSettings("插件配置必须为 JSON 对象".to_string())
    })?;

    let path = plugin_settings_path(data_dir, plugin_id)?;
    let _lock = lock_settings_file(&path)?;
    let mut current = match load_plugin_settings(data_dir, plugin_id, schema)? {
        Value::Object(map) => map,
        _ => Map::new(),
    };

    for (k, v) in patch_obj {
        current.insert(k.clone(), v.clone());
    }

    validate_settings_against_schema(&current, schema)?;

    let normalized = Value::Object(current);
    let bytes = serde_json::to_vec_pretty(&normalized)?;
    atomic_write_bytes(&path, &bytes)?;

    Ok(normalized)
}

/// 按 `settings_schema` 严格校验配置项类型、数值边界与枚举选项。
pub fn validate_settings_against_schema(
    values: &Map<String, Value>,
    schema: &[SettingFieldSchema],
) -> PluginHostResult<()> {
    for field in schema {
        let Some(val) = values.get(&field.key) else {
            continue;
        };

        match field.field_type {
            SettingFieldType::String => {
                if !val.is_string() {
                    return Err(PluginHostError::InvalidSettings(format!(
                        "配置项 {} 必须为字符串类型",
                        field.key
                    )));
                }
            }
            SettingFieldType::Number => {
                let Some(num) = val.as_f64() else {
                    return Err(PluginHostError::InvalidSettings(format!(
                        "配置项 {} 必须为数字类型",
                        field.key
                    )));
                };
                if !num.is_finite() {
                    return Err(PluginHostError::InvalidSettings(format!(
                        "配置项 {} 不能为 NaN 或无穷大",
                        field.key
                    )));
                }
                check_numeric_bounds(&field.key, num, field.min, field.max)?;
            }
            SettingFieldType::Integer => {
                let int_val = val.as_i64().or_else(|| {
                    val.as_f64()
                        .filter(|f| f.is_finite() && f.fract() == 0.0)
                        .map(|f| f as i64)
                });
                let Some(num) = int_val else {
                    return Err(PluginHostError::InvalidSettings(format!(
                        "配置项 {} 必须为整数类型",
                        field.key
                    )));
                };
                check_numeric_bounds(&field.key, num as f64, field.min, field.max)?;
            }
            SettingFieldType::Boolean => {
                if !val.is_boolean() {
                    return Err(PluginHostError::InvalidSettings(format!(
                        "配置项 {} 必须为布尔类型",
                        field.key
                    )));
                }
            }
            SettingFieldType::StringList => {
                let Some(arr) = val.as_array() else {
                    return Err(PluginHostError::InvalidSettings(format!(
                        "配置项 {} 必须为字符串数组",
                        field.key
                    )));
                };
                if !arr.iter().all(Value::is_string) {
                    return Err(PluginHostError::InvalidSettings(format!(
                        "配置项 {} 数组元素必须全部为字符串",
                        field.key
                    )));
                }
            }
            SettingFieldType::Select => {
                let Some(selected) = val.as_str() else {
                    return Err(PluginHostError::InvalidSettings(format!(
                        "配置项 {} 必须为字符串选项",
                        field.key
                    )));
                };
                if !field.options.is_empty()
                    && !field.options.iter().any(|opt| opt.value == selected)
                {
                    return Err(PluginHostError::InvalidSettings(format!(
                        "配置项 {} 的值 {:?} 不在允许的选项范围内",
                        field.key, selected
                    )));
                }
            }
        }
    }

    Ok(())
}

fn check_numeric_bounds(
    key: &str,
    value: f64,
    min: Option<f64>,
    max: Option<f64>,
) -> PluginHostResult<()> {
    if let Some(min_v) = min {
        if value < min_v {
            return Err(PluginHostError::InvalidSettings(format!(
                "配置项 {key} 不能小于 {min_v}（当前值 {value}）"
            )));
        }
    }
    if let Some(max_v) = max {
        if value > max_v {
            return Err(PluginHostError::InvalidSettings(format!(
                "配置项 {key} 不能大于 {max_v}（当前值 {value}）"
            )));
        }
    }
    Ok(())
}

fn fallback_default_for_type(field_type: SettingFieldType) -> Value {
    match field_type {
        SettingFieldType::String | SettingFieldType::Select => Value::String(String::new()),
        SettingFieldType::Number => Value::from(0.0),
        SettingFieldType::Integer => Value::from(0),
        SettingFieldType::Boolean => Value::Bool(false),
        SettingFieldType::StringList => Value::Array(Vec::new()),
    }
}

/// 锁定稳定的旁路文件，跨进程覆盖读取、合并与原子替换的整个周期。
pub fn lock_settings_file(path: &Path) -> PluginHostResult<fs::File> {
    let lock = path.with_extension("lock");
    let io = |source| PluginHostError::Io {
        path: lock.clone(),
        source,
    };
    if let Some(parent) = lock.parent() {
        fs::create_dir_all(parent).map_err(io)?;
    }
    let file = fs::File::options()
        .read(true)
        .write(true)
        .create(true)
        .truncate(false)
        .open(&lock)
        .map_err(io)?;
    file.lock().map_err(io)?;
    Ok(file)
}

/// 原子写盘工具（同目录临时文件 + flush + sync_all + rename）。
pub fn atomic_write_bytes(path: &Path, bytes: &[u8]) -> PluginHostResult<()> {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).map_err(|source| PluginHostError::Io {
            path: parent.to_path_buf(),
            source,
        })?;
    }

    use std::sync::atomic::{AtomicU64, Ordering};
    static SERIAL: AtomicU64 = AtomicU64::new(0);
    let (tmp, mut file) = loop {
        let name = path.file_name().unwrap_or_default().to_string_lossy();
        let id = SERIAL.fetch_add(1, Ordering::Relaxed);
        let tmp = path.with_file_name(format!(".{name}.{}.{id}.tmp", std::process::id()));
        match fs::File::create_new(&tmp) {
            Ok(file) => break (tmp, file),
            Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => continue,
            Err(source) => return Err(PluginHostError::Io { path: tmp, source }),
        }
    };
    let result = file.write_all(bytes).and_then(|_| file.sync_all());
    drop(file);
    result
        .and_then(|_| fs::rename(&tmp, path))
        .map_err(|source| {
            let _ = fs::remove_file(&tmp);
            PluginHostError::Io {
                path: path.to_owned(),
                source,
            }
        })
}
