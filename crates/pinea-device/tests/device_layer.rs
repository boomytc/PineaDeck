//! `pinea-device` 离线全量单元测试（基于 Mock `SshTransport` 与 `MemorySecretStore`，零真实硬件与真实钥匙串依赖）。

use std::collections::{HashMap, VecDeque};
use std::fs;
use std::io::Cursor;
use std::net::Ipv4Addr;
use std::path::Path;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use async_trait::async_trait;
use flate2::read::GzDecoder;
use flate2::write::GzEncoder;
use flate2::Compression;
use pinea_device::apps::{
    build_stop_foreground_script, extract_desktop_order, reorder_app_info_text,
};
use pinea_device::packager::relative_path_to_safe_posix;
use pinea_device::{
    authorize_local_public_key, authorize_public_key, build_authorize_key_command,
    build_deploy_remote_script, clamp_logical_coords, deploy_board_archive, detect_host_ips_from,
    discover_local_public_keys_in, extract_board_mirror_agent_script, logical_to_evdev,
    pack_frame_header, package_board_app, prioritize_hosts, resolve_endpoint_pair_from_ips,
    sync_app_endpoints, unpack_frame_header, validate_app_id, validate_board_host,
    BoardAppsManager, CredentialProvider, DeployOptions, DeviceError, DeviceResult,
    EndpointDetectOptions, ExecOptions, ExecOutput, FrameStreamDecoder, HostIps, MemorySecretStore,
    MirrorSessionManager, NetworkInterfaceAddr, PackageRequest, PowerAction, SecretStore, SshAuth,
    SshClient, SshStream, SshTarget, SshTransport, FLAG_OSD_ACTIVE, FLAG_STATIC_HEARTBEAT,
    STATUS_OK, STATUS_SWITCHING,
};
use pinea_protocol::{
    AppPaths, BoardConnectionState, BoardEndpointKind, DeviceConfig, MirrorConfig, MirrorKeyAction,
    MirrorKeyEvent, MirrorState, MirrorTouchAction, MirrorTouchEvent, SshAuthMode,
    SshRuntimeCredential,
};
use tar::{Archive, Builder};
use tempfile::TempDir;
use tokio::sync::mpsc;
use tokio::time::timeout;
use tokio_util::sync::CancellationToken;

#[derive(Debug, Clone)]
struct RecordedExec {
    host: String,
    command: String,
    stdin: Option<Vec<u8>>,
    auth_debug: String,
}

struct MockStreamFixture {
    stdout_tx: mpsc::Sender<Vec<u8>>,
    stdin_rx: mpsc::Receiver<Vec<u8>>,
    cancel: CancellationToken,
}

type ExecHandler =
    Box<dyn Fn(&SshTarget, &SshAuth, &str, &ExecOptions) -> DeviceResult<ExecOutput> + Send + Sync>;

struct MockSshTransport {
    recorded: Mutex<Vec<RecordedExec>>,
    handler: ExecHandler,
    stream_queue: Mutex<VecDeque<SshStream>>,
}

impl MockSshTransport {
    fn new<F>(handler: F) -> Arc<Self>
    where
        F: Fn(&SshTarget, &SshAuth, &str, &ExecOptions) -> DeviceResult<ExecOutput>
            + Send
            + Sync
            + 'static,
    {
        Arc::new(Self {
            recorded: Mutex::new(Vec::new()),
            handler: Box::new(handler),
            stream_queue: Mutex::new(VecDeque::new()),
        })
    }

    fn push_stream(&self, host: &str) -> MockStreamFixture {
        let (stdin_tx, stdin_rx) = mpsc::channel(32);
        let (stdout_tx, stdout_rx) = mpsc::channel(32);
        let (_stderr_tx, stderr_rx) = mpsc::channel(8);
        let cancel = CancellationToken::new();
        let stream = SshStream {
            host: host.to_string(),
            stdin_tx,
            stdout_rx,
            stderr_rx,
            cancel: cancel.clone(),
        };
        self.stream_queue.lock().unwrap().push_back(stream);
        MockStreamFixture {
            stdout_tx,
            stdin_rx,
            cancel,
        }
    }

    fn calls(&self) -> Vec<RecordedExec> {
        self.recorded.lock().unwrap().clone()
    }
}

#[async_trait]
impl SshTransport for MockSshTransport {
    async fn exec(
        &self,
        target: &SshTarget,
        auth: &SshAuth,
        command: &str,
        options: ExecOptions,
    ) -> DeviceResult<ExecOutput> {
        self.recorded.lock().unwrap().push(RecordedExec {
            host: target.host.clone(),
            command: command.to_string(),
            stdin: options.stdin.clone(),
            auth_debug: format!("{auth:?}"),
        });
        (self.handler)(target, auth, command, &options)
    }

    async fn open_stream(
        &self,
        target: &SshTarget,
        auth: &SshAuth,
        command: &str,
    ) -> DeviceResult<SshStream> {
        self.recorded.lock().unwrap().push(RecordedExec {
            host: target.host.clone(),
            command: command.to_string(),
            stdin: None,
            auth_debug: format!("{auth:?}"),
        });
        self.stream_queue
            .lock()
            .unwrap()
            .pop_front()
            .ok_or_else(|| DeviceError::Connection(format!("{}: mock 流队列为空", target.host)))
    }
}

fn test_app_paths(tmp: &TempDir) -> AppPaths {
    let root = tmp.path();
    AppPaths {
        config_dir: root.join("config"),
        data_dir: root.join("data"),
        state_dir: root.join("state"),
        cache_dir: root.join("cache"),
        logs_dir: root.join("logs"),
    }
}

fn test_device_config_with_password() -> DeviceConfig {
    DeviceConfig {
        hosts: vec!["192.168.1.55".to_string(), "10.79.64.1".to_string()],
        auth_mode: SshAuthMode::PasswordMemory,
        ..DeviceConfig::default()
    }
}

fn test_provider_with_password(tmp: &TempDir, secret: &str) -> Arc<CredentialProvider> {
    let store = Arc::new(MemorySecretStore::new());
    let provider = Arc::new(CredentialProvider::with_store_and_ssh_dir(
        Some(store),
        tmp.path().join("ssh"),
    ));
    provider
        .set_memory_password(SshRuntimeCredential::new(secret))
        .unwrap();
    provider
}

fn make_tar_gz(entries: &[(&str, &[u8])]) -> Vec<u8> {
    let encoder = GzEncoder::new(Vec::new(), Compression::default());
    let mut builder = Builder::new(encoder);
    for (name, bytes) in entries {
        let mut header = tar::Header::new_gnu();
        header.set_size(bytes.len() as u64);
        header.set_mode(0o644);
        header.set_cksum();
        builder.append_data(&mut header, name, *bytes).unwrap();
    }
    let encoder = builder.into_inner().unwrap();
    encoder.finish().unwrap()
}

