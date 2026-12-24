use std::collections::BTreeMap;
use std::fs;
use std::net::{IpAddr, Ipv4Addr, SocketAddr};
use std::path::Path;
use std::sync::Arc;
use std::time::Duration;

use axum::body::Body;
use axum::extract::ConnectInfo;
use axum::http::{header, Request, StatusCode};
use pinea_daemon::{
    build_router, compute_disk_metrics, compute_memory_metrics, is_ignored_interface,
    parse_apple_gpu_ioreg, parse_nvidia_smi_csv, read_running_daemon_meta, select_primary_nic,
    serve_with_listener,
    DaemonOptions, DaemonRuntime, LogHub, SysMonitorSettings, TelemetryNicInfo,
    DAEMON_META_FILE_NAME,
};
use pinea_device::credential::MemorySecretStore;
use pinea_protocol::{AppPaths, DaemonState, LogLevel};
use serde_json::{json, Value};
use tempfile::TempDir;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::broadcast;
use tokio::time::timeout;
use tower::ServiceExt;

fn test_paths(root: &Path) -> AppPaths {
    AppPaths {
        config_dir: root.join("config"),
        data_dir: root.join("data"),
        state_dir: root.join("state"),
        cache_dir: root.join("cache"),
        logs_dir: root.join("logs"),
    }
}

fn setup_fake_builtin_plugins(root: &Path) -> std::path::PathBuf {
    let plugins_dir = root.join("plugins");
    let sys_dir = plugins_dir.join("sys_monitor");
    fs::create_dir_all(sys_dir.join("ui/dist")).unwrap();
    fs::write(
        sys_dir.join("plugin.yaml"),
        r#"
id: sys_monitor
name: 系统监控副屏
version: "0.2.0"
author: PineaDeck
description: 跨平台主机遥测
service:
  type: builtin
  kind: sys_monitor
  endpoint_path: /api/plugins/sys_monitor/telemetry
  auto_sync_endpoint: true
ui:
  entry: ui/dist/index.js
  settings_schema:
    - key: interval_s
      label: 采集周期
      type: number
      default: 1.0
      min: 0.5
      max: 10.0
    - key: host_label
      label: 主机显示名
      type: string
      default: ""
"#,
    )
    .unwrap();
    fs::write(
        sys_dir.join("ui/package.json"),
        r#"{ "name": "private-pkg" }"#,
    )
    .unwrap();
    fs::write(
        sys_dir.join("ui/dist/index.js"),
        "export default { id: 'sys_monitor', name: 'SysMonitor' };",
    )
    .unwrap();
    plugins_dir
}

async fn make_test_runtime(tmp: &TempDir) -> Arc<DaemonRuntime> {
    let paths = test_paths(tmp.path());
    let builtin_dir = setup_fake_builtin_plugins(tmp.path());
    let ssh_dir = tmp.path().join("fake_ssh");
    fs::create_dir_all(&ssh_dir).unwrap();

    let mut opts = DaemonOptions::from_paths(paths);
    opts.builtin_plugins_dir = Some(builtin_dir);
    opts.port_override = Some(8895);
    opts.secret_store = Some(Some(Arc::new(MemorySecretStore::new())));
    opts.ssh_dir_override = Some(ssh_dir);

    let runtime = DaemonRuntime::new(opts).expect("new runtime");
    runtime.start().await.expect("start runtime");
    runtime
}

fn req_with_peer(
    method: &str,
    uri: &str,
    peer_ip: Ipv4Addr,
    host_header: Option<&str>,
    origin: Option<&str>,
    sec_fetch_site: Option<&str>,
    body: Body,
) -> Request<Body> {
    let mut builder = Request::builder().method(method).uri(uri);
    if let Some(h) = host_header {
        builder = builder.header(header::HOST, h);
    }
    if let Some(o) = origin {
        builder = builder.header(header::ORIGIN, o);
    }
    if let Some(sfs) = sec_fetch_site {
        builder = builder.header("sec-fetch-site", sfs);
    }
    let mut req = builder.body(body).unwrap();
    req.extensions_mut()
        .insert(ConnectInfo(SocketAddr::new(IpAddr::V4(peer_ip), 54321)));
    req
}

#[tokio::test]
async fn loopback_security_middleware_enforces_strict_boundary() {
    let tmp = TempDir::new().unwrap();
    let runtime = make_test_runtime(&tmp).await;
    let app = build_router(Arc::clone(&runtime));

    // 1. 拒绝非回环客户端 IP 访问管控路由
    let resp = app
        .clone()
        .oneshot(req_with_peer(
            "GET",
            "/api/daemon/status",
            Ipv4Addr::new(192, 168, 1, 88),
            Some("127.0.0.1:8895"),
            None,
            None,
            Body::empty(),
        ))
        .await
        .unwrap();
    assert_eq!(resp.status(), StatusCode::FORBIDDEN);

    // 2. 拒绝伪造 Host（DNS 重绑定）
    let resp = app
        .clone()
        .oneshot(req_with_peer(
            "GET",
            "/api/plugins",
            Ipv4Addr::LOCALHOST,
            Some("evil.example:8895"),
            None,
            None,
            Body::empty(),
        ))
        .await
        .unwrap();
    assert_eq!(resp.status(), StatusCode::FORBIDDEN);

    // 3. 拒绝跨源 Origin
    let resp = app
        .clone()
        .oneshot(req_with_peer(
            "GET",
            "/api/daemon/status",
            Ipv4Addr::LOCALHOST,
            Some("127.0.0.1:8895"),
            Some("http://evil.example"),
            None,
            Body::empty(),
        ))
        .await
        .unwrap();
    assert_eq!(resp.status(), StatusCode::FORBIDDEN);

    // 4. 拒绝跨端口回环 Origin
    let resp = app
        .clone()
        .oneshot(req_with_peer(
            "GET",
            "/api/daemon/status",
            Ipv4Addr::LOCALHOST,
            Some("127.0.0.1:8895"),
            Some("http://127.0.0.1:9999"),
            None,
            Body::empty(),
        ))
        .await
        .unwrap();
    assert_eq!(resp.status(), StatusCode::FORBIDDEN);

    // 5. 拒绝 cross-site Sec-Fetch-Site
    let resp = app
        .clone()
        .oneshot(req_with_peer(
            "GET",
            "/api/config",
            Ipv4Addr::LOCALHOST,
            Some("127.0.0.1:8895"),
            Some("http://127.0.0.1:8895"),
            Some("cross-site"),
            Body::empty(),
        ))
        .await
        .unwrap();
    assert_eq!(resp.status(), StatusCode::FORBIDDEN);

    // 6. 放行合法本机回环 + 同端口 Origin + same-origin
    let resp = app
        .clone()
        .oneshot(req_with_peer(
            "GET",
            "/api/daemon/status",
            Ipv4Addr::LOCALHOST,
            Some("127.0.0.1:8895"),
            Some("http://127.0.0.1:8895"),
            Some("same-origin"),
            Body::empty(),
        ))
        .await
        .unwrap();
    assert_eq!(resp.status(), StatusCode::OK);

    // 7. 放行板端通过 USB/LAN 非回环地址访问只读遥测端点（含向后兼容 /api/telemetry）
    for endpoint in ["/api/plugins/sys_monitor/telemetry", "/api/telemetry"] {
        let resp = app
            .clone()
            .oneshot(req_with_peer(
                "GET",
                endpoint,
                Ipv4Addr::new(10, 79, 64, 1),
                Some("10.79.64.2:8895"),
                None,
                None,
                Body::empty(),
            ))
            .await
            .unwrap();
        assert_eq!(resp.status(), StatusCode::OK, "板端应能访问 {endpoint}");
    }

    runtime.shutdown().await;
}

