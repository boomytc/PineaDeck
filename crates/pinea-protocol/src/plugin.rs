use std::collections::{BTreeMap, HashSet};

use serde::{Deserialize, Serialize};

use crate::error::ProtocolError;

const DEFAULT_STOP_TIMEOUT_MS: u64 = 5_000;
const MAX_IDENTIFIER_LEN: usize = 64;

/// 校验插件 ID / 应用 ID 格式（禁止首尾空白与换行，仅允许字母、数字、下划线与连字符，首字符必须为字母或数字）。
pub fn validate_identifier(field: &'static str, raw: &str) -> Result<(), ProtocolError> {
    if raw.is_empty() || raw.len() > MAX_IDENTIFIER_LEN {
        return Err(ProtocolError::InvalidIdentifier {
            field,
            value: raw.to_string(),
        });
    }
    let mut chars = raw.chars();
    let first_ok = chars
        .next()
        .is_some_and(|ch| ch.is_ascii_alphanumeric());
    let rest_ok = chars.all(|ch| ch.is_ascii_alphanumeric() || ch == '_' || ch == '-');
    if !first_ok || !rest_ok {
        return Err(ProtocolError::InvalidIdentifier {
            field,
            value: raw.to_string(),
        });
    }
    Ok(())
}

/// 插件设置项字段类型。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SettingFieldType {
    String,
    Number,
    Integer,
    Boolean,
    StringList,
    Select,
}

/// 下拉选项定义。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SettingSelectOption {
    /// 显示标签。
    pub label: String,
    /// 选项值。
    pub value: String,
}

/// 插件设置项 Schema 描述。
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct SettingFieldSchema {
    /// 设置键名。
    pub key: String,
    /// 界面显示标签。
    pub label: String,
    /// 字段类型。
    #[serde(rename = "type")]
    pub field_type: SettingFieldType,
    /// 默认值。
    #[serde(default)]
    pub default: serde_json::Value,
    /// 字段说明。
    #[serde(default)]
    pub description: String,
    /// 输入占位提示。
    #[serde(default)]
    pub placeholder: String,
    /// 数值最小值。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub min: Option<f64>,
    /// 数值最大值。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub max: Option<f64>,
    /// 数值步进。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub step: Option<f64>,
    /// 可选下拉项列表。
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub options: Vec<SettingSelectOption>,
}

/// Board 切面声明：板端 MaixApp 源码目录与部署策略。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct BoardAspectManifest {
    /// 板端应用源码相对目录（如 `"board"`）。
    pub dir: String,
    /// 部署到板端的 MaixApp ID。
    pub app_id: String,
    /// 部署时是否自动内联 `board_sdk/pinea_board/`。
    #[serde(default = "default_true")]
    pub bundle_sdk: bool,
    /// 平滑升级时需要自动替换移除的旧版板端 App ID 列表。
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub replaces: Vec<String>,
}

/// Service 切面声明：内置主机服务或外部进程托管服务。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum ServiceAspectManifest {
    /// 由 Rust Core 内置承载的服务能力（如 `sys_monitor` 遥测）。
    Builtin {
        /// 内置服务类型标识。
        kind: String,
        /// 面向 USB/LAN 开放的只读端点路径（如 `/api/plugins/sys_monitor/telemetry`）。
        #[serde(default, skip_serializing_if = "Option::is_none")]
        endpoint_path: Option<String>,
        /// 部署或端点变更时是否自动将主机端点写入板端。
        #[serde(default = "default_true")]
        auto_sync_endpoint: bool,
    },
    /// 由插件宿主拉起并监控的外部进程服务。
    ExternalProcess {
        /// 启动命令及参数。
        command: Vec<String>,
        /// 可选工作目录（相对于插件根目录或绝对路径）。
        #[serde(default, skip_serializing_if = "Option::is_none")]
        cwd: Option<String>,
        /// 注入进程的额外环境变量。
        #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
        env: BTreeMap<String, String>,
        /// 健康检查 URL。
        #[serde(default, skip_serializing_if = "Option::is_none")]
        health_url: Option<String>,
        /// 外部进程自带的 Web UI 地址。
        #[serde(default, skip_serializing_if = "Option::is_none")]
        web_url: Option<String>,
        /// 优雅停止超时（毫秒）。
        #[serde(default = "default_stop_timeout_ms")]
        stop_timeout_ms: u64,
        /// 守护进程启动时是否自动拉起。
        #[serde(default)]
        auto_start: bool,
    },
}