fn extract_tar_gz_map(bytes: &[u8]) -> HashMap<String, Vec<u8>> {
    let gz = GzDecoder::new(Cursor::new(bytes));
    let mut archive = Archive::new(gz);
    let mut map = HashMap::new();
    for entry_res in archive.entries().unwrap() {
        let mut entry = entry_res.unwrap();
        let path = entry.path().unwrap().to_string_lossy().into_owned();
        let mut content = Vec::new();
        std::io::Read::read_to_end(&mut entry, &mut content).unwrap();
        map.insert(path, content);
    }
    map
}

// =========================================================================
// 1. 凭据脱敏、内存钥匙串与一键免密公钥授权测试
// =========================================================================

#[test]
fn credential_redaction_and_memory_secret_store() {
    let tmp = TempDir::new().unwrap();
    let secret_raw = "SuperSecretBoardPass_2026!";
    let cred = SshRuntimeCredential::new(secret_raw);
    assert!(!format!("{cred:?}").contains(secret_raw));

    let auth = SshAuth::Password(cred.clone());
    assert!(!format!("{auth:?}").contains(secret_raw));

    let store = Arc::new(MemorySecretStore::new());
    let provider =
        CredentialProvider::with_store_and_ssh_dir(Some(store.clone()), tmp.path().join("ssh"));
    provider.set_memory_password(cred.clone()).unwrap();
    assert!(!format!("{provider:?}").contains(secret_raw));

    let mut cfg = test_device_config_with_password();
    let summary_json = serde_json::to_string(&provider.status_summary(&cfg).unwrap()).unwrap();
    assert!(!summary_json.contains(secret_raw));

    // 内存钥匙串存取验证（不触碰真实 OS 钥匙串）
    cfg.auth_mode = SshAuthMode::PasswordKeychain;
    provider.clear_memory_password().unwrap();
    provider.save_keychain_password(&cfg, &cred).unwrap();
    let resolved = provider.resolve_ssh_auth(&cfg).unwrap();
    assert!(!format!("{resolved:?}").contains(secret_raw));
    assert!(matches!(resolved, SshAuth::Password(c) if c.expose_secret() == secret_raw));

    provider.delete_keychain_password(&cfg).unwrap();
    assert!(store
        .get_password("com.pineadeck.ssh", "root@10.79.64.1:22")
        .unwrap()
        .is_none());

    // 内存密码模式未填密码时：无本地私钥返回明确提示；存在配对私钥时自动回退免密认证
    cfg.auth_mode = SshAuthMode::PasswordMemory;
    let err = provider.resolve_ssh_auth(&cfg).unwrap_err();
    assert!(err.to_string().contains("尚未输入 SSH 密码"));

    let ssh_dir = tmp.path().join("ssh");
    fs::create_dir_all(&ssh_dir).unwrap();
    fs::write(ssh_dir.join("id_ed25519"), "FAKE_ED_PRIV").unwrap();
    fs::write(
        ssh_dir.join("id_ed25519.pub"),
        "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAITestKey user@ed25519\n",
    )
    .unwrap();
    let fallback_auth = provider.resolve_ssh_auth(&cfg).unwrap();
    assert!(matches!(fallback_auth, SshAuth::PublicKey { key_paths, .. } if !key_paths.is_empty()));
}

#[test]
fn discover_local_public_keys_priority_and_pairing() {
    let tmp = TempDir::new().unwrap();
    let ssh_dir = tmp.path().join("ssh");
    fs::create_dir_all(&ssh_dir).unwrap();

    fs::write(ssh_dir.join("id_rsa"), "FAKE_RSA_PRIV").unwrap();
    fs::write(
        ssh_dir.join("id_rsa.pub"),
        "ssh-rsa AAAAB3NzaC1yc2EAAAADAQABAAABAQTest user@rsa\n",
    )
    .unwrap();
    fs::write(ssh_dir.join("id_ed25519"), "FAKE_ED_PRIV").unwrap();
    fs::write(
        ssh_dir.join("id_ed25519.pub"),
        "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAITestKey user@ed25519\n",
    )
    .unwrap();
    fs::write(ssh_dir.join("broken.pub"), "not-a-valid-key\n").unwrap();

    let keys = discover_local_public_keys_in(&ssh_dir, None);
    assert_eq!(keys.len(), 2);
    assert_eq!(keys[0].key_type, "ssh-ed25519");
    assert_eq!(keys[0].private_path, Some(ssh_dir.join("id_ed25519")));
    assert_eq!(keys[1].key_type, "ssh-rsa");

    // 指定首选私钥路径时优先排第一
    let preferred_keys =
        discover_local_public_keys_in(&ssh_dir, Some(ssh_dir.join("id_rsa").to_str().unwrap()));
    assert_eq!(preferred_keys[0].key_type, "ssh-rsa");
}

#[test]
fn resolve_private_key_paths_auto_discovers_non_default_paired_keys() {
    let tmp = TempDir::new().unwrap();
    let ssh_dir = tmp.path().join("ssh");
    fs::create_dir_all(&ssh_dir).unwrap();

    // 仅存在非 `id_*` 命名的自定义配对密钥（常见于多环境免密配置）
    let custom_priv = ssh_dir.join("ed25519_custom_lan");
    let custom_pub = ssh_dir.join("ed25519_custom_lan.pub");
    fs::write(&custom_priv, "FAKE_CUSTOM_PRIV").unwrap();
    fs::write(
        &custom_pub,
        "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAICustomLanKey user@lan\n",
    )
    .unwrap();

    // 无配对私钥的孤立 .pub 不应进入私钥列表
    fs::write(
        ssh_dir.join("orphan_only.pub"),
        "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOrphanKey user@orphan\n",
    )
    .unwrap();

    let resolved = pinea_device::credential::resolve_private_key_paths_in(&ssh_dir, None);
    assert_eq!(resolved, vec![custom_priv.clone()]);

    // 同时存在默认 id_ed25519 时，默认密钥优先且配对自定义密钥去重追加
    let default_priv = ssh_dir.join("id_ed25519");
    fs::write(&default_priv, "FAKE_DEFAULT_PRIV").unwrap();
    fs::write(
        ssh_dir.join("id_ed25519.pub"),
        "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIDefaultKey user@default\n",
    )
    .unwrap();

    let resolved_both = pinea_device::credential::resolve_private_key_paths_in(&ssh_dir, None);
    assert_eq!(resolved_both, vec![default_priv, custom_priv]);

    // 图标 MIME 类型同时支持 .svg 与常见位图格式
    assert_eq!(
        pinea_device::apps::icon_media_type(".svg"),
        Some("image/svg+xml")
    );
    assert_eq!(
        pinea_device::apps::icon_media_type(".PNG"),
        Some("image/png")
    );
}

