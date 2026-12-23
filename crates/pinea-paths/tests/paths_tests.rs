use std::collections::HashMap;
use std::path::PathBuf;

use pinea_paths::{
    ensure_dirs, resolve_paths, resolve_paths_for_platform, resolve_paths_with_env,
    PathEnvOverrides, Platform, PlatformBaseDirs, ENV_CACHE_DIR, ENV_CONFIG_DIR, ENV_DATA_DIR,
    ENV_HOME, ENV_LOGS_DIR, ENV_STATE_DIR,
};
use tempfile::tempdir;

#[test]
fn macos_standard_paths_layout() {
    let base = PlatformBaseDirs {
        home_dir: PathBuf::from("/Users/alice"),
        config_dir: PathBuf::from("/Users/alice/Library/Application Support"),
        data_dir: PathBuf::from("/Users/alice/Library/Application Support"),
        data_local_dir: PathBuf::from("/Users/alice/Library/Application Support"),
        state_dir: None,
        cache_dir: PathBuf::from("/Users/alice/Library/Caches"),
    };

    let paths = resolve_paths_for_platform(Platform::MacOs, &base, &PathEnvOverrides::default());
    assert_eq!(
        paths.config_dir,
        PathBuf::from("/Users/alice/Library/Application Support/PineaDeck")
    );
    assert_eq!(
        paths.data_dir,
        PathBuf::from("/Users/alice/Library/Application Support/PineaDeck/data")
    );
    assert_eq!(
        paths.state_dir,
        PathBuf::from("/Users/alice/Library/Application Support/PineaDeck/state")
    );
    assert_eq!(
        paths.cache_dir,
        PathBuf::from("/Users/alice/Library/Caches/PineaDeck")
    );
    assert_eq!(
        paths.logs_dir,
        PathBuf::from("/Users/alice/Library/Logs/PineaDeck")
    );
}

#[test]
fn linux_xdg_standard_paths_layout() {
    let base = PlatformBaseDirs {
        home_dir: PathBuf::from("/home/bob"),
        config_dir: PathBuf::from("/home/bob/.config"),
        data_dir: PathBuf::from("/home/bob/.local/share"),
        data_local_dir: PathBuf::from("/home/bob/.local/share"),
        state_dir: Some(PathBuf::from("/home/bob/.local/state")),
        cache_dir: PathBuf::from("/home/bob/.cache"),
    };

    let paths = resolve_paths_for_platform(Platform::Linux, &base, &PathEnvOverrides::default());
    assert_eq!(paths.config_dir, PathBuf::from("/home/bob/.config/pinea-deck"));
    assert_eq!(
        paths.data_dir,
        PathBuf::from("/home/bob/.local/share/pinea-deck")
    );
    assert_eq!(
        paths.state_dir,
        PathBuf::from("/home/bob/.local/state/pinea-deck")
    );
    assert_eq!(paths.cache_dir, PathBuf::from("/home/bob/.cache/pinea-deck"));
    assert_eq!(
        paths.logs_dir,
        PathBuf::from("/home/bob/.local/state/pinea-deck/logs")
    );
}

#[test]
fn windows_appdata_standard_paths_layout() {
    let base = PlatformBaseDirs {
        home_dir: PathBuf::from(r"C:\Users\Carol"),
        config_dir: PathBuf::from(r"C:\Users\Carol\AppData\Roaming"),
        data_dir: PathBuf::from(r"C:\Users\Carol\AppData\Roaming"),
        data_local_dir: PathBuf::from(r"C:\Users\Carol\AppData\Local"),
        state_dir: None,
        cache_dir: PathBuf::from(r"C:\Users\Carol\AppData\Local"),
    };

    let paths = resolve_paths_for_platform(Platform::Windows, &base, &PathEnvOverrides::default());
    assert_eq!(
        paths.config_dir,
        PathBuf::from(r"C:\Users\Carol\AppData\Roaming").join("PineaDeck")
    );
    assert_eq!(
        paths.data_dir,
        PathBuf::from(r"C:\Users\Carol\AppData\Local")
            .join("PineaDeck")
            .join("data")
    );
    assert_eq!(
        paths.state_dir,
        PathBuf::from(r"C:\Users\Carol\AppData\Local")
            .join("PineaDeck")
            .join("state")
    );
    assert_eq!(
        paths.cache_dir,
        PathBuf::from(r"C:\Users\Carol\AppData\Local")
            .join("PineaDeck")
            .join("cache")
    );
    assert_eq!(
        paths.logs_dir,
        PathBuf::from(r"C:\Users\Carol\AppData\Local")
            .join("PineaDeck")
            .join("logs")
    );
}

#[test]
fn env_home_and_granular_overrides_precedence() {
    let mut env_map = HashMap::new();
    env_map.insert(ENV_HOME, "/sandbox/pinea_home");
    env_map.insert(ENV_CACHE_DIR, "/fast-ramdisk/pinea-cache");
    env_map.insert(ENV_LOGS_DIR, "   "); // 空白应视作未设置

    let paths = resolve_paths_with_env(|key| env_map.get(key).map(|val| (*val).to_string()))
        .expect("使用 PINEA_DECK_HOME 解析目录失败");

    assert_eq!(paths.config_dir, PathBuf::from("/sandbox/pinea_home/config"));
    assert_eq!(paths.data_dir, PathBuf::from("/sandbox/pinea_home/data"));
    assert_eq!(paths.state_dir, PathBuf::from("/sandbox/pinea_home/state"));
    assert_eq!(paths.cache_dir, PathBuf::from("/fast-ramdisk/pinea-cache"));
    assert_eq!(paths.logs_dir, PathBuf::from("/sandbox/pinea_home/logs"));
}

#[test]
fn ensure_dirs_creates_all_standard_directories() {
    let temp = tempdir().expect("创建临时目录失败");
    let root = temp.path();

    let mut env_map = HashMap::new();
    env_map.insert(ENV_CONFIG_DIR, root.join("cfg").to_string_lossy().to_string());
    env_map.insert(ENV_DATA_DIR, root.join("data").to_string_lossy().to_string());
    env_map.insert(ENV_STATE_DIR, root.join("state").to_string_lossy().to_string());
    env_map.insert(ENV_CACHE_DIR, root.join("cache").to_string_lossy().to_string());
    env_map.insert(ENV_LOGS_DIR, root.join("logs").to_string_lossy().to_string());

    let paths = resolve_paths_with_env(|key| env_map.get(key).cloned())
        .expect("使用分项覆盖解析目录失败");
    ensure_dirs(&paths).expect("创建目录集合失败");

    assert!(paths.config_dir.is_dir());
    assert!(paths.data_dir.is_dir());
    assert!(paths.state_dir.is_dir());
    assert!(paths.cache_dir.is_dir());
    assert!(paths.logs_dir.is_dir());
}

#[test]
fn resolve_paths_returns_absolute_paths_on_current_host() {
    let paths = resolve_paths().expect("解析当前宿主机标准路径失败");
    assert!(paths.config_dir.is_absolute());
    assert!(paths.data_dir.is_absolute());
    assert!(paths.state_dir.is_absolute());
    assert!(paths.cache_dir.is_absolute());
    assert!(paths.logs_dir.is_absolute());
}
