//! 守护进程统一错误定义。

use std::path::PathBuf;

use thiserror::Error;

/// `pinea-daemon` 统一错误类型。
#[derive(Debug, Error)]
pub enum DaemonError {
    /// 目录解析或初始化失败。
    #[error("应用标准目录初始化失败: {0}")]
    Paths(#[from] pinea_paths::PathsError),

    /// 协议契约解析或校验失败。
    #[error("协议校验失败: {0}")]
    Protocol(#[from] pinea_protocol::ProtocolError),

    /// 设备层通信或操作失败。
    #[error("设备操作失败: {0}")]
    Device(#[from] pinea_device::DeviceError),

    /// 插件宿主操作失败。
    #[error("插件宿主异常: {0}")]
    PluginHost(#[from] pinea_plugin_host::error::PluginHostError),

    /// 配置或请求参数不合法。
    #[error("参数不合法: {0}")]
    InvalidArgument(String),

    /// 运行态状态机拒绝操作。
    #[error("守护进程状态冲突: {0}")]
    InvalidState(String),

    /// 文件读写失败。
    #[error("文件读写失败 ({path}): {source}")]
    Io {
        path: PathBuf,
        #[source]
        source: std::io::Error,
    },

    /// YAML 序列化或反序列化失败。
    #[error("YAML 处理失败: {0}")]
    Yaml(#[from] serde_yaml::Error),

    /// JSON 序列化或反序列化失败。
    #[error("JSON 处理失败: {0}")]
    Json(#[from] serde_json::Error),

    /// 网络监听或 HTTP 服务异常。
    #[error("HTTP 服务运行异常: {0}")]
    Http(String),
}

/// 守护进程统一结果类型。
pub type DaemonResult<T> = Result<T, DaemonError>;