#[tokio::test]
async fn authorize_public_key_script_and_verification_flow() {
    let tmp = TempDir::new().unwrap();
    let ssh_dir = tmp.path().join("ssh");
    fs::create_dir_all(&ssh_dir).unwrap();
    fs::write(ssh_dir.join("id_ed25519"), "FAKE_PRIV").unwrap();
    let pub_line = "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIAuthorizeTest pinea@host";
    fs::write(ssh_dir.join("id_ed25519.pub"), format!("{pub_line}\n")).unwrap();

    let cmd_preview = build_authorize_key_command("root");
    assert!(cmd_preview.contains("/root/.ssh"));
    assert!(cmd_preview.contains("authorized_keys"));
    assert!(cmd_preview.contains("0o600"));
    assert!(cmd_preview.contains("os.sync()"));
    assert!(!cmd_preview.contains(pub_line));

    let transport = MockSshTransport::new(|target, _auth, _cmd, _opts| {
        if target.host == "10.79.64.1" {
            return Err(DeviceError::Connection("USB 未插入".to_string()));
        }
        Ok(ExecOutput {
            host: target.host.clone(),
            exit_code: 0,
            stdout: Vec::new(),
            stderr: Vec::new(),
        })
    });

    let cfg = test_device_config_with_password();
    let provider = CredentialProvider::with_store_and_ssh_dir(
        Some(Arc::new(MemorySecretStore::new())),
        ssh_dir,
    );
    let pass = SshRuntimeCredential::new("root-pass");

    // 注入多行公钥必须被拒绝
    let bad = authorize_public_key(transport.as_ref(), &cfg, &pass, "ssh-ed25519 AAA\nrm -rf /")
        .await
        .unwrap_err();
    assert!(matches!(bad, DeviceError::InvalidArgument(_)));

    let outcome = authorize_local_public_key(transport.as_ref(), &cfg, &provider, &pass)
        .await
        .unwrap();
    assert_eq!(outcome.active_host, "192.168.1.55");
    assert!(outcome.verified_key_login);

    let calls = transport.calls();
    // 1. USB 失败 -> 2. LAN 写入 authorized_keys -> 3. LAN 密钥复验 `true`
    assert_eq!(calls.len(), 3);
    assert_eq!(calls[0].host, "10.79.64.1");
    assert_eq!(calls[1].host, "192.168.1.55");
    assert_eq!(
        String::from_utf8(calls[1].stdin.clone().unwrap()).unwrap(),
        format!("{pub_line}\n")
    );
    assert!(!calls[1].auth_debug.contains("root-pass"));
    assert_eq!(calls[2].command, "true");
    assert!(calls[2].auth_debug.contains("PublicKey"));
}

// =========================================================================
// 2. 多主机 USB 优先自动回退与参数安全校验测试
// =========================================================================

#[tokio::test]
async fn multi_host_usb_first_fallback_and_no_fallback_on_command_error() {
    let tmp = TempDir::new().unwrap();
    let ordered = prioritize_hosts(&[
        "192.168.1.88".to_string(),
        "10.79.64.1".to_string(),
        "192.168.1.88".to_string(),
    ]);
    assert_eq!(ordered, vec!["10.79.64.1", "192.168.1.88"]);

    // 验证连接失败时自动从 USB 回退到 LAN
    let transport = MockSshTransport::new(|target, _auth, _cmd, _opts| {
        if target.host == "10.79.64.1" {
            return Err(DeviceError::Timeout {
                operation: "handshake".to_string(),
                timeout_ms: 4000,
            });
        }
        Ok(ExecOutput {
            host: target.host.clone(),
            exit_code: 0,
            stdout: b"__PINEA_OK__\n".to_vec(),
            stderr: Vec::new(),
        })
    });

    let client = SshClient::new(
        transport.clone(),
        test_device_config_with_password(),
        test_provider_with_password(&tmp, "pw"),
    );
    let summary = client.discover_active_host().await;
    assert_eq!(summary.state, BoardConnectionState::Connected);
    assert_eq!(summary.active_host.as_deref(), Some("192.168.1.55"));
    assert_eq!(summary.endpoint_kind, Some(BoardEndpointKind::Lan));
    assert_eq!(client.last_active_host().as_deref(), Some("192.168.1.55"));

    // 验证命令非零退出码不会误回退到第二台主机
    let cmd_fail_transport = MockSshTransport::new(|target, _auth, _cmd, _opts| {
        Ok(ExecOutput {
            host: target.host.clone(),
            exit_code: 2,
            stdout: Vec::new(),
            stderr: b"app not found".to_vec(),
        })
    });
    let client2 = SshClient::new(
        cmd_fail_transport.clone(),
        test_device_config_with_password(),
        test_provider_with_password(&tmp, "pw"),
    );
    let err = client2
        .exec("ls /nope", ExecOptions::default(), None)
        .await
        .unwrap_err();
    assert!(matches!(err, DeviceError::CommandFailed { exit_code: 2, .. }));
    assert_eq!(cmd_fail_transport.calls().len(), 1);
    assert_eq!(cmd_fail_transport.calls()[0].host, "10.79.64.1");

    // 注入参数拦截
    assert!(validate_app_id("../evil").is_err());
    assert!(validate_app_id("sys_monitor").is_ok());
    assert!(validate_board_host("-oProxyCommand=id").is_err());
    assert!(validate_board_host("10.79.64.1").is_ok());
}

// =========================================================================
// 3. 跨平台网卡筛选与主/备双采集端点推算测试
// =========================================================================