#[tokio::test]
async fn sys_monitor_json_contract_and_hot_settings_reload() {
    let tmp = TempDir::new().unwrap();
    let runtime = make_test_runtime(&tmp).await;
    let app = build_router(Arc::clone(&runtime));

    // 热更新 sys_monitor 插件 host_label 配置
    let mut save_req = req_with_peer(
        "POST",
        "/api/plugins/sys_monitor/settings",
        Ipv4Addr::LOCALHOST,
        Some("127.0.0.1:8895"),
        None,
        None,
        Body::from(json!({ "host_label": "Studio-Mac", "interval_s": 0.5 }).to_string()),
    );
    save_req.headers_mut().insert(
        header::CONTENT_TYPE,
        "application/json".parse().unwrap(),
    );
    let save_resp = app.clone().oneshot(save_req).await.unwrap();
    assert_eq!(save_resp.status(), StatusCode::OK);

    // 拉取遥测 JSON 并逐字段断言与板端 client.py / ui.py 100% 兼容
    let resp = app
        .oneshot(req_with_peer(
            "GET",
            "/api/plugins/sys_monitor/telemetry",
            Ipv4Addr::new(10, 79, 64, 1),
            Some("10.79.64.2:8895"),
            None,
            None,
            Body::empty(),
        ))
        .await
        .unwrap();
    assert_eq!(resp.status(), StatusCode::OK);
    let body_bytes = axum::body::to_bytes(resp.into_body(), 1024 * 1024)
        .await
        .unwrap();
    let snap: Value = serde_json::from_slice(&body_bytes).unwrap();

    assert_eq!(snap["host"], json!("Studio-Mac"));
    assert!(snap["platform"].is_string());
    assert!(snap["timestamp"].is_f64());
    assert!(snap["uptime_s"].is_u64());
    assert!(snap["cpu"]["percent"].is_f64());
    assert!(snap["cpu"]["cores"].is_array());
    assert!(snap["cpu"]["core_count"].is_u64());
    assert_eq!(snap["cpu"]["load"].as_array().map(Vec::len), Some(3));
    assert!(snap["mem"]["used"].is_u64());
    assert!(snap["mem"]["total"].is_u64());
    assert!(snap["mem"]["percent"].is_f64());
    assert!(snap["mem"]["swap_used"].is_u64());
    assert!(snap["mem"]["swap_total"].is_u64());
    assert!(snap["mem"]["swap_percent"].is_f64());
    assert!(snap["net"]["primary"].is_string());
    assert!(snap["net"]["interfaces"].is_object());
    assert!(snap["disk"]["mount"].is_string());
    assert!(snap["disk"]["used"].is_u64());
    assert!(snap["disk"]["free"].is_u64());
    assert!(snap["disk"]["total"].is_u64());
    assert!(snap["disk"]["percent"].is_f64());
    assert!(snap["battery"]["present"].is_boolean());
    assert!(snap["temp"]["cpu"].is_array());
    assert!(snap["gpu"].is_array());

    runtime.shutdown().await;
}