/// UI 切面中声明的独立页面贡献元信息。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct PluginPageDeclaration {
    /// 页面 ID（插件内唯一）。
    pub id: String,
    /// 侧边栏展示标题。
    pub title: String,
    /// 可选图标名。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub icon: Option<String>,
    /// 排序权重（数值越小越靠前）。
    #[serde(default)]
    pub order: i32,
}

/// UI 切面声明：动态 ESM 模块入口、页面声明、配置表单与外部 Web 面板。
#[derive(Debug, Clone, PartialEq, Default, Serialize, Deserialize)]
pub struct UiAspectManifest {
    /// 动态 ESM 入口相对路径（如 `"ui/dist/index.js"`）。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub entry: Option<String>,
    /// 声明贡献的页面列表。
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub declared_pages: Vec<PluginPageDeclaration>,
    /// 插件设置表单 Schema。
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub settings_schema: Vec<SettingFieldSchema>,
    /// 可选外部 Web 面板地址。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub external_web_url: Option<String>,
}

/// 反序列化中间表示：支持三切面格式并允许顶层 `settings_schema` 自动归入 `ui` 切面。
#[derive(Debug, Clone, Deserialize)]
struct RawPluginManifest {
    id: String,
    name: String,
    version: String,
    #[serde(default)]
    author: String,
    #[serde(default)]
    description: String,
    #[serde(default)]
    board: Option<BoardAspectManifest>,
    #[serde(default)]
    service: Option<ServiceAspectManifest>,
    #[serde(default)]
    ui: Option<UiAspectManifest>,
    #[serde(default)]
    settings_schema: Vec<SettingFieldSchema>,
}

/// Pi 式三切面插件清单契约（`board` / `service` / `ui`）。
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(try_from = "RawPluginManifest")]
pub struct PluginManifest {
    /// 插件唯一 ID。
    pub id: String,
    /// 插件显示名。
    pub name: String,
    /// 插件版本号。
    pub version: String,
    /// 作者。
    #[serde(default)]
    pub author: String,
    /// 插件描述。
    #[serde(default)]
    pub description: String,
    /// 可选板端 MaixApp 切面。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub board: Option<BoardAspectManifest>,
    /// 可选主机服务切面（内置或外部进程）。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub service: Option<ServiceAspectManifest>,
    /// 可选前端 UI 切面。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ui: Option<UiAspectManifest>,
}

impl TryFrom<RawPluginManifest> for PluginManifest {
    type Error = ProtocolError;

    fn try_from(raw: RawPluginManifest) -> Result<Self, Self::Error> {
        let ui = match (raw.ui, raw.settings_schema.is_empty()) {
            (Some(mut ui_aspect), false) => {
                if ui_aspect.settings_schema.is_empty() {
                    ui_aspect.settings_schema = raw.settings_schema;
                }
                Some(ui_aspect)
            }
            (Some(ui_aspect), true) => Some(ui_aspect),
            (None, false) => Some(UiAspectManifest {
                settings_schema: raw.settings_schema,
                ..UiAspectManifest::default()
            }),
            (None, true) => None,
        };

        let manifest = Self {
            id: raw.id,
            name: raw.name,
            version: raw.version,
            author: raw.author,
            description: raw.description,
            board: raw.board,
            service: raw.service,
            ui,
        };
        manifest.validate()?;
        Ok(manifest)
    }
}

impl PluginManifest {
    /// 从 YAML 文本解析并校验插件清单。
    pub fn from_yaml_str(content: &str) -> Result<Self, ProtocolError> {
        let manifest: Self = serde_yaml::from_str(content)?;
        Ok(manifest)
    }

    /// 从 JSON 文本解析并校验插件清单。
    pub fn from_json_str(content: &str) -> Result<Self, ProtocolError> {
        let manifest: Self = serde_json::from_str(content)?;
        Ok(manifest)
    }

    /// 返回生效的设置项 Schema 切片。
    pub fn effective_settings_schema(&self) -> &[SettingFieldSchema] {
        self.ui
            .as_ref()
            .map(|ui| ui.settings_schema.as_slice())
            .unwrap_or(&[])
    }