#[test]
fn endpoint_detection_and_primary_fallback_resolution() {
    let interfaces = vec![
        NetworkInterfaceAddr {
            name: "lo0".to_string(),
            ip: Ipv4Addr::new(127, 0, 0, 1),
            is_loopback: true,
        },
        NetworkInterfaceAddr {
            name: "utun3".to_string(),
            ip: Ipv4Addr::new(10, 0, 0, 2),
            is_loopback: false,
        },
        NetworkInterfaceAddr {
            name: "docker0".to_string(),
            ip: Ipv4Addr::new(172, 17, 0, 1),
            is_loopback: false,
        },
        // `.1` 为板端自身地址，应当跳过
        NetworkInterfaceAddr {
            name: "en4".to_string(),
            ip: Ipv4Addr::new(10, 79, 64, 1),
            is_loopback: false,
        },
        NetworkInterfaceAddr {
            name: "en5".to_string(),
            ip: Ipv4Addr::new(10, 79, 64, 100),
            is_loopback: false,
        },
        NetworkInterfaceAddr {
            name: "wlan0".to_string(),
            ip: Ipv4Addr::new(192, 168, 10, 22),
            is_loopback: false,
        },
        NetworkInterfaceAddr {
            name: "en0".to_string(),
            ip: Ipv4Addr::new(192, 168, 1, 88),
            is_loopback: false,
        },
    ];

    let ips = detect_host_ips_from(&interfaces, &EndpointDetectOptions::default());
    assert_eq!(ips.usb.as_deref(), Some("10.79.64.100"));
    assert_eq!(ips.lan.as_deref(), Some("192.168.1.88"));

    // USB 活跃链路：USB 为主，LAN 为备
    let usb_pair = resolve_endpoint_pair_from_ips(
        "10.79.64.1",
        8895,
        "api/plugins/sys_monitor/telemetry",
        &ips,
    );
    assert_eq!(
        usb_pair.primary.as_deref(),
        Some("http://10.79.64.100:8895/api/plugins/sys_monitor/telemetry")
    );
    assert_eq!(
        usb_pair.fallbacks,
        vec!["http://192.168.1.88:8895/api/plugins/sys_monitor/telemetry"]
    );

    // LAN 活跃链路：LAN 为主，USB 为备
    let lan_pair = resolve_endpoint_pair_from_ips(
        "192.168.1.20",
        8895,
        "/api/plugins/sys_monitor/telemetry",
        &ips,
    );
    assert_eq!(
        lan_pair.primary.as_deref(),
        Some("http://192.168.1.88:8895/api/plugins/sys_monitor/telemetry")
    );
    assert_eq!(
        lan_pair.fallbacks,
        vec!["http://10.79.64.100:8895/api/plugins/sys_monitor/telemetry"]
    );

    // 仅有单侧 IP 时自动回退且不重复
    let only_lan = HostIps {
        usb: None,
        lan: Some("192.168.1.88".to_string()),
    };
    let single = resolve_endpoint_pair_from_ips("10.79.64.1", 8895, "/telemetry", &only_lan);
    assert_eq!(
        single.primary.as_deref(),
        Some("http://192.168.1.88:8895/telemetry")
    );
    assert!(single.fallbacks.is_empty());
}

// =========================================================================
// 4. MaixApp 打包（内联 SDK、过滤垃圾文件、路径穿越拦截）与原子部署测试
// =========================================================================

#[test]
fn packager_bundles_sdk_filters_junk_and_blocks_traversal() {
    let tmp = TempDir::new().unwrap();
    let board_dir = tmp.path().join("plugin_board");
    let sdk_dir = tmp.path().join("board_sdk").join("pinea_board");
    fs::create_dir_all(board_dir.join("assets")).unwrap();
    fs::create_dir_all(board_dir.join("__pycache__")).unwrap();
    fs::create_dir_all(board_dir.join("data")).unwrap();
    fs::create_dir_all(sdk_dir.join("__pycache__")).unwrap();

    fs::write(board_dir.join("app.yaml"), "id: sys_monitor\nname: Monitor\n").unwrap();
    fs::write(board_dir.join("main.py"), "print('hello')\n").unwrap();
    fs::write(board_dir.join("assets/icon.png"), b"\x89PNG\r\n").unwrap();
    fs::write(board_dir.join("__pycache__/main.cpython-311.pyc"), b"junk").unwrap();
    fs::write(board_dir.join(".DS_Store"), b"macjunk").unwrap();
    fs::write(board_dir.join("data/config.json"), b"{\"old\":true}").unwrap();

    fs::write(sdk_dir.join("__init__.py"), "# sdk init\n").unwrap();
    fs::write(sdk_dir.join("canvas.py"), "class MaixCanvas: pass\n").unwrap();
    fs::write(sdk_dir.join("__pycache__/canvas.pyc"), b"sdkjunk").unwrap();

    let gz_with_sdk = package_board_app(&PackageRequest {
        board_dir: board_dir.clone(),
        sdk_package_dir: Some(sdk_dir.clone()),
        bundle_sdk: true,
    })
    .unwrap();
    let files = extract_tar_gz_map(&gz_with_sdk);
    assert!(files.contains_key("app.yaml"));
    assert!(files.contains_key("main.py"));
    assert!(files.contains_key("assets/icon.png"));
    assert!(files.contains_key("pinea_board/__init__.py"));
    assert!(files.contains_key("pinea_board/canvas.py"));
    assert!(!files.keys().any(|k| k.contains("__pycache__")));
    assert!(!files.keys().any(|k| k.ends_with(".pyc")));
    assert!(!files.keys().any(|k| k.contains(".DS_Store")));
    assert!(!files.contains_key("data/config.json"));

    let gz_without_sdk = package_board_app(&PackageRequest {
        board_dir: board_dir.clone(),
        sdk_package_dir: Some(sdk_dir),
        bundle_sdk: false,
    })
    .unwrap();
    let files_no_sdk = extract_tar_gz_map(&gz_without_sdk);
    assert!(!files_no_sdk.keys().any(|k| k.starts_with("pinea_board/")));

    // 路径穿越校验
    assert!(matches!(
        relative_path_to_safe_posix(Path::new("../escape.py")),
        Err(DeviceError::PathTraversal(_))
    ));
    assert!(matches!(
        relative_path_to_safe_posix(Path::new("/etc/passwd")),
        Err(DeviceError::PathTraversal(_))
    ));

    // Unix 下测试越界符号链接拦截
    #[cfg(unix)]
    {
        let outside = tmp.path().join("outside_secret.txt");
        fs::write(&outside, "top-secret").unwrap();
        std::os::unix::fs::symlink(&outside, board_dir.join("leak.txt")).unwrap();
        let err = package_board_app(&PackageRequest {
            board_dir: board_dir.clone(),
            sdk_package_dir: None,
            bundle_sdk: false,
        })
        .unwrap_err();
        assert!(matches!(err, DeviceError::PathTraversal(_)));
        fs::remove_file(board_dir.join("leak.txt")).unwrap();
    }

    // 缺失必需文件拦截
    fs::remove_file(board_dir.join("main.py")).unwrap();
    let missing_err = package_board_app(&PackageRequest {
        board_dir,
        sdk_package_dir: None,
        bundle_sdk: false,
    })
    .unwrap_err();
    assert!(matches!(missing_err, DeviceError::Package(_)));
}