#[test]
fn sys_monitor_pure_metrics_apfs_nic_filter_and_gpu_csv() {
    // macOS APFS 磁盘修正：使用 total - free 还原真实占用
    let darwin_disk = compute_disk_metrics(1000, 400, 120, "darwin", "/");
    assert_eq!(darwin_disk.used, 600);
    assert_eq!(darwin_disk.percent, 60.0);

    let linux_disk = compute_disk_metrics(1000, 400, 550, "linux", "/");
    assert_eq!(linux_disk.used, 550);
    assert_eq!(linux_disk.percent, 55.0);

    // 内存指标：非 macOS 平台 available 有效时使用 total - available
    let mem = compute_memory_metrics(16_000, 4_000, 10_000, "linux", 500, 2_000);
    assert_eq!(mem.used, 12_000);
    assert_eq!(mem.percent, 75.0);
    assert_eq!(mem.swap_percent, 25.0);

    // macOS 上 sysinfo 的 available 严重偏低（压缩内存导致），必须采用内核口径 used_memory
    let gib = 1024u64 * 1024 * 1024;
    let darwin_mem = compute_memory_metrics(24 * gib, 712_114_176, 18 * gib, "darwin", 0, 0);
    assert_eq!(darwin_mem.used, 18 * gib);
    assert_eq!(darwin_mem.percent, 75.0);

    // 虚拟网卡过滤与主网卡排序
    let ignored_nics = vec!["lo".into(), "utun".into(), "docker".into()];
    let ignored_ips = vec!["127.".into(), "10.79.64.".into()];
    assert!(is_ignored_interface("utun3", "192.168.1.2", &ignored_nics, &ignored_ips));
    assert!(is_ignored_interface("en5", "10.79.64.2", &ignored_nics, &ignored_ips));
    assert!(!is_ignored_interface("en0", "192.168.1.50", &ignored_nics, &ignored_ips));

    let mut ifaces = BTreeMap::new();
    ifaces.insert(
        "wlan0".into(),
        TelemetryNicInfo {
            speed_rx: 100,
            speed_tx: 50,
            ip: "192.168.1.60".into(),
        },
    );
    ifaces.insert(
        "en0".into(),
        TelemetryNicInfo {
            speed_rx: 100,
            speed_tx: 50,
            ip: "192.168.1.50".into(),
        },
    );
    let primary = select_primary_nic(&ifaces, &["en".into(), "wlan".into()]);
    assert_eq!(primary, "en0");

    // NVIDIA GPU CSV 解析
    let gpus = parse_nvidia_smi_csv("NVIDIA GeForce RTX 4090, 42, 4096, 24576, 61\n");
    assert_eq!(gpus.len(), 1);
    assert_eq!(gpus[0].name, "NVIDIA GeForce RTX 4090");
    assert_eq!(gpus[0].load, 42.0);
    assert_eq!(gpus[0].mem_used_mb, 4096);
    assert_eq!(gpus[0].temp_c, Some(61.0));

    // Apple Silicon 内置 GPU（ioreg IOAccelerator PerformanceStatistics）
    let ioreg = r#"
+-o AGXAcceleratorG16X  <class AGXAcceleratorG16X, id 0x100000597, registered, matched, active, busy 0 (12726 ms), retain 89>
    {
      "PerformanceStatistics" = {"In use system memory (driver)"=0,"Alloc system memory"=5779947520,"Tiler Utilization %"=9,"Device Utilization %"=37,"In use system memory"=2088353792}
      "model" = "Apple M4 Pro"
    }
"#;
    let apple = parse_apple_gpu_ioreg(ioreg, 24 * 1024 * 1024 * 1024);
    assert_eq!(apple.len(), 1);
    assert_eq!(apple[0].name, "Apple M4 Pro");
    assert_eq!(apple[0].load, 37.0);
    assert_eq!(apple[0].mem_used_mb, 2088353792 / (1024 * 1024));
    assert_eq!(apple[0].mem_total_mb, 24 * 1024);
    assert!(apple[0].temp_c.is_none());

    // 兼容键值等号两侧空格、避免误读 driver 键，且跳过无利用率的 IOAccelerator 条目
    let spaced_ioreg = r#"
+-o AGXAcceleratorG16X  <class AGXAcceleratorG16X>
    {
      "PerformanceStatistics" = {"In use system memory (driver)" = 999, "Device Utilization %" = 12.5, "In use system memory" = 1048576}
      "model" = "Apple M4 Pro"
    }
+-o DisplayAccelerator  <class IOAccelerator>
    {
      "model" = "Dummy Display"
    }
"#;
    let spaced = parse_apple_gpu_ioreg(spaced_ioreg, 8 * 1024 * 1024 * 1024);
    assert_eq!(spaced.len(), 1);
    assert_eq!(spaced[0].name, "Apple M4 Pro");
    assert_eq!(spaced[0].load, 12.5);
    assert_eq!(spaced[0].mem_used_mb, 1);
    assert_eq!(spaced[0].mem_total_mb, 8 * 1024);

    // 采样设置解析：空白裁剪、非法/空列表回退默认、interval 钳制到 [0.5, 10]
    let settings = SysMonitorSettings::from_json(&json!({
        "interval_s": 0.1,
        "host_label": "  DemoHost ",
        "preferred_nic_prefixes": ["", " en0 ", "  "],
        "ignored_nic_prefixes": ["utun"],
        "ignored_ip_prefixes": ["192.168.", "  ", "10."]
    }));
    assert_eq!(settings.interval_s, 0.5);
    assert_eq!(settings.host_label, "DemoHost");
    assert_eq!(settings.preferred_nic_prefixes, vec!["en0".to_string()]);
    assert_eq!(settings.ignored_nic_prefixes, vec!["utun".to_string()]);
    assert_eq!(
        settings.ignored_ip_prefixes,
        vec!["192.168.".to_string(), "10.".to_string()]
    );
    let defaults = SysMonitorSettings::from_json(&json!({
        "interval_s": "invalid",
        "preferred_nic_prefixes": [],
        "ignored_nic_prefixes": ["", " "]
    }));
    assert_eq!(defaults.interval_s, 1.0);
    assert!(defaults.preferred_nic_prefixes.iter().any(|p| p == "en"));
    assert!(defaults.ignored_nic_prefixes.iter().any(|p| p == "utun"));
    assert!(defaults.ignored_ip_prefixes.iter().any(|p| p == "127."));
}

