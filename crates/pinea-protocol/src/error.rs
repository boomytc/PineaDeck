use thiserror::Error;

/// 协议契约解析与校验错误。
#[derive(Debug, Error)]
pub enum ProtocolError {
    /// YAML 解析失败。
    #[error("YAML 解析失败: {0}")]
    YamlParse(#[from] serde_yaml::Error),

    /// JSON 解析失败。
    #[error("JSON 解析失败: {0}")]
    JsonParse(#[from] serde_json::Error),

    /// 标识符格式不合法（防止路径穿越或命令注入）。
    #[error("非法标识符（{field}）: {value:?}")]
    InvalidIdentifier { field: &'static str, value: String },

    /// 插件 Manifest 校验失败。
    #[error("插件清单校验失败: {0}")]
    InvalidManifest(String),

    /// 配置项校验失败。
    #[error("配置校验失败: {0}")]
    InvalidConfig(String),
}