#[tokio::test]
async fn deploy_board_archive_replaces_preserves_order_and_blocks_protected_replace() {
    let tmp = TempDir::new().unwrap();
    let paths = test_app_paths(&tmp);
    fs::create_dir_all(&paths.state_dir).unwrap();
    fs::write(
        paths.state_dir.join("board_order.json"),
        r#"{"version":1,"order":["old_monitor","camera","settings"]}"#,
    )
    .unwrap();

    let script = build_deploy_remote_script(
        "/maixapp/apps",
        "sys_monitor",
        &["old_monitor".to_string()],
        Some("http://10.79.64.100:8895/api/plugins/sys_monitor/telemetry"),
        &["http://192.168.1.88:8895/api/plugins/sys_monitor/telemetry".to_string()],
    )
    .unwrap();
    assert!(matches!(
        build_deploy_remote_script("/maixapp/apps", "launcher", &[], None, &[]),
        Err(DeviceError::ProtectedApp { .. })
    ));
    assert!(script.contains("tar -oxzf - -C \"$STAGE\""));
    assert!(script.contains("$STAGE/app.yaml"));
    assert!(script.contains("$STAGE/main.py"));
    assert!(script.contains("data/config.json"));
    assert!(script.contains("gen_app_info.py"));
    assert!(script.contains("os.sync()"));
    assert!(script.contains("/maixapp/apps/old_monitor"));

    let transport = MockSshTransport::new(|target, _auth, cmd, _opts| {
        if cmd.contains("app.info") && cmd.contains("applied_order") {
            let resp = serde_json::json!({
                "applied_order": ["sys_monitor", "camera", "settings"],
                "foreground_app": "launcher",
                "launcher_reloaded": true
            });
            return Ok(ExecOutput {
                host: target.host.clone(),
                exit_code: 0,
                stdout: serde_json::to_vec(&resp).unwrap(),
                stderr: Vec::new(),
            });
        }
        Ok(ExecOutput {
            host: target.host.clone(),
            exit_code: 0,
            stdout: Vec::new(),
            stderr: if cmd.contains("tar -oxzf") {
                b"PINEA_COMMITTED_WARNING: backup remains\n".to_vec()
            } else {
                Vec::new()
            },
        })
    });

    let client = SshClient::new(
        transport.clone(),
        test_device_config_with_password(),
        test_provider_with_password(&tmp, "pw"),
    );
    let manager = BoardAppsManager::new(client, &paths);

    // replaces 包含受保护应用 launcher 时必须硬拒绝
    let protected_err = deploy_board_archive(
        &manager,
        b"fake-tgz".to_vec(),
        DeployOptions {
            app_id: "sys_monitor".to_string(),
            replaces: vec!["launcher".to_string()],
            endpoint_url: None,
            fallback_urls: Vec::new(),
            launch: false,
            preferred_host: Some("10.79.64.1".to_string()),
        },
    )
    .await
    .unwrap_err();
    assert!(matches!(protected_err, DeviceError::ProtectedApp { .. }));

    // 正常原子部署 + 替换旧应用 + 保留桌面顺序 + 拉起
    let outcome = deploy_board_archive(
        &manager,
        b"fake-tgz".to_vec(),
        DeployOptions {
            app_id: "sys_monitor".to_string(),
            replaces: vec!["old_monitor".to_string()],
            endpoint_url: Some(
                "http://10.79.64.100:8895/api/plugins/sys_monitor/telemetry".to_string(),
            ),
            fallback_urls: vec![
                "http://192.168.1.88:8895/api/plugins/sys_monitor/telemetry".to_string(),
            ],
            launch: true,
            preferred_host: Some("10.79.64.1".to_string()),
        },
    )
    .await
    .unwrap();

    assert_eq!(outcome.active_host, "10.79.64.1");
    assert_eq!(outcome.replaced_ids, vec!["old_monitor"]);
    assert_eq!(outcome.cleanup_warning.as_deref(), Some("backup remains"));
    assert!(outcome.order_preserved);
    assert!(outcome.launched);

    // 验证重排请求把 old_monitor 原位替换成了 sys_monitor
    let calls = transport.calls();
    let reorder_call = calls
        .iter()
        .find(|c| c.command.contains("applied_order"))
        .expect("应当触发桌面排序续保");
    let reorder_req: serde_json::Value =
        serde_json::from_slice(reorder_call.stdin.as_ref().unwrap()).unwrap();
    assert_eq!(
        reorder_req["order"],
        serde_json::json!(["sys_monitor", "camera", "settings"])
    );
}

// =========================================================================
// 5. 应用管控、受保护卸载拒绝、优雅停应用、图标增量缓存与排序读写测试
// =========================================================================

const SAMPLE_APP_INFO: &str = r#"
[basic]
version = 1

[launcher]
id = launcher
name = Launcher
version = 1.0.0
author = Sipeed Ltd
icon = assets/launcher.png

[sys_monitor]
id = sys_monitor
name = System Monitor
name[zh] = 系统监控
version = 0.2.0
author = PineaDeck
icon = assets/icon.png

[vendor_tool]
id = vendor_tool
name = Vendor Tool
version = 1.0.0
author = Sipeed Ltd
icon = assets/vendor.png
"#;

