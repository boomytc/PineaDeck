//! 设备层统一错误定义。

use thiserror::Error;

/// `pinea-device` 统一错误类型。
#[derive(Debug, Error)]
pub enum DeviceError {
    /// 参数校验失败（如非法应用 ID、非法主机地址或非法配置）。
    #[error("参数不合法: {0}")]
    InvalidArgument(String),

    /// 协议契约校验失败。
    #[error("协议校验失败: {0}")]
    Protocol(#[from] pinea_protocol::ProtocolError),

    /// SSH 连接、网络不可达或主机探测失败。
    #[error("无法连接松果 CAM 设备: {0}")]
    Connection(String),

    /// SSH 认证失败（绝不包含明文密码）。
    #[error("SSH 认证失败: {0}")]
    Auth(String),

    /// 远端命令返回非零退出码。
    #[error("板端命令执行失败 ({host}, exit={exit_code}): {stderr}")]
    CommandFailed {
        host: String,
        exit_code: i32,
        stderr: String,
    },

    /// 操作执行超时。
    #[error("设备操作超时（{operation}，超时 {timeout_ms} ms）")]
    Timeout { operation: String, timeout_ms: u64 },

    /// 硬拒绝卸载受保护或预装系统应用。
    #[error("受保护或预装应用禁止卸载 ({app_id}): {reason}")]
    ProtectedApp { app_id: String, reason: String },

    /// 目标应用、文件、密钥或图标不存在。
    #[error("未找到目标资源: {0}")]
    NotFound(String),

    /// 检测到路径穿越或危险符号链接。
    #[error("检测到非法路径穿越: {0}")]
    PathTraversal(String),

    /// MaixApp 打包或归档解析失败。
    #[error("应用打包或归档处理失败: {0}")]
    Package(String),

    /// 凭据或系统钥匙串操作失败。
    #[error("凭据处理失败: {0}")]
    Credential(String),

    /// 投屏协议解析或会话控制失败。
    #[error("实时投屏异常: {0}")]
    Mirror(String),

    /// 本地文件系统 IO 错误。
    #[error("本地文件读写失败: {0}")]
    Io(#[from] std::io::Error),

    /// JSON 序列化或解析失败。
    #[error("JSON 解析或序列化失败: {0}")]
    Json(#[from] serde_json::Error),
}

/// 设备层统一结果类型。
pub type DeviceResult<T> = Result<T, DeviceError>;
