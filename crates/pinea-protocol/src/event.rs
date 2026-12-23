use serde::{Deserialize, Serialize};

use crate::daemon::DaemonStatusSnapshot;
use crate::device::{BoardConnectionSummary, MirrorStatus};
use crate::plugin::PluginRuntimeInfo;

/// 统一结构化日志级别。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum LogLevel {
    Trace,
    Debug,
    Info,
    Warn,
    Error,
}

/// 统一结构化日志条目（供实时日志流、前端诊断面板与落盘记录共用）。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct LogEntry {
    /// Unix 毫秒时间戳。
    pub timestamp_ms: u64,
    /// 日志级别。
    pub level: LogLevel,
    /// 来源模块（如 `"daemon"`、`"device"`、`"mirror"`、`"plugin"`）。
    pub source: String,
    /// 关联插件 ID（非插件日志为 `None`）。
    #[serde(default)]
    pub plugin_id: Option<String>,
    /// 日志正文。
    pub message: String,
}

/// 守护进程对外统一推送事件枚举（Tauri Event / WebSocket / SSE 复用同一契约）。
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "type", content = "payload", rename_all = "snake_case")]
pub enum DaemonEvent {
    /// 守护进程整体状态快照变更。
    DaemonStateChanged(DaemonStatusSnapshot),
    /// 板端设备连接状态变更。
    DeviceStatusChanged(BoardConnectionSummary),
    /// 单个插件运行态变更。
    PluginStateChanged(PluginRuntimeInfo),
    /// 新增一条结构化日志。
    LogAppended(LogEntry),
    /// 投屏会话状态变更。
    MirrorStateChanged(MirrorStatus),
}