#[tokio::test]
async fn apps_list_protected_uninstall_stop_script_icon_cache_and_order() {
    // 1. 严格校验优雅返回桌面命令：绝不调用 maix.app.switch_app("launcher")
    let stop_cmd = build_stop_foreground_script("/maixapp/apps", None);
    assert!(!stop_cmd.contains("app.switch_app"));
    assert!(!stop_cmd.contains("from maix import app"));
    assert!(!stop_cmd.contains("switch_app(\"launcher\")"));
    assert!(!stop_cmd.contains("switch_app('launcher')"));
    assert!(stop_cmd.contains("/tmp/run_app.txt"));
    assert!(stop_cmd.contains("/maixapp/tmp/app_exit_msg.txt"));
    assert!(stop_cmd.contains("signal.SIGINT"));
    assert!(stop_cmd.contains("launcher_daemon"));
    assert!(stop_cmd.contains("/launcher/"));

    let launch_cmd = build_stop_foreground_script("/maixapp/apps", Some("sys_monitor"));
    assert!(launch_cmd.contains("app.switch_app(sys.argv[1])"));
    assert!(launch_cmd.contains("sys_monitor"));

    // 2. 校验纯文本无损排序读写
    assert_eq!(
        extract_desktop_order(SAMPLE_APP_INFO),
        vec!["launcher", "sys_monitor", "vendor_tool"]
    );
    let (reordered_text, applied) = reorder_app_info_text(
        SAMPLE_APP_INFO,
        &["sys_monitor".to_string(), "launcher".to_string()],
    )
    .unwrap();
    assert_eq!(applied, vec!["sys_monitor", "launcher", "vendor_tool"]);
    assert!(reordered_text.contains("[basic]"));
    assert!(reordered_text.contains("name[zh] = 系统监控"));
    assert_eq!(
        extract_desktop_order(&reordered_text),
        vec!["sys_monitor", "launcher", "vendor_tool"]
    );

    // 3. Mock 完整在线交互
    let icon_ver = Arc::new(Mutex::new("1000:12".to_string()));
    let icon_ver_clone = Arc::clone(&icon_ver);
    let icon_bytes_v1 = b"\x89PNG\r\n\x1a\nv1!!".to_vec();
    let icon_bytes_v2 = b"\x89PNG\r\n\x1a\nv2!!".to_vec();
    let v1_clone = icon_bytes_v1.clone();
    let v2_clone = icon_bytes_v2.clone();

    let transport = MockSshTransport::new(move |target, _auth, cmd, _opts| {
        if cmd.contains("===APPINFO===") {
            let ver = icon_ver_clone.lock().unwrap().clone();
            let stdout = format!(
                "===FG===\n101 /maixapp/apps/launcher/launcher_daemon\n202 python3 /maixapp/apps/sys_monitor/main.py\n===APPINFO===\n{SAMPLE_APP_INFO}\n===ICONSTAT===\nsys_monitor\tassets/icon.png\t{ver}\n"
            );
            return Ok(ExecOutput {
                host: target.host.clone(),
                exit_code: 0,
                stdout: stdout.into_bytes(),
                stderr: Vec::new(),
            });
        }
        if cmd.contains("tarfile.open") {
            let ver = icon_ver_clone.lock().unwrap().clone();
            let content = if ver.starts_with("1000") {
                &v1_clone
            } else {
                &v2_clone
            };
            let tgz = make_tar_gz(&[("sys_monitor.png", content)]);
            return Ok(ExecOutput {
                host: target.host.clone(),
                exit_code: 0,
                stdout: tgz,
                stderr: Vec::new(),
            });
        }
        if cmd.contains("applied_order") {
            let resp = serde_json::json!({
                "applied_order": ["sys_monitor", "launcher", "vendor_tool"],
                "foreground_app": "launcher",
                "launcher_reloaded": true
            });
            return Ok(ExecOutput {
                host: target.host.clone(),
                exit_code: 0,
                stdout: serde_json::to_vec(&resp).unwrap(),
                stderr: Vec::new(),
            });
        }
        Ok(ExecOutput {
            host: target.host.clone(),
            exit_code: 0,
            stdout: Vec::new(),
            stderr: Vec::new(),
        })
    });

    let tmp = TempDir::new().unwrap();
    let paths = test_app_paths(&tmp);
    let client = SshClient::new(
        transport.clone(),
        test_device_config_with_password(),
        test_provider_with_password(&tmp, "pw"),
    );
    let manager = BoardAppsManager::new(client, &paths);

    // 硬拒绝卸载受保护系统应用（离线即拦截，不发起 SSH）
    let err_launcher = manager.uninstall_app("launcher").await.unwrap_err();
    assert!(matches!(err_launcher, DeviceError::ProtectedApp { .. }));
    assert!(transport.calls().is_empty());

    // 在线识别 author=Sipeed Ltd 的受保护应用并拒绝卸载
    let err_vendor = manager.uninstall_app("vendor_tool").await.unwrap_err();
    assert!(matches!(err_vendor, DeviceError::ProtectedApp { .. }));

    // 列表解析验证
    let snap = manager.list_apps().await.unwrap();
    assert_eq!(snap.foreground_app, "sys_monitor");
    let sys_mon = snap.apps.iter().find(|a| a.id == "sys_monitor").unwrap();
    assert!(sys_mon.running);
    assert!(!sys_mon.protected);
    assert_eq!(sys_mon.name, "系统监控");
    let launcher = snap.apps.iter().find(|a| a.id == "launcher").unwrap();
    assert!(launcher.protected);
    assert!(!launcher.running);

    // 图标增量缓存验证：首次拉取 -> 第二次零网络命中 -> 指纹变化后重新拉取
    let icon1 = manager.get_app_icon("sys_monitor").await.unwrap();
    assert_eq!(icon1.bytes, icon_bytes_v1);
    assert_eq!(icon1.media_type, "image/png");
    assert!(icon1.cache_path.starts_with(paths.icon_cache_dir()));
    assert!(icon1.cache_path.is_file());

    let calls_before_hit = transport.calls().len();
    let icon_hit = manager.get_app_icon("sys_monitor").await.unwrap();
    assert_eq!(icon_hit.bytes, icon_bytes_v1);
    assert_eq!(transport.calls().len(), calls_before_hit);

    *icon_ver.lock().unwrap() = "2000:12".to_string();
    manager.list_apps().await.unwrap();
    let icon2 = manager.get_app_icon("sys_monitor").await.unwrap();
    assert_eq!(icon2.bytes, icon_bytes_v2);

    // 桌面排序保存与本地续保文件落盘
    let reorder_res = manager
        .save_desktop_order(&["sys_monitor".to_string(), "launcher".to_string()], true, None)
        .await
        .unwrap();
    assert_eq!(
        reorder_res.applied_order,
        vec!["sys_monitor", "launcher", "vendor_tool"]
    );
    assert!(paths.state_dir.join("board_order.json").is_file());

    // 卸载运行中的自建应用：先优雅停止，再 rm -rf + gen_app_info.py + os.sync()
    manager.uninstall_app("sys_monitor").await.unwrap();
    let calls = transport.calls();
    assert!(calls.iter().any(|c| c.command.contains("rm -rf '/maixapp/apps/sys_monitor'")));
    assert!(calls.iter().any(|c| c.command.contains("signal.SIGINT")));
}

// =========================================================================
// 6. 投屏代理嵌入、PDFR 帧流解析、多订阅者广播、触控/按键与空闲自动停机测试
// =========================================================================

