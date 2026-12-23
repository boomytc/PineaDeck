use std::path::PathBuf;

use serde::{Deserialize, Serialize};

/// 跨平台应用标准目录契约（可供 `pinea paths --json` 直接序列化输出）。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct AppPaths {
    /// 配置文件目录（如 `config.yaml`、`config.local.yaml`）。
    pub config_dir: PathBuf,
    /// 持久化应用数据目录（如插件持久化存储、用户安装的插件数据）。
    pub data_dir: PathBuf,
    /// 运行态目录（如守护进程 PID、状态快照等）。
    pub state_dir: PathBuf,
    /// 可随时清理的缓存目录（如板端图标缓存、打包临时缓存）。
    pub cache_dir: PathBuf,
    /// 日志文件目录（macOS 指向 `~/Library/Logs/PineaDeck`，Linux/Windows 位于对应状态或本地数据目录下）。
    pub logs_dir: PathBuf,
}

impl AppPaths {
    /// 返回主配置文件路径。
    pub fn config_file(&self) -> PathBuf {
        self.config_dir.join("config.yaml")
    }

    /// 返回用户本地覆盖配置文件路径。
    pub fn local_config_file(&self) -> PathBuf {
        self.config_dir.join("config.local.yaml")
    }

    /// 返回插件持久化设置目录路径（`<data_dir>/plugin_settings`）。
    pub fn plugin_settings_dir(&self) -> PathBuf {
        self.data_dir.join("plugin_settings")
    }

    /// 返回指定插件的设置文件路径（`<data_dir>/plugin_settings/<plugin_id>.json`）。
    pub fn plugin_settings_file(&self, plugin_id: &str) -> PathBuf {
        self.plugin_settings_dir().join(format!("{plugin_id}.json"))
    }

    /// 返回板端应用图标缓存目录路径（`<cache_dir>/board_icons`）。
    pub fn icon_cache_dir(&self) -> PathBuf {
        self.cache_dir.join("board_icons")
    }

    /// 返回守护进程主日志文件路径（`<logs_dir>/daemon.log`）。
    pub fn daemon_log_file(&self) -> PathBuf {
        self.logs_dir.join("daemon.log")
    }
}