#[tokio::test]
async fn daemon_state_machine_runtime_meta_secret_safety_and_ui_esm_assets() {
    let tmp = TempDir::new().unwrap();
    let runtime = make_test_runtime(&tmp).await;

    // 1. 运行态锁文件存在且包含正确元信息
    assert_eq!(runtime.state(), DaemonState::Running);
    let meta = read_running_daemon_meta(runtime.paths()).expect("daemon.json present");
    assert_eq!(meta.pid, std::process::id());
    assert_eq!(meta.http_port, 8895);

    let app = build_router(Arc::clone(&runtime));

    // 2. 动态插件 ESM 静态资产返回正确 JS MIME，资产根目录已收紧至 ui/dist，package.json 与路径穿越均被拦截
    let js_resp = app
        .clone()
        .oneshot(req_with_peer(
            "GET",
            "/api/plugins/sys_monitor/ui/index.js",
            Ipv4Addr::LOCALHOST,
            Some("127.0.0.1:8895"),
            None,
            None,
            Body::empty(),
        ))
        .await
        .unwrap();
    assert_eq!(js_resp.status(), StatusCode::OK);
    assert_eq!(
        js_resp.headers().get(header::CONTENT_TYPE).unwrap(),
        "application/javascript; charset=utf-8"
    );

    let pkg_resp = app
        .clone()
        .oneshot(req_with_peer(
            "GET",
            "/api/plugins/sys_monitor/ui/package.json",
            Ipv4Addr::LOCALHOST,
            Some("127.0.0.1:8895"),
            None,
            None,
            Body::empty(),
        ))
        .await
        .unwrap();
    assert_eq!(pkg_resp.status(), StatusCode::NOT_FOUND);

    // 日志真实落盘在 <logs_dir>/daemon.log，而非 <state_dir>/logs/daemon.log
    assert_eq!(
        runtime.log_hub().log_file_path(),
        runtime.paths().daemon_log_file()
    );
    assert!(runtime.paths().daemon_log_file().is_file());
    assert!(!runtime.paths().state_dir.join("logs/daemon.log").exists());

    let traversal_resp = app
        .clone()
        .oneshot(req_with_peer(
            "GET",
            "/api/plugins/sys_monitor/ui/..%2Fplugin.yaml",
            Ipv4Addr::LOCALHOST,
            Some("127.0.0.1:8895"),
            None,
            None,
            Body::empty(),
        ))
        .await
        .unwrap();
    assert!(
        traversal_resp.status() == StatusCode::FORBIDDEN
            || traversal_resp.status() == StatusCode::NOT_FOUND
    );

    // 3. 凭据零落盘校验：设置密码后，config.yaml、credential/status 与 diagnostics 均不含明文密码
    let secret_pwd = "SUPER_SECRET_PASS_9988";
    let mut pwd_req = req_with_peer(
        "POST",
        "/api/board/credential/password",
        Ipv4Addr::LOCALHOST,
        Some("127.0.0.1:8895"),
        None,
        None,
        Body::from(json!({ "password": secret_pwd, "persist_keychain": true }).to_string()),
    );
    pwd_req.headers_mut().insert(
        header::CONTENT_TYPE,
        "application/json".parse().unwrap(),
    );
    let pwd_resp = app.clone().oneshot(pwd_req).await.unwrap();
    assert_eq!(pwd_resp.status(), StatusCode::OK);
    let pwd_body = axum::body::to_bytes(pwd_resp.into_body(), 64 * 1024)
        .await
        .unwrap();
    let pwd_text = String::from_utf8_lossy(&pwd_body);
    assert!(!pwd_text.contains(secret_pwd));
    let pwd_json: Value = serde_json::from_slice(&pwd_body).unwrap();
    assert_eq!(pwd_json["has_memory_password"], json!(true));
    assert_eq!(pwd_json["has_keychain_password"], json!(true));

    let diag_resp = app
        .oneshot(req_with_peer(
            "GET",
            "/api/diagnostics",
            Ipv4Addr::LOCALHOST,
            Some("127.0.0.1:8895"),
            None,
            None,
            Body::empty(),
        ))
        .await
        .unwrap();
    let diag_body = axum::body::to_bytes(diag_resp.into_body(), 256 * 1024)
        .await
        .unwrap();
    assert!(!String::from_utf8_lossy(&diag_body).contains(secret_pwd));

    let cfg_disk = fs::read_to_string(runtime.paths().config_file()).unwrap();
    assert!(!cfg_disk.contains(secret_pwd));

    // 4. 优雅停机后状态切换为 Stopped 且 daemon.json 被干净移除
    let meta_path = runtime.paths().state_dir.join(DAEMON_META_FILE_NAME);
    assert!(meta_path.is_file());
    runtime.shutdown().await;
    assert_eq!(runtime.state(), DaemonState::Stopped);
    assert!(!meta_path.exists());
}

#[test]
fn log_hub_ring_buffer_and_file_rotation() {
    let tmp = TempDir::new().unwrap();
    let log_file = tmp.path().join("logs/daemon.log");
    let (event_tx, _) = broadcast::channel(64);
    let hub = LogHub::with_options(log_file.clone(), 20, 1024, 2, event_tx);

    for idx in 0..45 {
        hub.record(
            LogLevel::Info,
            "daemon",
            None,
            format!("轮转测试日志条目 #{idx} - {}", "x".repeat(48)),
        );
    }

    // 环形缓冲严格有界
    let recent = hub.recent(100);
    assert_eq!(recent.len(), 20);
    assert!(recent.last().unwrap().message.contains("#44"));

    // 轮转文件已生成
    assert!(log_file.is_file());
    assert!(tmp.path().join("logs/daemon.log.1").is_file());
}

