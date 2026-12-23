//! 插件宿主错误类型定义。

use std::path::PathBuf;

use thiserror::Error;

/// `pinea-plugin-host` 统一错误类型。
#[derive(Debug, Error)]
pub enum PluginHostError {
    /// 协议契约校验失败。
    #[error("插件清单协议校验失败: {0}")]
    Protocol(#[from] pinea_protocol::ProtocolError),

    /// 未找到目标插件或资源。
    #[error("未找到目标插件或资源: {0}")]
    NotFound(String),

    /// 插件配置项校验失败。
    #[error("插件配置校验失败: {0}")]
    InvalidSettings(String),

    /// 插件当前状态或能力不支持此操作。
    #[error("插件操作被拒绝: {0}")]
    InvalidOperation(String),

    /// 检测到非法路径穿越或越界符号链接。
    #[error("拒绝非法路径穿越访问: {0}")]
    PathTraversal(String),

    /// 外部进程生命周期控制失败。
    #[error("外部进程插件控制失败 ({plugin_id}): {detail}")]
    Process { plugin_id: String, detail: String },

    /// 文件系统 IO 失败。
    #[error("插件文件读写失败 ({path}): {source}")]
    Io {
        path: PathBuf,
        #[source]
        source: std::io::Error,
    },

    /// JSON 序列化或解析失败。
    #[error("插件配置 JSON 处理失败: {0}")]
    Json(#[from] serde_json::Error),
}

/// 插件宿主统一结果类型。
pub type PluginHostResult<T> = Result<T, PluginHostError>;