#[test]
fn embedded_mirror_agent_and_pdfr_frame_decoder() {
    let script = extract_board_mirror_agent_script().unwrap();
    assert!(script.contains("class AxeraVoGrabber"));
    assert!(script.contains("class EvdevInjector"));
    assert!(!script.contains("import maix"));
    // 全帧精确对比避免 ::16 降采样遗漏局部变化，且支持 F 指令主动刷新关键帧
    assert!(script.contains("np.array_equal(bgr, last_bgr)"));
    assert!(!script.contains("bgr[::16, ::16]"));
    assert!(script.contains("elif cmd == \"F\":"));

    // 坐标裁剪与映射对齐验证
    assert_eq!(clamp_logical_coords(700, 500), (639, 479));
    assert_eq!(logical_to_evdev(0, 0), (479, 0));
    assert_eq!(logical_to_evdev(639, 479), (0, 639));

    // 16 字节帧头编解码
    let hdr = pack_frame_header(5, 42, FLAG_OSD_ACTIVE, 105, STATUS_OK);
    let parsed = unpack_frame_header(&hdr).unwrap();
    assert_eq!(parsed.payload_len, 5);
    assert_eq!(parsed.seq, 42);
    assert!(parsed.osd_active());
    assert!(!parsed.is_heartbeat());
    assert!((parsed.fps() - 10.5).abs() < 0.01);

    // 非法魔数拒绝
    let mut bad = hdr;
    bad[0] = b'X';
    assert!(matches!(unpack_frame_header(&bad), Err(DeviceError::Mirror(_))));

    // 分片拆包 + 粘包混合流式解析
    let mut raw_stream = Vec::new();
    raw_stream.extend_from_slice(&pack_frame_header(4, 1, 0, 100, STATUS_OK));
    raw_stream.extend_from_slice(b"JPEG");
    raw_stream.extend_from_slice(&pack_frame_header(0, 2, FLAG_STATIC_HEARTBEAT, 0, STATUS_OK));
    raw_stream.extend_from_slice(&pack_frame_header(0, 3, 0, 0, STATUS_SWITCHING));

    let mut decoder = FrameStreamDecoder::new();
    let mut decoded = Vec::new();
    for chunk in raw_stream.chunks(5) {
        decoded.extend(decoder.push(chunk).unwrap());
    }
    assert_eq!(decoded.len(), 3);
    assert_eq!(decoded[0].0.seq, 1);
    assert_eq!(&decoded[0].1[..], b"JPEG");
    assert!(decoded[1].0.is_heartbeat());
    assert_eq!(decoded[2].0.status_code, STATUS_SWITCHING);
}

#[tokio::test]
async fn mirror_session_broadcast_input_and_idle_auto_stop() {
    let tmp = TempDir::new().unwrap();
    let transport = MockSshTransport::new(|target, _auth, _cmd, _opts| {
        Ok(ExecOutput {
            host: target.host.clone(),
            exit_code: 0,
            stdout: Vec::new(),
            stderr: Vec::new(),
        })
    });
    let mut fixture = transport.push_stream("10.79.64.1");

    let client = SshClient::new(
        transport.clone(),
        test_device_config_with_password(),
        test_provider_with_password(&tmp, "pw"),
    );
    let root_cancel = CancellationToken::new();
    let mirror_cfg = MirrorConfig {
        default_fps: 10,
        default_quality: 75,
        max_viewers: 4,
        idle_stop_delay_s: 0.08,
        touch_watchdog_s: 2.0,
        min_tap_ms: 10,
    };
    let manager = MirrorSessionManager::new(client, &mirror_cfg, root_cancel);

    let mut sub1 = manager.subscribe().await.unwrap();
    let mut sub2 = manager.subscribe().await.unwrap();
    assert_eq!(manager.status().viewers, 2);

    // 构造一帧分片 JPEG 注入远端 stdout
    let mut packet = Vec::new();
    packet.extend_from_slice(&pack_frame_header(6, 7, FLAG_OSD_ACTIVE, 120, STATUS_OK));
    packet.extend_from_slice(b"\xff\xd8TEST");
    fixture.stdout_tx.send(packet[..10].to_vec()).await.unwrap();
    fixture.stdout_tx.send(packet[10..].to_vec()).await.unwrap();

    let f1 = timeout(Duration::from_secs(2), sub1.recv_frame())
        .await
        .unwrap()
        .unwrap();
    let f2 = timeout(Duration::from_secs(2), sub2.recv_frame())
        .await
        .unwrap()
        .unwrap();
    assert_eq!(f1.seq, 7);
    assert_eq!(&f1.jpeg[..], b"\xff\xd8TEST");
    assert!(f1.osd_active);
    assert_eq!(f2.seq, 7);
    assert_eq!(manager.status().state, MirrorState::Streaming);

    // 活跃会话应暴露最新缓存帧，且 request_keyframe 下发 F\n 指令
    let cached = manager.latest_frame().await.expect("应返回最新缓存帧");
    assert_eq!(cached.seq, 7);
    assert_eq!(&cached.jpeg[..], b"\xff\xd8TEST");
    manager.request_keyframe().await;
    let kf_bytes = timeout(Duration::from_secs(1), fixture.stdin_rx.recv())
        .await
        .unwrap()
        .unwrap();
    assert_eq!(String::from_utf8(kf_bytes).unwrap(), "F\n");

    // 注入触控与 Func 键并校验发往板端代理的协议行
    manager
        .send_touch(
            MirrorTouchEvent {
                action: MirrorTouchAction::Down,
                x: 120,
                y: 240,
                duration_ms: None,
            },
            sub1.viewer_id(),
        )
        .await
        .unwrap();
    manager
        .send_touch(
            MirrorTouchEvent {
                action: MirrorTouchAction::Move,
                x: 180,
                y: 260,
                duration_ms: None,
            },
            sub1.viewer_id(),
        )
        .await
        .unwrap();
    manager
        .send_touch(
            MirrorTouchEvent {
                action: MirrorTouchAction::Up,
                x: 180,
                y: 260,
                duration_ms: None,
            },
            sub1.viewer_id(),
        )
        .await
        .unwrap();
    manager
        .send_key(MirrorKeyEvent {
            key: "func".to_string(),
            action: MirrorKeyAction::ShortPress,
            hold_ms: None,
        })
        .await
        .unwrap();
    manager
        .send_key(MirrorKeyEvent {
            key: "func".to_string(),
            action: MirrorKeyAction::LongPress,
            hold_ms: None,
        })
        .await
        .unwrap();
    manager.set_stream_params(12, 80).await.unwrap();

    let mut received_cmds = Vec::new();
    for _ in 0..6 {
        let bytes = timeout(Duration::from_secs(1), fixture.stdin_rx.recv())
            .await
            .unwrap()
            .unwrap();
        received_cmds.push(String::from_utf8(bytes).unwrap());
    }
    assert_eq!(
        received_cmds,
        vec![
            "D 120 240\n",
            "M 180 260\n",
            "U\n",
            "K 80\n",
            "K 2100\n",
            "C 12 80\n",
        ]
    );

    // 退订全部订阅者后，宽限超时自动发送 Q\n 并停机回到 Idle
    sub1.unsubscribe().await;
    sub2.unsubscribe().await;

    let quit_bytes = timeout(Duration::from_secs(1), fixture.stdin_rx.recv())
        .await
        .unwrap()
        .unwrap();
    assert_eq!(String::from_utf8(quit_bytes).unwrap(), "Q\n");
    assert!(fixture.cancel.is_cancelled());

    // 等待状态收敛回 Idle 后，缓存帧应已清空避免下次会话泄露旧画面
    let mut status_rx = manager.subscribe_status();
    timeout(Duration::from_secs(1), async {
        while status_rx.borrow().state != MirrorState::Idle {
            if status_rx.changed().await.is_err() {
                break;
            }
        }
    })
    .await
    .unwrap();
    assert!(manager.latest_frame().await.is_none());
    assert_eq!(manager.status().state, MirrorState::Idle);
}

