use std::fs;
use std::net::TcpListener;
use std::process::Command;

use clap::Parser;
use pinea_cli::{
    validate_plugin_id_arg, Cli, Commands, DaemonAction, DeviceAction, PluginAction,
};
use serde_json::Value;
use tempfile::TempDir;

#[test]
fn parses_all_cli_subcommands() {
    let cli = Cli::try_parse_from(["pinea", "paths", "--json"]).unwrap();
    assert!(matches!(cli.command, Commands::Paths { json: true }));

    let cli = Cli::try_parse_from(["pinea", "daemon", "start", "--port", "9001"]).unwrap();
    assert!(matches!(
        cli.command,
        Commands::Daemon {
            action: DaemonAction::Start {
                port: Some(9001),
                host: None
            }
        }
    ));

    let cli = Cli::try_parse_from(["pinea", "daemon", "status", "--json"]).unwrap();
    assert!(matches!(
        cli.command,
        Commands::Daemon {
            action: DaemonAction::Status {
                json: true,
                port: None
            }
        }
    ));

    let cli = Cli::try_parse_from(["pinea", "daemon", "stop"]).unwrap();
    assert!(matches!(
        cli.command,
        Commands::Daemon {
            action: DaemonAction::Stop { port: None }
        }
    ));

    let cli = Cli::try_parse_from(["pinea", "device", "status", "--json", "--scan"]).unwrap();
    assert!(matches!(
        cli.command,
        Commands::Device {
            action: DeviceAction::Status {
                json: true,
                scan: true,
                port: None
            }
        }
    ));

    let cli = Cli::try_parse_from(["pinea", "plugin", "list", "--json"]).unwrap();
    assert!(matches!(
        cli.command,
        Commands::Plugin {
            action: PluginAction::List {
                json: true,
                port: None
            }
        }
    ));

    let cli = Cli::try_parse_from(["pinea", "plugin", "reload"]).unwrap();
    assert!(matches!(
        cli.command,
        Commands::Plugin {
            action: PluginAction::Reload {
                id: None,
                port: None
            }
        }
    ));

    let cli = Cli::try_parse_from(["pinea", "plugin", "deploy", "sys_monitor"]).unwrap();
    assert!(matches!(
        cli.command,
        Commands::Plugin {
            action: PluginAction::Deploy {
                ref id,
                no_launch: false,
                port: None
            }
        } if id == "sys_monitor"
    ));

    for (verb, expected) in [
        ("start", "start"),
        ("stop", "stop"),
        ("restart", "restart"),
    ] {
        let cli = Cli::try_parse_from(["pinea", "plugin", verb, "demo_svc"]).unwrap();
        match (cli.command, expected) {
            (
                Commands::Plugin {
                    action: PluginAction::Start { id, .. },
                },
                "start",
            ) => assert_eq!(id, "demo_svc"),
            (
                Commands::Plugin {
                    action: PluginAction::Stop { id, .. },
                },
                "stop",
            ) => assert_eq!(id, "demo_svc"),
            (
                Commands::Plugin {
                    action: PluginAction::Restart { id, .. },
                },
                "restart",
            ) => assert_eq!(id, "demo_svc"),
            _ => panic!("unexpected variant for {verb}"),
        }
    }
}

#[test]
fn offline_paths_json_binary_execution() {
    let tmp = TempDir::new().unwrap();
    let bin = env!("CARGO_BIN_EXE_pinea");

    let output = Command::new(bin)
        .args(["paths", "--json"])
        .env("PINEA_DECK_HOME", tmp.path())
        .output()
        .expect("run pinea paths --json");

    assert!(
        output.status.success(),
        "pinea paths --json 失败: {}",
        String::from_utf8_lossy(&output.stderr)
    );

    let parsed: Value =
        serde_json::from_slice(&output.stdout).expect("stdout 应为合法 JSON");
    assert!(parsed["config_dir"]
        .as_str()
        .is_some_and(|s| s.ends_with("config")));
    assert!(parsed["data_dir"]
        .as_str()
        .is_some_and(|s| s.ends_with("data")));
    assert!(parsed["state_dir"]
        .as_str()
        .is_some_and(|s| s.ends_with("state")));
    assert!(parsed["cache_dir"]
        .as_str()
        .is_some_and(|s| s.ends_with("cache")));
    assert!(parsed["logs_dir"]
        .as_str()
        .is_some_and(|s| s.ends_with("logs")));
}

#[test]
fn rejects_invalid_plugin_ids_before_url_interpolation() {
    assert_eq!(validate_plugin_id_arg("sys_monitor").unwrap(), "sys_monitor");
    assert!(validate_plugin_id_arg("../daemon/shutdown").is_err());
    assert!(validate_plugin_id_arg("foo/bar").is_err());
    assert!(validate_plugin_id_arg("foo?x=1").is_err());
    assert!(validate_plugin_id_arg("").is_err());

    let tmp = TempDir::new().unwrap();
    let bin = env!("CARGO_BIN_EXE_pinea");
    let output = Command::new(bin)
        .args(["plugin", "start", "../daemon/shutdown"])
        .env("PINEA_DECK_HOME", tmp.path())
        .output()
        .expect("run pinea plugin start with invalid id");
    assert!(!output.status.success());
    let stderr = String::from_utf8_lossy(&output.stderr);
    assert!(stderr.contains("非法标识符"), "stderr: {stderr}");
}

#[test]
fn daemon_start_port_conflict_does_not_clobber_existing_daemon_json() {
    let tmp = TempDir::new().unwrap();
    let state_dir = tmp.path().join("state");
    fs::create_dir_all(&state_dir).unwrap();

    // 占用一个本机临时端口模拟已有守护进程在跑
    let occupied = TcpListener::bind("127.0.0.1:0").unwrap();
    let occupied_port = occupied.local_addr().unwrap().port();
    let meta_path = state_dir.join("daemon.json");
    let existing_meta = format!(
        r#"{{"pid":999999,"http_port":{occupied_port},"started_at_ms":1,"version":"0.2.0"}}"#
    );
    fs::write(&meta_path, &existing_meta).unwrap();

    let bin = env!("CARGO_BIN_EXE_pinea");
    let output = Command::new(bin)
        .args([
            "daemon",
            "start",
            "--host",
            "127.0.0.1",
            "--port",
            &occupied_port.to_string(),
        ])
        .env("PINEA_DECK_HOME", tmp.path())
        .output()
        .expect("run pinea daemon start on occupied port");

    assert!(!output.status.success(), "端口冲突应失败退出");
    assert!(meta_path.is_file(), "在跑实例的 daemon.json 不得被删除");
    assert_eq!(
        fs::read_to_string(&meta_path).unwrap(),
        existing_meta,
        "在跑实例的 daemon.json 不得被覆盖"
    );
}

