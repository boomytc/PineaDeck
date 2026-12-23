//! PineaDeck 跨平台 OS 标准目录解析与目录初始化。

use std::fs;
use std::path::PathBuf;

use directories::BaseDirs;
use pinea_protocol::AppPaths;
use thiserror::Error;

/// 应用目录名（macOS / Windows）。
pub const APP_DIR_NAME_TITLE: &str = "PineaDeck";

/// 应用目录名（Linux XDG 规范小写连字符风格）。
pub const APP_DIR_NAME_XDG: &str = "pinea-deck";

/// 统一根覆盖环境变量（设置后所有目录默认收敛到该目录下，便于测试与便携部署）。
pub const ENV_HOME: &str = "PINEA_DECK_HOME";
/// 配置目录覆盖环境变量。
pub const ENV_CONFIG_DIR: &str = "PINEA_DECK_CONFIG_DIR";
/// 数据目录覆盖环境变量。
pub const ENV_DATA_DIR: &str = "PINEA_DECK_DATA_DIR";
/// 状态目录覆盖环境变量。
pub const ENV_STATE_DIR: &str = "PINEA_DECK_STATE_DIR";
/// 缓存目录覆盖环境变量。
pub const ENV_CACHE_DIR: &str = "PINEA_DECK_CACHE_DIR";
/// 日志目录覆盖环境变量。
pub const ENV_LOGS_DIR: &str = "PINEA_DECK_LOGS_DIR";

/// 目录解析与创建错误。
#[derive(Debug, Error)]
pub enum PathsError {
    /// 无法从操作系统获取用户基准目录。
    #[error("无法解析当前用户主目录或系统标准目录")]
    HomeUnavailable,

    /// 创建目录失败。
    #[error("创建目录失败 ({path}): {source}")]
    CreateDir {
        path: PathBuf,
        #[source]
        source: std::io::Error,
    },
}

/// 目标操作系统目录布局类型。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Platform {
    MacOs,
    Linux,
    Windows,
}

impl Platform {
    /// 返回当前编译目标对应的平台。
    pub fn current() -> Self {
        #[cfg(target_os = "macos")]
        {
            Self::MacOs
        }
        #[cfg(target_os = "windows")]
        {
            Self::Windows
        }
        #[cfg(not(any(target_os = "macos", target_os = "windows")))]
        {
            Self::Linux
        }
    }
}

/// 操作系统提供的基础目录快照（与平台解耦，便于跨平台单测覆盖）。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PlatformBaseDirs {
    pub home_dir: PathBuf,
    pub config_dir: PathBuf,
    pub data_dir: PathBuf,
    pub data_local_dir: PathBuf,
    pub state_dir: Option<PathBuf>,
    pub cache_dir: PathBuf,
}

impl PlatformBaseDirs {
    /// 从当前宿主机操作系统获取基准目录。
    pub fn detect() -> Result<Self, PathsError> {
        let base = BaseDirs::new().ok_or(PathsError::HomeUnavailable)?;
        Ok(Self {
            home_dir: base.home_dir().to_path_buf(),
            config_dir: base.config_dir().to_path_buf(),
            data_dir: base.data_dir().to_path_buf(),
            data_local_dir: base.data_local_dir().to_path_buf(),
            state_dir: base.state_dir().map(PathBuf::from),
            cache_dir: base.cache_dir().to_path_buf(),
        })
    }
}

/// 环境变量覆盖参数集合。
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct PathEnvOverrides {
    pub home: Option<PathBuf>,
    pub config_dir: Option<PathBuf>,
    pub data_dir: Option<PathBuf>,
    pub state_dir: Option<PathBuf>,
    pub cache_dir: Option<PathBuf>,
    pub logs_dir: Option<PathBuf>,
}

impl PathEnvOverrides {
    /// 通过自定义读取函数提取非空路径覆盖项。
    pub fn from_lookup<F>(lookup: F) -> Self
    where
        F: Fn(&str) -> Option<String>,
    {
        let read_path = |key: &str| -> Option<PathBuf> {
            lookup(key)
                .map(|raw| raw.trim().to_string())
                .filter(|cleaned| !cleaned.is_empty())
                .map(PathBuf::from)
        };

        Self {
            home: read_path(ENV_HOME),
            config_dir: read_path(ENV_CONFIG_DIR),
            data_dir: read_path(ENV_DATA_DIR),
            state_dir: read_path(ENV_STATE_DIR),
            cache_dir: read_path(ENV_CACHE_DIR),
            logs_dir: read_path(ENV_LOGS_DIR),
        }
    }
}

/// 解析当前宿主机的跨平台标准应用目录（自动读取进程环境变量覆盖）。
pub fn resolve_paths() -> Result<AppPaths, PathsError> {
    resolve_paths_with_env(|key| std::env::var(key).ok())
}

