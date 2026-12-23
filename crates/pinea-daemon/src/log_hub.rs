//! 统一日志中心：有界内存环形缓冲 + `broadcast` 实时推送 + 轮转文件落盘。

use std::collections::VecDeque;
use std::fs::{self, OpenOptions};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::{Mutex, RwLock};
use std::time::{SystemTime, UNIX_EPOCH};

use pinea_plugin_host::PluginLogSink;
use pinea_protocol::{DaemonEvent, LogEntry, LogLevel};
use tokio::sync::broadcast;

/// 默认内存环形缓冲区容量（条）。
pub const DEFAULT_LOG_RING_CAPACITY: usize = 2_000;

/// 默认单日志文件轮转阈值（5 MiB）。
pub const DEFAULT_LOG_MAX_BYTES: u64 = 5 * 1024 * 1024;

/// 默认保留的历史轮转文件数量。
pub const DEFAULT_LOG_BACKUP_COUNT: usize = 3;

struct RotatingFileWriter {
    log_path: PathBuf,
    max_bytes: u64,
    backup_count: usize,
}

impl RotatingFileWriter {
    fn new(log_path: PathBuf, max_bytes: u64, backup_count: usize) -> Self {
        Self {
            log_path,
            max_bytes: max_bytes.max(1024),
            backup_count: backup_count.max(1),
        }
    }

    fn append_line(&self, line: &str) {
        if let Some(parent) = self.log_path.parent() {
            if fs::create_dir_all(parent).is_err() {
                return;
            }
        }

        if let Ok(meta) = fs::metadata(&self.log_path) {
            if meta.len().saturating_add(line.len() as u64 + 1) >= self.max_bytes {
                self.rotate();
            }
        }

        if let Ok(mut file) = OpenOptions::new()
            .create(true)
            .append(true)
            .open(&self.log_path)
        {
            let _ = writeln!(file, "{line}");
        }
    }

    fn rotate(&self) {
        for idx in (1..=self.backup_count).rev() {
            let src = if idx == 1 {
                self.log_path.clone()
            } else {
                rotated_path(&self.log_path, idx - 1)
            };
            let dst = rotated_path(&self.log_path, idx);
            if src.exists() {
                let _ = fs::rename(&src, &dst);
            }
        }
    }
}

fn rotated_path(base: &Path, index: usize) -> PathBuf {
    let mut name = base
        .file_name()
        .map(|n| n.to_string_lossy().into_owned())
        .unwrap_or_else(|| "daemon.log".to_string());
    name.push('.');
    name.push_str(&index.to_string());
    base.with_file_name(name)
}

/// 统一结构化日志中心（同时服务于 HTTP `/api/logs`、WS `/api/events` 与轮转文件落盘）。
pub struct LogHub {
    capacity: usize,
    ring: RwLock<VecDeque<LogEntry>>,
    log_tx: broadcast::Sender<LogEntry>,
    event_tx: broadcast::Sender<DaemonEvent>,
    file_writer: Mutex<RotatingFileWriter>,
    log_file_path: PathBuf,
}

impl LogHub {
    /// 在 `<logs_dir>/daemon.log` 上初始化日志中心。
    pub fn new(logs_dir: &Path, event_tx: broadcast::Sender<DaemonEvent>) -> Self {
        Self::with_options(
            logs_dir.join("daemon.log"),
            DEFAULT_LOG_RING_CAPACITY,
            DEFAULT_LOG_MAX_BYTES,
            DEFAULT_LOG_BACKUP_COUNT,
            event_tx,
        )
    }

    /// 使用自定义文件路径、环形容量与轮转参数构造日志中心（便于测试轮转逻辑）。
    pub fn with_options(
        log_file_path: PathBuf,
        capacity: usize,
        max_bytes: u64,
        backup_count: usize,
        event_tx: broadcast::Sender<DaemonEvent>,
    ) -> Self {
        let cap = capacity.max(16);
        let (log_tx, _) = broadcast::channel(512);
        Self {
            capacity: cap,
            ring: RwLock::new(VecDeque::with_capacity(cap.min(256))),
            log_tx,
            event_tx,
            file_writer: Mutex::new(RotatingFileWriter::new(
                log_file_path.clone(),
                max_bytes,
                backup_count,
            )),
            log_file_path,
        }
    }

    /// 返回当前主日志文件路径。
    pub fn log_file_path(&self) -> &Path {
        &self.log_file_path
    }

    /// 写入一条结构化日志并广播给所有订阅者及轮转文件。
    pub fn record(
        &self,
        level: LogLevel,
        source: impl Into<String>,
        plugin_id: Option<String>,
        message: impl Into<String>,
    ) -> LogEntry {
        let entry = LogEntry {
            timestamp_ms: now_unix_ms(),
            level,
            source: source.into(),
            plugin_id,
            message: message.into(),
        };

        if let Ok(mut guard) = self.ring.write() {
            if guard.len() >= self.capacity {
                guard.pop_front();
            }
            guard.push_back(entry.clone());
        }

        let formatted = format_log_line(&entry);
        if let Ok(writer) = self.file_writer.lock() {
            writer.append_line(&formatted);
        }

        let _ = self.log_tx.send(entry.clone());
        let _ = self.event_tx.send(DaemonEvent::LogAppended(entry.clone()));
        entry
    }

    /// 便捷记录 `INFO` 级别日志。
    pub fn info(&self, source: &str, message: impl Into<String>) {
        self.record(LogLevel::Info, source, None, message);
    }

    /// 便捷记录 `WARN` 级别日志。
    pub fn warn(&self, source: &str, message: impl Into<String>) {
        self.record(LogLevel::Warn, source, None, message);
    }

    /// 便捷记录 `ERROR` 级别日志。
    pub fn error(&self, source: &str, message: impl Into<String>) {
        self.record(LogLevel::Error, source, None, message);
    }

    /// 读取最近 `limit` 条日志（按时间升序返回）。
    pub fn recent(&self, limit: usize) -> Vec<LogEntry> {
        let clamped = limit.clamp(1, self.capacity);
        let Ok(guard) = self.ring.read() else {
            return Vec::new();
        };
        let skip = guard.len().saturating_sub(clamped);
        guard.iter().skip(skip).cloned().collect()
    }

    /// 订阅实时日志推送流。
    pub fn subscribe(&self) -> broadcast::Receiver<LogEntry> {
        self.log_tx.subscribe()
    }
}

impl PluginLogSink for LogHub {
    fn emit(&self, level: LogLevel, source: &str, plugin_id: Option<&str>, message: String) {
        self.record(level, source, plugin_id.map(str::to_string), message);
    }
}

fn format_log_line(entry: &LogEntry) -> String {
    let level = match entry.level {
        LogLevel::Trace => "TRACE",
        LogLevel::Debug => "DEBUG",
        LogLevel::Info => "INFO",
        LogLevel::Warn => "WARN",
        LogLevel::Error => "ERROR",
    };
    match &entry.plugin_id {
        Some(pid) => format!(
            "[{}] [{}] [{}:{}] {}",
            entry.timestamp_ms, level, entry.source, pid, entry.message
        ),
        None => format!(
            "[{}] [{}] [{}] {}",
            entry.timestamp_ms, level, entry.source, entry.message
        ),
    }
}

fn now_unix_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}