#[tokio::test]
async fn websocket_events_streams_initial_and_live_events_and_enforces_origin() {
    let tmp = TempDir::new().unwrap();
    let paths = test_paths(tmp.path());
    let mut opts = DaemonOptions::from_paths(paths);
    opts.builtin_plugins_dir = Some(setup_fake_builtin_plugins(tmp.path()));
    opts.secret_store = Some(Some(Arc::new(MemorySecretStore::new())));

    let runtime = DaemonRuntime::new(opts).unwrap();
    runtime.start().await.unwrap();

    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let rt_serve = Arc::clone(&runtime);
    let server_task = tokio::spawn(async move {
        let _ = serve_with_listener(rt_serve, listener).await;
    });

    // 1. 缺少 Origin 的 WS 握手应被拒绝（403）
    {
        let mut stream = TcpStream::connect(addr).await.unwrap();
        let req = format!(
            "GET /api/events HTTP/1.1\r\nHost: 127.0.0.1:{}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n",
            addr.port()
        );
        stream.write_all(req.as_bytes()).await.unwrap();
        let mut buf = [0u8; 256];
        let n = timeout(Duration::from_secs(2), stream.read(&mut buf))
            .await
            .unwrap()
            .unwrap();
        let resp_head = String::from_utf8_lossy(&buf[..n]);
        assert!(resp_head.contains("403"), "缺少 Origin 应返回 403，实际: {resp_head}");
    }

    // 2. 携带合法同端口回环 Origin 的 WS 握手成功并接收初始快照 + 实时日志事件
    {
        let mut stream = TcpStream::connect(addr).await.unwrap();
        let req = format!(
            "GET /api/events HTTP/1.1\r\nHost: 127.0.0.1:{}\r\nOrigin: http://127.0.0.1:{}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n",
            addr.port(),
            addr.port()
        );
        stream.write_all(req.as_bytes()).await.unwrap();

        let mut raw = Vec::new();
        let mut tmp_buf = [0u8; 1024];
        let header_end = timeout(Duration::from_secs(2), async {
            loop {
                let n = stream.read(&mut tmp_buf).await.unwrap();
                assert!(n > 0);
                raw.extend_from_slice(&tmp_buf[..n]);
                if let Some(pos) = raw.windows(4).position(|w| w == b"\r\n\r\n") {
                    return pos + 4;
                }
            }
        })
        .await
        .unwrap();

        let head = String::from_utf8_lossy(&raw[..header_end]);
        assert!(head.contains("101 Switching Protocols"), "应完成 WS 升级，实际: {head}");

        let mut remaining = raw[header_end..].to_vec();
        let first_text = read_ws_text_frame(&mut stream, &mut remaining).await;
        let first_json: Value = serde_json::from_str(&first_text).unwrap();
        assert_eq!(first_json["type"], json!("daemon_state_changed"));

        // 触发一条新日志，验证 WS 实时收到 log_appended 事件
        runtime.log_hub().info("daemon", "WS_LIVE_EVENT_PING");
        let second_text = read_ws_text_frame(&mut stream, &mut remaining).await;
        let second_json: Value = serde_json::from_str(&second_text).unwrap();
        assert_eq!(second_json["type"], json!("log_appended"));
        assert_eq!(second_json["payload"]["message"], json!("WS_LIVE_EVENT_PING"));
    }

    // 3. 携带 Tauri 专属可信 Origin 的 WS 握手应成功放行
    {
        let mut stream = TcpStream::connect(addr).await.unwrap();
        let req = format!(
            "GET /api/events HTTP/1.1\r\nHost: 127.0.0.1:{}\r\nOrigin: tauri://localhost\r\nSec-Fetch-Site: cross-site\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n",
            addr.port()
        );
        stream.write_all(req.as_bytes()).await.unwrap();
        let mut buf = [0u8; 512];
        let n = timeout(Duration::from_secs(2), stream.read(&mut buf))
            .await
            .unwrap()
            .unwrap();
        let resp_head = String::from_utf8_lossy(&buf[..n]);
        assert!(
            resp_head.contains("101 Switching Protocols"),
            "Tauri WebView Origin 应完成 WS 升级，实际: {resp_head}"
        );
    }

    runtime.shutdown().await;
    let _ = timeout(Duration::from_secs(2), server_task).await;
}