#[tokio::test]
async fn mirror_session_cancellation_token_force_stops_remote_agent() {
    let tmp = TempDir::new().unwrap();
    let transport = MockSshTransport::new(|target, _auth, _cmd, _opts| {
        Ok(ExecOutput {
            host: target.host.clone(),
            exit_code: 0,
            stdout: Vec::new(),
            stderr: Vec::new(),
        })
    });
    let mut fixture = transport.push_stream("10.79.64.1");

    let client = SshClient::new(
        transport,
        test_device_config_with_password(),
        test_provider_with_password(&tmp, "pw"),
    );
    let root_cancel = CancellationToken::new();
    let manager = MirrorSessionManager::new(client, &MirrorConfig::default(), root_cancel.clone());

    let mut sub = manager.subscribe().await.unwrap();
    let mut packet = Vec::new();
    packet.extend_from_slice(&pack_frame_header(4, 1, 0, 100, STATUS_OK));
    packet.extend_from_slice(b"ABCD");
    fixture.stdout_tx.send(packet).await.unwrap();
    let _ = timeout(Duration::from_secs(1), sub.recv_frame())
        .await
        .unwrap()
        .unwrap();

    // 外部取消令牌触发，立即发送 Q\n 并终止流
    root_cancel.cancel();

    let quit = timeout(Duration::from_secs(1), fixture.stdin_rx.recv())
        .await
        .unwrap()
        .unwrap();
    assert_eq!(String::from_utf8(quit).unwrap(), "Q\n");
    assert!(fixture.cancel.is_cancelled());
}

#[tokio::test]
async fn board_health_status_power_sync_endpoints_and_oneshot_snapshot() {
    let tmp = TempDir::new().unwrap();
    let paths = test_app_paths(&tmp);

    let mut snap_packet = Vec::new();
    snap_packet.extend_from_slice(&pack_frame_header(8, 1, 0, 50, STATUS_OK));
    snap_packet.extend_from_slice(b"\xff\xd8SNAP\xff\xd9");
    let snap_packet_clone = snap_packet.clone();

    let transport = MockSshTransport::new(move |target, _auth, cmd, _opts| {
        if cmd.contains("--once") {
            return Ok(ExecOutput {
                host: target.host.clone(),
                exit_code: 0,
                stdout: snap_packet_clone.clone(),
                stderr: Vec::new(),
            });
        }
        if cmd.contains("SYNCED") {
            return Ok(ExecOutput {
                host: target.host.clone(),
                exit_code: 0,
                stdout: b"SYNCED\n".to_vec(),
                stderr: Vec::new(),
            });
        }
        Ok(ExecOutput {
            host: target.host.clone(),
            exit_code: 0,
            stdout: Vec::new(),
            stderr: Vec::new(),
        })
    });

    let client = SshClient::new(
        transport.clone(),
        test_device_config_with_password(),
        test_provider_with_password(&tmp, "pw"),
    );
    let apps_mgr = BoardAppsManager::new(client.clone(), &paths);

    // 端点独立热同步
    let synced = sync_app_endpoints(
        &apps_mgr,
        "sys_monitor",
        "http://10.79.64.100:8895/api/plugins/sys_monitor/telemetry",
        &["http://192.168.1.88:8895/api/plugins/sys_monitor/telemetry".to_string()],
        None,
    )
    .await
    .unwrap();
    assert!(synced);

    // 安全电源操作（先 os.sync 再 reboot）
    apps_mgr.power_action(PowerAction::Reboot).await.unwrap();
    assert!(transport
        .calls()
        .iter()
        .any(|c| c.command.contains("os.sync()") && c.command.contains("reboot")));

    // 空闲态单帧截屏与单次 Tap 降级注入
    let mirror = MirrorSessionManager::new(client, &MirrorConfig::default(), CancellationToken::new());
    let jpeg = mirror.capture_snapshot(80).await.unwrap();
    assert_eq!(&jpeg[..], b"\xff\xd8SNAP\xff\xd9");

    mirror
        .send_touch(
            MirrorTouchEvent {
                action: MirrorTouchAction::Tap,
                x: 320,
                y: 240,
                duration_ms: Some(90),
            },
            "http",
        )
        .await
        .unwrap();
    let last = transport.calls().pop().unwrap();
    assert_eq!(
        String::from_utf8(last.stdin.unwrap()).unwrap(),
        "D 320 240\nW 90\nU\n"
    );
}

#[test]
fn inline_remote_python_scripts_preserve_indentation() {
    let launch_cmd = build_stop_foreground_script("/maixapp/apps", Some("sys_monitor"));
    assert!(
        launch_cmd.contains("try:\n    out = subprocess.check_output("),
        "launch 内联 Python 缩进缺失: {launch_cmd}"
    );
    assert!(
        launch_cmd.contains("    if alive:\n        for pid in alive:\n"),
        "launch 兜底清理分支缩进缺失: {launch_cmd}"
    );

    let desktop_cmd = build_stop_foreground_script("/maixapp/apps", None);
    assert!(
        desktop_cmd.contains("try:\n    out = subprocess.check_output("),
        "return desktop 内联 Python 缩进缺失: {desktop_cmd}"
    );
    assert!(
        desktop_cmd.contains("    if alive:\n        r = subprocess.run("),
        "return desktop launcher 重启分支缩进缺失: {desktop_cmd}"
    );

    let auth_cmd = build_authorize_key_command("root");
    assert!(
        auth_cmd.contains("if os.path.isfile(auth):\n  with open("),
        "authorize_key 内联 Python 缩进缺失: {auth_cmd}"
    );
    assert!(
        auth_cmd.contains("try:\n  os.sync()\nexcept Exception:\n  pass\n"),
        "authorize_key os.sync 块缩进缺失: {auth_cmd}"
    );
}