    /// 校验插件清单结构与安全约束。
    pub fn validate(&self) -> Result<(), ProtocolError> {
        validate_identifier("plugin.id", &self.id)?;
        if self.name.trim().is_empty() {
            return Err(ProtocolError::InvalidManifest(
                "插件 name 不能为空".to_string(),
            ));
        }
        if self.version.trim().is_empty() {
            return Err(ProtocolError::InvalidManifest(
                "插件 version 不能为空".to_string(),
            ));
        }

        if let Some(board) = &self.board {
            if board.dir.trim().is_empty() {
                return Err(ProtocolError::InvalidManifest(
                    "board.dir 不能为空".to_string(),
                ));
            }
            validate_identifier("board.app_id", &board.app_id)?;
            for old_id in &board.replaces {
                validate_identifier("board.replaces", old_id)?;
            }
        }

        if let Some(service) = &self.service {
            match service {
                ServiceAspectManifest::Builtin { kind, .. } => {
                    validate_identifier("service.kind", kind)?;
                }
                ServiceAspectManifest::ExternalProcess {
                    command,
                    stop_timeout_ms,
                    ..
                } => {
                    if command.is_empty() || command[0].trim().is_empty() {
                        return Err(ProtocolError::InvalidManifest(
                            "external_process.command 不能为空".to_string(),
                        ));
                    }
                    if *stop_timeout_ms == 0 {
                        return Err(ProtocolError::InvalidManifest(
                            "external_process.stop_timeout_ms 必须大于 0".to_string(),
                        ));
                    }
                }
            }
        }

        if let Some(ui) = &self.ui {
            let mut page_ids = HashSet::new();
            for page in &ui.declared_pages {
                validate_identifier("ui.declared_pages.id", &page.id)?;
                if !page_ids.insert(page.id.as_str()) {
                    return Err(ProtocolError::InvalidManifest(format!(
                        "UI 页面 ID 重复: {}",
                        page.id
                    )));
                }
            }
            let mut setting_keys = HashSet::new();
            for field in &ui.settings_schema {
                if field.key.trim().is_empty() {
                    return Err(ProtocolError::InvalidManifest(
                        "settings_schema 字段 key 不能为空".to_string(),
                    ));
                }
                if !setting_keys.insert(field.key.as_str()) {
                    return Err(ProtocolError::InvalidManifest(format!(
                        "settings_schema 字段 key 重复: {}",
                        field.key
                    )));
                }
            }
        }

        Ok(())
    }
}

/// 插件来源类型。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum PluginSource {
    /// 仓库内置插件。
    Builtin,
    /// 外部目录或独立仓库插件。
    External,
}

/// 插件运行生命周期状态。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum PluginLifecycleState {
    /// 已禁用。
    Disabled,
    /// 已停止。
    #[default]
    Stopped,
    /// 启动中。
    Starting,
    /// 运行中。
    Running,
    /// 降级运行。
    Degraded,
    /// 停止中。
    Stopping,
    /// 异常失败。
    Error,
}

/// 插件健康度状态。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum PluginHealth {
    /// 尚未探测或无服务切面。
    #[default]
    Unknown,
    /// 健康。
    Healthy,
    /// 降级。
    Degraded,
    /// 不健康。
    Unhealthy,
}

/// 插件运行态完整视图。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct PluginRuntimeInfo {
    /// 插件 ID。
    pub id: String,
    /// 插件名称。
    pub name: String,
    /// 插件版本。
    pub version: String,
    /// 插件来源。
    pub source: PluginSource,
    /// 是否启用。
    pub enabled: bool,
    /// 当前生命周期状态。
    pub lifecycle_state: PluginLifecycleState,
    /// 当前健康状态。
    pub health: PluginHealth,
    /// 板端对应 MaixApp 是否已安装。
    pub board_installed: bool,
    /// 动态 ESM 前端资产回环 URL（仅存在 UI 切面入口时有值）。
    #[serde(default)]
    pub ui_bundle_url: Option<String>,
    /// 可选外部 Web 面板地址。
    #[serde(default)]
    pub external_web_url: Option<String>,
    /// 最近一次错误说明。
    #[serde(default)]
    pub last_error: Option<String>,
}

fn default_true() -> bool {
    true
}

fn default_stop_timeout_ms() -> u64 {
    DEFAULT_STOP_TIMEOUT_MS
}