#[tokio::test]
async fn tauri_origins_cors_preflight_and_evil_origin_rejection() {
    let tmp = TempDir::new().unwrap();
    let runtime = make_test_runtime(&tmp).await;
    let app = build_router(Arc::clone(&runtime));

    // 1. 放行全部 Tauri v2 跨平台可信源，且精确回显 Access-Control-Allow-Origin（严禁通配符 *）
    for trusted_origin in [
        "tauri://localhost",
        "http://tauri.localhost",
        "https://tauri.localhost",
    ] {
        // 动态 ESM 插件模块加载
        let esm_resp = app
            .clone()
            .oneshot(req_with_peer(
                "GET",
                "/api/plugins/sys_monitor/ui/index.js",
                Ipv4Addr::LOCALHOST,
                Some("127.0.0.1:8895"),
                Some(trusted_origin),
                Some("cross-site"),
                Body::empty(),
            ))
            .await
            .unwrap();
        assert_eq!(esm_resp.status(), StatusCode::OK);
        assert_eq!(
            esm_resp
                .headers()
                .get(header::ACCESS_CONTROL_ALLOW_ORIGIN)
                .and_then(|v| v.to_str().ok()),
            Some(trusted_origin)
        );
        assert_eq!(
            esm_resp
                .headers()
                .get(header::VARY)
                .and_then(|v| v.to_str().ok()),
            Some("Origin")
        );

        // OPTIONS 预检请求
        let preflight_resp = app
            .clone()
            .oneshot(req_with_peer(
                "OPTIONS",
                "/api/plugins/sys_monitor/settings",
                Ipv4Addr::LOCALHOST,
                Some("127.0.0.1:8895"),
                Some(trusted_origin),
                Some("cross-site"),
                Body::empty(),
            ))
            .await
            .unwrap();
        assert_eq!(preflight_resp.status(), StatusCode::NO_CONTENT);
        assert_eq!(
            preflight_resp
                .headers()
                .get(header::ACCESS_CONTROL_ALLOW_ORIGIN)
                .and_then(|v| v.to_str().ok()),
            Some(trusted_origin)
        );
        assert!(preflight_resp
            .headers()
            .contains_key(header::ACCESS_CONTROL_ALLOW_METHODS));

        // 公开遥测端点对本机 Tauri 源同样返回精确 CORS 头
        let telemetry_resp = app
            .clone()
            .oneshot(req_with_peer(
                "GET",
                "/api/plugins/sys_monitor/telemetry",
                Ipv4Addr::LOCALHOST,
                Some("127.0.0.1:8895"),
                Some(trusted_origin),
                Some("cross-site"),
                Body::empty(),
            ))
            .await
            .unwrap();
        assert_eq!(telemetry_resp.status(), StatusCode::OK);
        assert_eq!(
            telemetry_resp
                .headers()
                .get(header::ACCESS_CONTROL_ALLOW_ORIGIN)
                .and_then(|v| v.to_str().ok()),
            Some(trusted_origin)
        );
    }

    // 2. 严格拒绝普通外域、伪造 Tauri 子域及非回环 IP 携带 Tauri Origin
    for bad_origin in [
        "https://evil.example",
        "http://evil.example:8895",
        "tauri://evil.localhost",
        "http://tauri.localhost.evil.example",
    ] {
        let resp = app
            .clone()
            .oneshot(req_with_peer(
                "GET",
                "/api/plugins/sys_monitor/ui/index.js",
                Ipv4Addr::LOCALHOST,
                Some("127.0.0.1:8895"),
                Some(bad_origin),
                Some("cross-site"),
                Body::empty(),
            ))
            .await
            .unwrap();
        assert_eq!(resp.status(), StatusCode::FORBIDDEN);
        assert!(!resp
            .headers()
            .contains_key(header::ACCESS_CONTROL_ALLOW_ORIGIN));

        let preflight_resp = app
            .clone()
            .oneshot(req_with_peer(
                "OPTIONS",
                "/api/plugins/sys_monitor/settings",
                Ipv4Addr::LOCALHOST,
                Some("127.0.0.1:8895"),
                Some(bad_origin),
                Some("cross-site"),
                Body::empty(),
            ))
            .await
            .unwrap();
        assert_eq!(preflight_resp.status(), StatusCode::FORBIDDEN);
        assert!(!preflight_resp
            .headers()
            .contains_key(header::ACCESS_CONTROL_ALLOW_ORIGIN));

        // 公开遥测端点绝不向外域泄露 CORS 头
        let pub_resp = app
            .clone()
            .oneshot(req_with_peer(
                "GET",
                "/api/plugins/sys_monitor/telemetry",
                Ipv4Addr::LOCALHOST,
                Some("127.0.0.1:8895"),
                Some(bad_origin),
                Some("cross-site"),
                Body::empty(),
            ))
            .await
            .unwrap();
        assert!(!pub_resp
            .headers()
            .contains_key(header::ACCESS_CONTROL_ALLOW_ORIGIN));
    }

    // 3. 非回环客户端即便伪造 Tauri Origin 依然被严格拦截
    let remote_tauri = app
        .clone()
        .oneshot(req_with_peer(
            "GET",
            "/api/daemon/status",
            Ipv4Addr::new(192, 168, 1, 99),
            Some("127.0.0.1:8895"),
            Some("tauri://localhost"),
            Some("cross-site"),
            Body::empty(),
        ))
        .await
        .unwrap();
    assert_eq!(remote_tauri.status(), StatusCode::FORBIDDEN);

    // 4. Tauri WebView <img> GET 子资源（无 Origin，携带 Tauri Referer + cross-site）放行
    let mut img_req = req_with_peer(
        "GET",
        "/api/board/mirror/status",
        Ipv4Addr::LOCALHOST,
        Some("127.0.0.1:8895"),
        None,
        Some("cross-site"),
        Body::empty(),
    );
    img_req.headers_mut().insert(
        header::REFERER,
        "http://tauri.localhost/index.html".parse().unwrap(),
    );
    let img_resp = app.clone().oneshot(img_req).await.unwrap();
    assert_eq!(img_resp.status(), StatusCode::OK);

    // 5. POST 请求伪造 Referer 但无合法 Origin + cross-site 仍被拦截
    let mut post_req = req_with_peer(
        "POST",
        "/api/board/disconnect",
        Ipv4Addr::LOCALHOST,
        Some("127.0.0.1:8895"),
        None,
        Some("cross-site"),
        Body::empty(),
    );
    post_req.headers_mut().insert(
        header::REFERER,
        "http://tauri.localhost/index.html".parse().unwrap(),
    );
    let post_resp = app.clone().oneshot(post_req).await.unwrap();
    assert_eq!(post_resp.status(), StatusCode::FORBIDDEN);

    // 6. Windows Tauri (`https://tauri.localhost` -> `http://127.0.0.1`) `<img>` 降级剥离 Referer：
    //    对只读媒体 GET 路径携带 `Sec-Fetch-Dest: image` 且无非可信 Origin/Referer 予以放行（不再 403）
    for media_path in [
        "/api/board/apps/sys_monitor/icon",
        "/api/board/mirror/snapshot",
    ] {
        let mut win_img_req = req_with_peer(
            "GET",
            media_path,
            Ipv4Addr::LOCALHOST,
            Some("127.0.0.1:8895"),
            None,
            Some("cross-site"),
            Body::empty(),
        );
        win_img_req
            .headers_mut()
            .insert("sec-fetch-dest", "image".parse().unwrap());
        let win_img_resp = app.clone().oneshot(win_img_req).await.unwrap();
        assert_ne!(
            win_img_resp.status(),
            StatusCode::FORBIDDEN,
            "Windows Tauri <img> 加载 {media_path} 不得被回环中间件 403 拦截"
        );
    }

    // 7. 即使带 `Sec-Fetch-Dest: image`，非媒体管控路由、POST 写操作、恶意 Origin 或恶意 Referer 仍必须 403
    let mut non_media_img_req = req_with_peer(
        "GET",
        "/api/daemon/status",
        Ipv4Addr::LOCALHOST,
        Some("127.0.0.1:8895"),
        None,
        Some("cross-site"),
        Body::empty(),
    );
    non_media_img_req
        .headers_mut()
        .insert("sec-fetch-dest", "image".parse().unwrap());
    assert_eq!(
        app.clone().oneshot(non_media_img_req).await.unwrap().status(),
        StatusCode::FORBIDDEN
    );

    let mut evil_ref_img_req = req_with_peer(
        "GET",
        "/api/board/apps/sys_monitor/icon",
        Ipv4Addr::LOCALHOST,
        Some("127.0.0.1:8895"),
        None,
        Some("cross-site"),
        Body::empty(),
    );
    evil_ref_img_req
        .headers_mut()
        .insert("sec-fetch-dest", "image".parse().unwrap());
    evil_ref_img_req.headers_mut().insert(
        header::REFERER,
        "https://evil.example/steal.html".parse().unwrap(),
    );
    assert_eq!(
        app.clone().oneshot(evil_ref_img_req).await.unwrap().status(),
        StatusCode::FORBIDDEN
    );

    let mut evil_origin_img_req = req_with_peer(
        "GET",
        "/api/board/apps/sys_monitor/icon",
        Ipv4Addr::LOCALHOST,
        Some("127.0.0.1:8895"),
        Some("https://evil.example"),
        Some("cross-site"),
        Body::empty(),
    );
    evil_origin_img_req
        .headers_mut()
        .insert("sec-fetch-dest", "image".parse().unwrap());
    assert_eq!(
        app.clone().oneshot(evil_origin_img_req).await.unwrap().status(),
        StatusCode::FORBIDDEN
    );

    let mut post_img_req = req_with_peer(
        "POST",
        "/api/board/disconnect",
        Ipv4Addr::LOCALHOST,
        Some("127.0.0.1:8895"),
        None,
        Some("cross-site"),
        Body::empty(),
    );
    post_img_req
        .headers_mut()
        .insert("sec-fetch-dest", "image".parse().unwrap());
    assert_eq!(
        app.oneshot(post_img_req).await.unwrap().status(),
        StatusCode::FORBIDDEN
    );

    runtime.shutdown().await;
}