/// 使用自定义环境变量查找器解析当前平台的应用目录（无全局状态污染，便于并发单测）。
pub fn resolve_paths_with_env<F>(lookup: F) -> Result<AppPaths, PathsError>
where
    F: Fn(&str) -> Option<String>,
{
    let overrides = PathEnvOverrides::from_lookup(lookup);

    // 若全部目录均已通过 PINEA_DECK_HOME 或分项覆盖显式指定，则无需依赖系统 BaseDirs。
    if let Some(home) = &overrides.home {
        let home_paths = paths_from_home(home);
        return Ok(apply_granular_overrides(home_paths, &overrides));
    }

    if let (Some(config_dir), Some(data_dir), Some(state_dir), Some(cache_dir), Some(logs_dir)) = (
        overrides.config_dir.clone(),
        overrides.data_dir.clone(),
        overrides.state_dir.clone(),
        overrides.cache_dir.clone(),
        overrides.logs_dir.clone(),
    ) {
        return Ok(AppPaths {
            config_dir,
            data_dir,
            state_dir,
            cache_dir,
            logs_dir,
        });
    }

    let base_dirs = PlatformBaseDirs::detect()?;
    Ok(resolve_paths_for_platform(
        Platform::current(),
        &base_dirs,
        &overrides,
    ))
}

/// 按指定目标平台、基准目录与覆盖配置纯函数计算标准应用目录。
pub fn resolve_paths_for_platform(
    platform: Platform,
    base: &PlatformBaseDirs,
    overrides: &PathEnvOverrides,
) -> AppPaths {
    let defaults = if let Some(home) = &overrides.home {
        paths_from_home(home)
    } else {
        match platform {
            Platform::MacOs => {
                let app_support = base.data_dir.join(APP_DIR_NAME_TITLE);
                AppPaths {
                    config_dir: app_support.clone(),
                    data_dir: app_support.join("data"),
                    state_dir: app_support.join("state"),
                    cache_dir: base.cache_dir.join(APP_DIR_NAME_TITLE),
                    logs_dir: base
                        .home_dir
                        .join("Library")
                        .join("Logs")
                        .join(APP_DIR_NAME_TITLE),
                }
            }
            Platform::Linux => {
                let state_dir = base
                    .state_dir
                    .clone()
                    .unwrap_or_else(|| base.home_dir.join(".local").join("state"))
                    .join(APP_DIR_NAME_XDG);
                AppPaths {
                    config_dir: base.config_dir.join(APP_DIR_NAME_XDG),
                    data_dir: base.data_dir.join(APP_DIR_NAME_XDG),
                    logs_dir: state_dir.join("logs"),
                    state_dir,
                    cache_dir: base.cache_dir.join(APP_DIR_NAME_XDG),
                }
            }
            Platform::Windows => {
                let local_root = base.data_local_dir.join(APP_DIR_NAME_TITLE);
                AppPaths {
                    config_dir: base.config_dir.join(APP_DIR_NAME_TITLE),
                    data_dir: local_root.join("data"),
                    state_dir: local_root.join("state"),
                    cache_dir: local_root.join("cache"),
                    logs_dir: local_root.join("logs"),
                }
            }
        }
    };

    apply_granular_overrides(defaults, overrides)
}

/// 确保 `AppPaths` 中的所有标准目录均已存在（递归创建）。
pub fn ensure_dirs(paths: &AppPaths) -> Result<(), PathsError> {
    for dir in [
        &paths.config_dir,
        &paths.data_dir,
        &paths.state_dir,
        &paths.cache_dir,
        &paths.logs_dir,
    ] {
        fs::create_dir_all(dir).map_err(|source| PathsError::CreateDir {
            path: dir.clone(),
            source,
        })?;
    }
    Ok(())
}

fn paths_from_home(home: &std::path::Path) -> AppPaths {
    AppPaths {
        config_dir: home.join("config"),
        data_dir: home.join("data"),
        state_dir: home.join("state"),
        cache_dir: home.join("cache"),
        logs_dir: home.join("logs"),
    }
}

fn apply_granular_overrides(mut paths: AppPaths, overrides: &PathEnvOverrides) -> AppPaths {
    if let Some(config_dir) = &overrides.config_dir {
        paths.config_dir = config_dir.clone();
    }
    if let Some(data_dir) = &overrides.data_dir {
        paths.data_dir = data_dir.clone();
    }
    if let Some(state_dir) = &overrides.state_dir {
        paths.state_dir = state_dir.clone();
    }
    if let Some(cache_dir) = &overrides.cache_dir {
        paths.cache_dir = cache_dir.clone();
    }
    if let Some(logs_dir) = &overrides.logs_dir {
        paths.logs_dir = logs_dir.clone();
    }
    paths
}
