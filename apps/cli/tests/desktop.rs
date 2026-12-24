use std::{fs, net::TcpListener, path::Path, process::Stdio, time::Duration};

use serde_json::{json, Value};
use tempfile::TempDir;
use tokio::{
    io::{AsyncBufReadExt, BufReader},
    process::Command,
    time::timeout,
};

fn prepare(home: &Path, port: u16) {
    for dir in ["config", "state", "renderer/assets", "plugins"] {
        fs::create_dir_all(home.join(dir)).unwrap();
    }
    fs::write(
        home.join("config/config.yaml"),
        format!("server:\n  host: 127.0.0.1\n  port: {port}\n"),
    )
    .unwrap();
    fs::write(home.join("renderer/index.html"), "WORKBENCH").unwrap();
    fs::write(home.join("renderer/assets/app.js"), "MAIN").unwrap();
    fs::write(home.join("renderer/assets/secret.yaml"), "PRIVATE").unwrap();
}

async fn exercise(conflict: bool) {
    let home = TempDir::new().unwrap();
    let probe = TcpListener::bind("127.0.0.1:0").unwrap();
    let port = probe.local_addr().unwrap().port();
    let meta = home.path().join("state/daemon.json");
    prepare(home.path(), port);
    if conflict {
        fs::write(&meta, "external instance").unwrap();
    } else {
        drop(probe);
    }
    let mut command = Command::new(env!("CARGO_BIN_EXE_pinea"));
    for key in std::env::vars_os().map(|(key, _)| key) {
        if key.to_string_lossy().starts_with("PINEA_DECK_") {
            command.env_remove(key);
        }
    }
    let mut child = command
        .env("PINEA_DECK_HOME", home.path())
        .args(["desktop", "--resources"])
        .arg(home.path())
        .arg("--renderer")
        .arg(home.path().join("renderer"))
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .kill_on_drop(true)
        .spawn()
        .unwrap();
    let mut lines = BufReader::new(child.stdout.take().unwrap()).lines();
    let frame: Value = serde_json::from_str(&lines.next_line().await.unwrap().unwrap()).unwrap();
    assert_eq!(frame["pid"], child.id().unwrap());
    let actual = frame["port"].as_u64().unwrap();
    assert_eq!(u64::from(port) != actual, conflict);
    // Only an instance using the standard daemon.json may hold its lock.
    let lock = fs::File::options()
        .read(true)
        .write(true)
        .open(home.path().join("state/daemon.lock"))
        .unwrap();
    assert_eq!(lock.try_lock().is_ok(), conflict);
    drop(lock);
    assert_eq!(frame["tray"]["enabled"], true);
    assert!(!frame.to_string().contains("password"));
    let origin = format!("http://127.0.0.1:{actual}");
    let http = reqwest::Client::builder().no_proxy().build().unwrap();
    let response = http.get(&origin).send().await.unwrap();
    assert!(response.headers()["content-security-policy"]
        .to_str()
        .unwrap()
        .contains("script-src 'self'"));
    assert_eq!(response.text().await.unwrap(), "WORKBENCH");
    let asset = format!("{origin}/assets/app.js");
    assert_eq!(
        http.get(&asset).send().await.unwrap().text().await.unwrap(),
        "MAIN"
    );
    for path in ["/", "/assets/app.js", "/api/config"] {
        let resp = http
            .get(format!("{origin}{path}"))
            .header("Sec-Fetch-Site", "same-site")
            .send()
            .await
            .unwrap();
        assert_eq!(resp.status(), 403);
    }
    for path in [
        "/assets/secret.yaml",
        "/config/config.yaml",
        "/assets/..%2Findex.html",
    ] {
        let resp = http.get(format!("{origin}{path}")).send().await.unwrap();
        assert!(!resp.status().is_success());
    }
    let url = format!("{origin}/api/config");
    let updated = http
        .put(&url)
        .json(&json!({"tray":{"enabled":false},"theme":"dark"}))
        .send()
        .await
        .unwrap();
    assert_eq!(updated.status(), 200);
    let frame: Value = serde_json::from_str(&lines.next_line().await.unwrap().unwrap()).unwrap();
    assert_eq!(frame["tray"]["enabled"], false);
    let disk: Value = http.get(&url).send().await.unwrap().json().await.unwrap();
    assert_eq!(disk["server"]["port"], port);
    if conflict {
        assert_eq!(fs::read_to_string(&meta).unwrap(), "external instance");
    } else {
        let primary: Value = serde_json::from_slice(&fs::read(&meta).unwrap()).unwrap();
        assert_eq!(primary["pid"], child.id().unwrap());
    }
    // EOF is also delivered when the desktop parent crashes. No shutdown over a potentially reused port.
    drop(child.stdin.take());
    assert!(child.wait().await.unwrap().success());
    if conflict {
        assert_eq!(fs::read_to_string(&meta).unwrap(), "external instance");
    } else {
        assert!(!meta.exists());
    }
    assert!(!fs::read_dir(home.path().join("state"))
        .unwrap()
        .flatten()
        .any(|f| f.file_name().to_string_lossy().starts_with("desktop-")));
}

#[tokio::test]
async fn desktop_assets_tray_updates_and_parent_eof() {
    timeout(Duration::from_secs(20), exercise(false))
        .await
        .unwrap();
}

#[tokio::test]
async fn desktop_fallback_preserves_other_daemon_and_configuration() {
    timeout(Duration::from_secs(20), exercise(true))
        .await
        .unwrap();
}