#[tokio::test]
async fn reload_plugins_from_disk_picks_up_external_plugins_without_restart() {
    let tmp = TempDir::new().unwrap();
    let runtime = make_test_runtime(&tmp).await;
    let app = build_router(Arc::clone(&runtime));

    // 启动后再在磁盘新增外部插件目录并改写 <config_dir>/config.yaml
    let ext_dir = tmp.path().join("disk_ext_plugin");
    fs::create_dir_all(ext_dir.join("ui/dist")).unwrap();
    fs::write(
        ext_dir.join("plugin.yaml"),
        r#"
id: disk_demo
name: 磁盘热发现外部插件
version: "0.1.0"
ui:
  entry: ui/dist/index.js
"#,
    )
    .unwrap();
    fs::write(
        ext_dir.join("ui/dist/index.js"),
        "export default { id: 'disk_demo' };",
    )
    .unwrap();

    let mut cfg = runtime.config();
    cfg.external_plugins.push(pinea_protocol::ExternalPluginEntry {
        path: ext_dir.to_string_lossy().into_owned(),
        ..Default::default()
    });
    pinea_daemon::save_config_file(runtime.paths(), &cfg).unwrap();

    // 不重启守护进程，仅调用 POST /api/plugins/reload 即应从磁盘发现新插件
    let reload_resp = app
        .oneshot(req_with_peer(
            "POST",
            "/api/plugins/reload",
            Ipv4Addr::LOCALHOST,
            Some("127.0.0.1:8895"),
            None,
            None,
            Body::empty(),
        ))
        .await
        .unwrap();
    assert_eq!(reload_resp.status(), StatusCode::OK);
    let body = axum::body::to_bytes(reload_resp.into_body(), 256 * 1024)
        .await
        .unwrap();
    let plugins: Vec<Value> = serde_json::from_slice(&body).unwrap();
    assert!(
        plugins.iter().any(|p| p["id"] == json!("disk_demo")),
        "重载后应立刻发现磁盘 config.yaml 中新注册的 disk_demo 插件"
    );
    assert_eq!(runtime.config().external_plugins.len(), 1);

    runtime.shutdown().await;
}

#[tokio::test]
async fn device_connect_respects_preferred_host_over_usb_priority() {
    use async_trait::async_trait;
    use pinea_device::ssh::{ExecOptions, ExecOutput, SshAuth, SshStream, SshTarget, SshTransport};
    use pinea_device::DeviceResult;

    struct EchoHostTransport;

    #[async_trait]
    impl SshTransport for EchoHostTransport {
        async fn exec(
            &self,
            target: &SshTarget,
            _auth: &SshAuth,
            _command: &str,
            _options: ExecOptions,
        ) -> DeviceResult<ExecOutput> {
            Ok(ExecOutput {
                host: target.host.clone(),
                exit_code: 0,
                stdout: b"__PINEA_OK__\n".to_vec(),
                stderr: Vec::new(),
            })
        }

        async fn open_stream(
            &self,
            _target: &SshTarget,
            _auth: &SshAuth,
            _command: &str,
        ) -> DeviceResult<SshStream> {
            unreachable!("not used in connect test")
        }
    }

    let tmp = TempDir::new().unwrap();
    let paths = test_paths(tmp.path());
    let ssh_dir = tmp.path().join("fake_ssh");
    fs::create_dir_all(&ssh_dir).unwrap();
    fs::write(ssh_dir.join("id_ed25519"), "FAKE_PRIV").unwrap();

    let mut opts = DaemonOptions::from_paths(paths);
    opts.builtin_plugins_dir = Some(setup_fake_builtin_plugins(tmp.path()));
    opts.secret_store = Some(Some(Arc::new(MemorySecretStore::new())));
    opts.ssh_dir_override = Some(ssh_dir);
    opts.ssh_transport = Some(Arc::new(EchoHostTransport));

    let runtime = DaemonRuntime::new(opts).unwrap();
    runtime.start().await.unwrap();

    runtime.set_bound_http_addr("[::1]:18001".parse().unwrap());
    // 默认配置 hosts 为 ["10.79.64.1"]；显式指定 LAN 主机时必须优先直连该主机，不被 USB 强插队
    let res = runtime
        .scan_or_connect_device(Some("192.168.1.50"))
        .await
        .unwrap();
    assert!(res.endpoints.is_empty());
    runtime
        .update_config(pinea_daemon::ConfigPatch {
            theme: Some(pinea_protocol::ThemeMode::Dark),
            ..Default::default()
        })
        .await
        .unwrap();
    let disk = pinea_daemon::load_or_bootstrap_config(&test_paths(tmp.path())).unwrap();
    assert!(!disk.board.hosts.iter().any(|host| host == "192.168.1.50"));
    assert_eq!(res.board.active_host.as_deref(), Some("192.168.1.50"));
    assert_eq!(
        runtime.config().board.hosts.first().map(String::as_str),
        Some("192.168.1.50")
    );

    runtime.shutdown().await;
}

