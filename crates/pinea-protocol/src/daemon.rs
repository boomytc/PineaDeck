use serde::{Deserialize, Serialize};

use crate::device::BoardConnectionSummary;
use crate::plugin::{PluginHealth, PluginLifecycleState};

/// 守护进程核心状态机。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum DaemonState {
    /// 已停止。
    #[default]
    Stopped,
    /// 正在启动初始化。
    Starting,
    /// 正常运行中。
    Running,
    /// 部分能力降级运行（如设备断连或某插件异常）。
    Degraded,
    /// 正在执行优雅停止回收。
    Stopping,
}

/// 守护进程快照中的插件精简摘要。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct PluginSummary {
    /// 插件 ID。
    pub id: String,
    /// 插件显示名。
    pub name: String,
    /// 生命周期状态。
    pub lifecycle_state: PluginLifecycleState,
    /// 健康状态。
    pub health: PluginHealth,
}

/// 守护进程当前运行态完整快照。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct DaemonStatusSnapshot {
    /// 当前状态机状态。
    pub state: DaemonState,
    /// 守护进程 PID。
    pub pid: u32,
    /// PineaDeck 版本号。
    pub version: String,
    /// HTTP 服务监听端口。
    pub http_port: u16,
    /// 启动时间戳（毫秒，兼容字段名 `started_at` 反序列化）。
    #[serde(alias = "started_at")]
    pub started_at_ms: Option<u64>,
    /// 板端连接状态摘要。
    pub board: BoardConnectionSummary,
    /// 当前运行或已加载插件摘要列表。
    pub running_plugins: Vec<PluginSummary>,
    /// 降级原因说明（仅在 `Degraded` 状态有值）。
    #[serde(default)]
    pub degraded_reason: Option<String>,
}