async fn read_ws_text_frame(stream: &mut TcpStream, buf: &mut Vec<u8>) -> String {
    let mut chunk = [0u8; 1024];
    timeout(Duration::from_secs(3), async {
        loop {
            if buf.len() >= 2 {
                let b1 = buf[1];
                let len7 = (b1 & 0x7f) as usize;
                let (payload_len, header_len) = if len7 < 126 {
                    (len7, 2)
                } else if len7 == 126 {
                    if buf.len() < 4 {
                        let n = stream.read(&mut chunk).await.unwrap();
                        buf.extend_from_slice(&chunk[..n]);
                        continue;
                    }
                    (u16::from_be_bytes([buf[2], buf[3]]) as usize, 4)
                } else {
                    if buf.len() < 10 {
                        let n = stream.read(&mut chunk).await.unwrap();
                        buf.extend_from_slice(&chunk[..n]);
                        continue;
                    }
                    let mut len_bytes = [0u8; 8];
                    len_bytes.copy_from_slice(&buf[2..10]);
                    (u64::from_be_bytes(len_bytes) as usize, 10)
                };

                if buf.len() >= header_len + payload_len {
                    let payload = buf[header_len..header_len + payload_len].to_vec();
                    buf.drain(..header_len + payload_len);
                    return String::from_utf8(payload).unwrap();
                }
            }
            let n = stream.read(&mut chunk).await.unwrap();
            assert!(n > 0, "WS 连接提前断开");
            buf.extend_from_slice(&chunk[..n]);
        }
    })
    .await
    .unwrap()
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn concurrent_config_updates_preserve_other_fields_and_ignore_runtime_overrides() {
    use pinea_daemon::{load_or_bootstrap_config, ConfigPatch};
    use pinea_protocol::{PineaConfig, ThemeMode};
    let tmp = TempDir::new().unwrap();
    let paths = test_paths(tmp.path());
    let mut opts = DaemonOptions::from_paths(paths.clone());
    opts.host_override = Some("127.0.0.1".into());
    opts.port_override = Some(19001);
    let first = DaemonRuntime::new(opts).unwrap();
    let second = DaemonRuntime::new(DaemonOptions::from_paths(paths.clone())).unwrap();
    assert_eq!(first.bind_host(), "127.0.0.1");
    assert_eq!(first.http_port(), 19001);
    let mut jobs = Vec::new();
    for i in 0..16 {
        let rt = if i % 2 == 0 {
            first.clone()
        } else {
            second.clone()
        };
        jobs.push(tokio::spawn(async move {
            let mut patch = ConfigPatch::default();
            if i % 2 == 0 {
                patch.theme = Some(ThemeMode::Dark);
            } else {
                let mut tray = rt.config().tray;
                tray.start_minimized = true;
                patch.tray = Some(tray);
            }
            rt.update_config(patch).await.unwrap();
        }));
    }
    for job in jobs {
        job.await.unwrap();
    }
    let saved = load_or_bootstrap_config(&paths).unwrap();
    assert_eq!(saved.server, PineaConfig::default().server);
    assert_eq!(saved.theme, ThemeMode::Dark);
    assert!(saved.tray.start_minimized);
}

#[tokio::test]
async fn broken_plugin_can_be_removed_by_its_displayed_id() {
    let tmp = TempDir::new().unwrap();
    let runtime = make_test_runtime(&tmp).await;
    let list = runtime
        .add_external_plugin(pinea_protocol::ExternalPluginEntry {
            path: tmp.path().join("missing").to_string_lossy().into_owned(),
            ..Default::default()
        })
        .await
        .unwrap();
    let broken = list
        .iter()
        .find(|p| p.runtime.source == pinea_protocol::PluginSource::External)
        .unwrap();
    assert!(runtime.remove_external_plugin("sys_monitor").await.is_err());
    runtime
        .remove_external_plugin(&broken.runtime.id)
        .await
        .unwrap();
    assert!(runtime.config().external_plugins.is_empty());
    runtime.shutdown().await;
}

#[tokio::test]
async fn keychain_failure_is_not_reported_as_absence_or_success() {
    use pinea_device::{DeviceError, DeviceResult, SecretStore};
    use pinea_protocol::SshRuntimeCredential;
    struct Locked;
    impl SecretStore for Locked {
        fn get_password(&self, _: &str, _: &str) -> DeviceResult<Option<SshRuntimeCredential>> {
            Err(DeviceError::Credential("locked".into()))
        }
        fn set_password(&self, _: &str, _: &str, _: &SshRuntimeCredential) -> DeviceResult<()> {
            unreachable!()
        }
        fn delete_password(&self, _: &str, _: &str) -> DeviceResult<()> {
            Err(DeviceError::Credential("delete denied".into()))
        }
    }
    let tmp = TempDir::new().unwrap();
    let mut opts = DaemonOptions::from_paths(test_paths(tmp.path()));
    opts.secret_store = Some(Some(Arc::new(Locked)));
    let runtime = DaemonRuntime::new(opts).unwrap();
    assert!(runtime
        .credential_status()
        .unwrap_err()
        .to_string()
        .contains("locked"));
    let receipt = runtime
        .set_runtime_password("temporary".into(), false)
        .unwrap();
    assert!(receipt.has_memory_password);
    assert_eq!(receipt.has_keychain_password, None);
    assert!(runtime
        .clear_runtime_password()
        .unwrap_err()
        .to_string()
        .contains("delete denied"));
}

#[tokio::test]
async fn local_overrides_cannot_silently_redirect_config_updates() {
    use pinea_daemon::ConfigPatch;
    let tmp = TempDir::new().unwrap();
    let paths = test_paths(tmp.path());
    let runtime = DaemonRuntime::new(DaemonOptions::from_paths(paths.clone())).unwrap();
    let before = fs::read(paths.config_file()).unwrap();
    fs::write(
        paths.local_config_file(),
        "board:\n  user: fixed\nexternal_plugins: []\n",
    )
    .unwrap();
    let mut board = runtime.config().board;
    board.user = "requested".into();
    assert!(runtime
        .update_config(ConfigPatch {
            board: Some(board),
            ..Default::default()
        })
        .await
        .is_err());
    assert!(runtime
        .add_external_plugin(pinea_protocol::ExternalPluginEntry {
            path: tmp.path().join("plugin").to_string_lossy().into_owned(),
            ..Default::default()
        })
        .await
        .is_err());
    assert_eq!(fs::read(paths.config_file()).unwrap(), before);
}
