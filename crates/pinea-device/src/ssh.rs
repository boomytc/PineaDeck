//! 纯 Rust `russh` 传输层与可离线 Mock 的 `SshTransport` 抽象。
//!
//! 特点：
//! - 零外部 `ssh` 可执行文件依赖，零 `SSH_ASKPASS` 临时脚本；
//! - 支持 Ed25519 / RSA / ECDSA 私钥认证与内存/钥匙串密码认证；
//! - 支持命令执行、stdin 管道流式传输（`tar -xzf -`）与全双工长连接流（实时投屏）；
//! - 内置 USB (`10.79.64.1`) 优先、LAN 自动回退的多主机探测客户端 `SshClient`。

use std::collections::HashSet;
use std::fmt;
use std::net::IpAddr;
use std::path::PathBuf;
use std::sync::{Arc, RwLock};
use std::time::Duration;

use async_trait::async_trait;
use pinea_protocol::{
    validate_identifier, BoardConnectionState, BoardConnectionSummary, DeviceConfig,
    SshRuntimeCredential,
};
use russh::client;
use russh::keys::{load_secret_key, PrivateKeyWithHashAlg, PublicKeyOrCertificate};
use russh::{ChannelMsg, Disconnect};
use tokio::sync::mpsc;
use tokio::time::timeout;
use tokio_util::sync::CancellationToken;
use tracing::warn;

use crate::credential::CredentialProvider;
use crate::endpoints::{endpoint_kind_for_host, is_usb_host};
use crate::error::{DeviceError, DeviceResult};

/// 默认单次远端命令超时时间。
pub const DEFAULT_EXEC_TIMEOUT: Duration = Duration::from_secs(15);

/// 流式通道默认缓冲区容量。
const STREAM_CHANNEL_CAPACITY: usize = 64;

/// 单次 stdin 写入分块大小（避免超过 SSH channel 窗口单包上限）。
const STDIN_CHUNK_SIZE: usize = 32 * 1024;

/// SSH 连接目标参数。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SshTarget {
    pub host: String,
    pub port: u16,
    pub user: String,
    pub connect_timeout: Duration,
}

/// SSH 认证方式（`Debug` 自动脱敏，绝不泄漏密码或私钥口令）。
#[derive(Clone)]
pub enum SshAuth {
    /// 密钥认证（按顺序依次尝试候选私钥）。
    PublicKey {
        key_paths: Vec<PathBuf>,
        passphrase: Option<SshRuntimeCredential>,
    },
    /// 密码认证（仅内存传递）。
    Password(SshRuntimeCredential),
    /// 先密钥后密码自动回退。
    Auto {
        key_paths: Vec<PathBuf>,
        password: Option<SshRuntimeCredential>,
    },
}

impl fmt::Debug for SshAuth {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::PublicKey {
                key_paths,
                passphrase,
            } => f
                .debug_struct("SshAuth::PublicKey")
                .field("key_paths", key_paths)
                .field("has_passphrase", &passphrase.is_some())
                .finish(),
            Self::Password(_) => f
                .debug_struct("SshAuth::Password")
                .field("password", &"<redacted>")
                .finish(),
            Self::Auto {
                key_paths,
                password,
            } => f
                .debug_struct("SshAuth::Auto")
                .field("key_paths", key_paths)
                .field("has_password", &password.is_some())
                .finish(),
        }
    }
}

/// 单次命令执行选项（支持 stdin 管道流式输入与执行超时）。
#[derive(Debug, Clone)]
pub struct ExecOptions {
    /// 可选标准输入字节流（如 `tar.gz` 归档或 JSON 负载）。
    pub stdin: Option<Vec<u8>>,
    /// 总执行超时时间。
    pub timeout: Duration,
}

impl Default for ExecOptions {
    fn default() -> Self {
        Self {
            stdin: None,
            timeout: DEFAULT_EXEC_TIMEOUT,
        }
    }
}

/// 单次远端命令执行输出。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ExecOutput {
    /// 实际执行该命令的板端主机地址。
    pub host: String,
    /// 远端进程退出码（0 表示成功）。
    pub exit_code: i32,
    /// 标准输出原始字节。
    pub stdout: Vec<u8>,
    /// 标准错误原始字节。
    pub stderr: Vec<u8>,
}

impl ExecOutput {
    /// 以 UTF-8 有损解码返回标准输出文本。
    pub fn stdout_lossy(&self) -> String {
        String::from_utf8_lossy(&self.stdout).into_owned()
    }

    /// 以 UTF-8 有损解码返回标准错误文本（去除首尾空白）。
    pub fn stderr_lossy(&self) -> String {
        String::from_utf8_lossy(&self.stderr).trim().to_string()
    }
}

/// 全双工 SSH 长连接流（用于板端实时投屏代理与远程触控/按键双向交互）。
pub struct SshStream {
    /// 当前连接的板端地址。
    pub host: String,
    /// 发送往远端进程 stdin 的字节通道。
    pub stdin_tx: mpsc::Sender<Vec<u8>>,
    /// 接收自远端进程 stdout 的字节通道。
    pub stdout_rx: mpsc::Receiver<Vec<u8>>,
    /// 接收自远端进程 stderr 的字节通道。
    pub stderr_rx: mpsc::Receiver<Vec<u8>>,
    /// 取消令牌：触发后立即终止远端通道并断开连接。
    pub cancel: CancellationToken,
}

impl fmt::Debug for SshStream {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("SshStream")
            .field("host", &self.host)
            .field("cancelled", &self.cancel.is_cancelled())
            .finish()
    }
}

impl SshStream {
    /// 向远端进程 stdin 发送原始字节。
    pub async fn write_bytes(&self, data: Vec<u8>) -> DeviceResult<()> {
        self.stdin_tx
            .send(data)
            .await
            .map_err(|_| DeviceError::Connection("远端 SSH 双向流写入通道已关闭".to_string()))
    }

    /// 向远端进程 stdin 发送 ASCII 控制行。
    pub async fn write_line(&self, line: &str) -> DeviceResult<()> {
        self.write_bytes(line.as_bytes().to_vec()).await
    }

    /// 主动取消并关闭该双向流。
    pub fn close(&self) {
        self.cancel.cancel();
    }
}

/// 可 Mock 的异步 SSH 传输层抽象。
#[async_trait]
pub trait SshTransport: Send + Sync {
    /// 在指定主机上执行单条远端命令（支持可选 stdin 流式输入与超时）。
    async fn exec(
        &self,
        target: &SshTarget,
        auth: &SshAuth,
        command: &str,
        options: ExecOptions,
    ) -> DeviceResult<ExecOutput>;

    /// 在指定主机上建立全双工长连接命令流（如实时投屏代理）。
    async fn open_stream(
        &self,
        target: &SshTarget,
        auth: &SshAuth,
        command: &str,
    ) -> DeviceResult<SshStream>;
}

fn verify_host_key(dir: &std::path::Path, endpoint: &str, fingerprint: &str) -> DeviceResult<()> {
    use sha2::{Digest, Sha256};
    use std::io::{Read, Write};
    std::fs::create_dir_all(dir)?;
    let path = dir.join(format!("{:x}", Sha256::digest(endpoint.as_bytes())));
    let mut file = std::fs::File::options()
        .read(true)
        .write(true)
        .create(true)
        .truncate(false)
        .open(&path)?;
    file.lock()?;
    let mut saved = String::new();
    file.read_to_string(&mut saved)?;
    let record = format!("{endpoint} {fingerprint}");
    if saved.is_empty() {
        file.write_all(record.as_bytes())?;
        file.sync_all()?;
    } else if saved != record {
        return Err(DeviceError::Auth(format!(
            "{endpoint} 主机密钥发生变化，已阻断连接。请核实设备身份后再重置记录 {}",
            path.display()
        )));
    }
    Ok(())
}

#[test]
fn host_identity_survives_restart_and_rejects_changes() {
    let dir = tempfile::tempdir().unwrap();
    let check = |endpoint, key| verify_host_key(dir.path(), endpoint, key);
    check("board:22", "A").unwrap();
    check("board:22", "A").unwrap();
    assert!(check("board:22", "B").is_err());
    check("board:22", "A").unwrap();
    check("board:2222", "B").unwrap();
}

struct PineaRusshHandler {
    endpoint: String,
    dir: PathBuf,
    rejection: Arc<std::sync::Mutex<Option<DeviceError>>>,
}

impl client::Handler for PineaRusshHandler {
    type Error = russh::Error;

    async fn check_server_key(
        &mut self,
        server_public_key: &PublicKeyOrCertificate,
    ) -> Result<bool, Self::Error> {
        let fingerprint = server_public_key
            .public_key()
            .fingerprint(russh::keys::HashAlg::Sha256);
        if let Err(err) = verify_host_key(&self.dir, &self.endpoint, &fingerprint.to_string()) {
            *self.rejection.lock().unwrap_or_else(|e| e.into_inner()) = Some(err);
            return Ok(false);
        }
        Ok(true)
    }
}

/// 纯 Rust SSH 传输，按主机和端口持久化首次信任的指纹。
#[derive(Debug, Default, Clone)]
pub struct RusshTransport {
    host_keys: Option<PathBuf>,
}

impl RusshTransport {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn with_host_keys(dir: PathBuf) -> Self {
        Self {
            host_keys: Some(dir),
        }
    }

    async fn connect_and_authenticate(
        &self,
        target: &SshTarget,
        auth: &SshAuth,
        keepalive: bool,
    ) -> DeviceResult<client::Handle<PineaRusshHandler>> {
        let mut config = client::Config::default();
        if keepalive {
            config.keepalive_interval = Some(Duration::from_secs(5));
            config.keepalive_max = 2;
            config.inactivity_timeout = None;
        } else {
            config.inactivity_timeout = Some(target.connect_timeout.max(Duration::from_secs(10)));
        }

        let rejection = Arc::new(std::sync::Mutex::new(None));
        let dir = match &self.host_keys {
            Some(dir) => dir.clone(),
            None => pinea_paths::resolve_paths()
                .map_err(|e| DeviceError::Credential(e.to_string()))?
                .config_dir
                .join("host_keys"),
        };
        let handler = PineaRusshHandler {
            endpoint: format!("{}:{}", target.host.to_ascii_lowercase(), target.port),
            dir,
            rejection: rejection.clone(),
        };
        let addr = (target.host.as_str(), target.port);
        let connect_fut = client::connect(Arc::new(config), addr, handler);

        let mut session = timeout(target.connect_timeout, connect_fut)
            .await
            .map_err(|_| DeviceError::Timeout {
                operation: format!("SSH 握手 {}:{}", target.host, target.port),
                timeout_ms: target.connect_timeout.as_millis() as u64,
            })?
            .map_err(|err| {
                rejection
                    .lock()
                    .unwrap_or_else(|e| e.into_inner())
                    .take()
                    .unwrap_or_else(|| {
                        DeviceError::Connection(format!("{}:{}: {err}", target.host, target.port))
                    })
            })?;

        Self::authenticate(&mut session, target, auth).await?;
        Ok(session)
    }

    async fn authenticate(
        session: &mut client::Handle<PineaRusshHandler>,
        target: &SshTarget,
        auth: &SshAuth,
    ) -> DeviceResult<()> {
        match auth {
            SshAuth::PublicKey {
                key_paths,
                passphrase,
            } => {
                Self::authenticate_keys(session, &target.user, key_paths, passphrase.as_ref()).await
            }
            SshAuth::Password(credential) => {
                Self::authenticate_password(session, &target.user, credential).await
            }
            SshAuth::Auto {
                key_paths,
                password,
            } => {
                if !key_paths.is_empty()
                    && Self::authenticate_keys(session, &target.user, key_paths, None)
                        .await
                        .is_ok()
                {
                    return Ok(());
                }
                if let Some(cred) = password {
                    return Self::authenticate_password(session, &target.user, cred).await;
                }
                Err(DeviceError::Auth(
                    "密钥认证失败且未提供密码凭据".to_string(),
                ))
            }
        }
    }

    async fn authenticate_keys(
        session: &mut client::Handle<PineaRusshHandler>,
        user: &str,
        key_paths: &[PathBuf],
        passphrase: Option<&SshRuntimeCredential>,
    ) -> DeviceResult<()> {
        if key_paths.is_empty() {
            return Err(DeviceError::Auth("未提供可用的 SSH 私钥路径".to_string()));
        }

        let rsa_hash = session
            .best_supported_rsa_hash()
            .await
            .map_err(|err| DeviceError::Connection(format!("协商 RSA 哈希算法失败: {err}")))?
            .flatten();

        let mut last_error = String::new();
        for key_path in key_paths {
            let secret_key = match load_secret_key(
                key_path,
                passphrase.map(SshRuntimeCredential::expose_secret),
            ) {
                Ok(key) => key,
                Err(err) => {
                    last_error = format!("读取私钥 {} 失败: {err}", key_path.display());
                    continue;
                }
            };

            let key_with_alg = PrivateKeyWithHashAlg::new(Arc::new(secret_key), rsa_hash);
            match session.authenticate_publickey(user, key_with_alg).await {
                Ok(result) if result.success() => return Ok(()),
                Ok(_) => {
                    last_error = format!("板端拒绝私钥 {}", key_path.display());
                }
                Err(err) => {
                    return Err(DeviceError::Connection(format!(
                        "公钥认证过程连接异常: {err}"
                    )));
                }
            }
        }

        Err(DeviceError::Auth(if last_error.is_empty() {
            "所有候选 SSH 私钥均认证失败".to_string()
        } else {
            last_error
        }))
    }

    async fn authenticate_password(
        session: &mut client::Handle<PineaRusshHandler>,
        user: &str,
        credential: &SshRuntimeCredential,
    ) -> DeviceResult<()> {
        let auth_res = session
            .authenticate_password(user, credential.expose_secret())
            .await
            .map_err(|err| DeviceError::Connection(format!("密码认证过程连接异常: {err}")))?;

        if auth_res.success() {
            return Ok(());
        }

        Err(DeviceError::Auth(format!(
            "用户 {user} 密码认证被板端拒绝"
        )))
    }
}

#[async_trait]
impl SshTransport for RusshTransport {
    async fn exec(
        &self,
        target: &SshTarget,
        auth: &SshAuth,
        command: &str,
        options: ExecOptions,
    ) -> DeviceResult<ExecOutput> {
        let session = self.connect_and_authenticate(target, auth, false).await?;
        let host = target.host.clone();
        let exec_timeout = options.timeout;

        let exec_fut = async move {
            let channel = session
                .channel_open_session()
                .await
                .map_err(|err| DeviceError::Connection(format!("{host}: 打开会话通道失败: {err}")))?;

            channel
                .exec(true, command)
                .await
                .map_err(|err| DeviceError::Connection(format!("{host}: 发送远端命令失败: {err}")))?;

            let (mut reader, writer) = channel.split();
            let stdin_payload = options.stdin;

            let write_fut = async move {
                if let Some(bytes) = stdin_payload {
                    for chunk in bytes.chunks(STDIN_CHUNK_SIZE) {
                        writer.data_bytes(chunk.to_vec()).await.map_err(|err| {
                            DeviceError::Connection(format!("写入远端 stdin 失败: {err}"))
                        })?;
                    }
                }
                let _ = writer.eof().await;
                Ok::<(), DeviceError>(())
            };

            let read_fut = async {
                let mut stdout = Vec::new();
                let mut stderr = Vec::new();
                let mut exit_code: Option<i32> = None;

                while let Some(msg) = reader.wait().await {
                    match msg {
                        ChannelMsg::Data { data } => stdout.extend_from_slice(&data),
                        ChannelMsg::ExtendedData { data, ext: 1 } => {
                            stderr.extend_from_slice(&data);
                        }
                        ChannelMsg::ExitStatus { exit_status } => {
                            exit_code = Some(exit_status as i32);
                        }
                        ChannelMsg::ExitSignal { signal_name, .. } => {
                            if exit_code.is_none() {
                                exit_code = Some(128);
                            }
                            if stderr.is_empty() {
                                stderr.extend_from_slice(
                                    format!("远端进程因信号终止: {signal_name:?}").as_bytes(),
                                );
                            }
                        }
                        _ => {}
                    }
                }

                Ok::<(Vec<u8>, Vec<u8>, i32), DeviceError>((
                    stdout,
                    stderr,
                    exit_code.ok_or_else(|| DeviceError::CommandFailed {
                        host: host.clone(),
                        exit_code: -1,
                        stderr: "SSH 通道提前关闭，无法确认命令结果".into(),
                    })?,
                ))
            };

            let (write_res, read_res) = tokio::join!(write_fut, read_fut);
            let _ = session
                .disconnect(Disconnect::ByApplication, "", "en")
                .await;

            // 优先保留远端读到的退出码和错误信息，避免远端提前退出导致 BrokenPipe 遮盖真实原因。
            let (stdout, stderr, exit_code) = read_res?;
            if exit_code == 0 {
                write_res?;
            }

            Ok(ExecOutput {
                host,
                exit_code,
                stdout,
                stderr,
            })
        };

        timeout(exec_timeout, exec_fut)
            .await
            .map_err(|_| DeviceError::Timeout {
                operation: format!("执行远端命令 ({})", target.host),
                timeout_ms: exec_timeout.as_millis() as u64,
            })?
    }

    async fn open_stream(
        &self,
        target: &SshTarget,
        auth: &SshAuth,
        command: &str,
    ) -> DeviceResult<SshStream> {
        let session = self.connect_and_authenticate(target, auth, true).await?;
        let host = target.host.clone();

        let channel = session
            .channel_open_session()
            .await
            .map_err(|err| DeviceError::Connection(format!("{host}: 打开流通道失败: {err}")))?;

        channel
            .exec(true, command)
            .await
            .map_err(|err| DeviceError::Connection(format!("{host}: 启动远端流进程失败: {err}")))?;

        let (mut reader, writer) = channel.split();
        let (stdin_tx, mut stdin_rx) = mpsc::channel::<Vec<u8>>(STREAM_CHANNEL_CAPACITY);
        let (stdout_tx, stdout_rx) = mpsc::channel::<Vec<u8>>(STREAM_CHANNEL_CAPACITY);
        let (stderr_tx, stderr_rx) = mpsc::channel::<Vec<u8>>(STREAM_CHANNEL_CAPACITY);
        let cancel = CancellationToken::new();
        let task_cancel = cancel.clone();
        let task_host = host.clone();

        tokio::spawn(async move {
            let write_cancel = task_cancel.clone();
            let write_task = tokio::spawn(async move {
                loop {
                    tokio::select! {
                        _ = write_cancel.cancelled() => {
                            let _ = writer.eof().await;
                            let _ = writer.close().await;
                            break;
                        }
                        maybe_data = stdin_rx.recv() => {
                            match maybe_data {
                                Some(data) => {
                                    if writer.data_bytes(data).await.is_err() {
                                        break;
                                    }
                                }
                                None => {
                                    let _ = writer.eof().await;
                                    break;
                                }
                            }
                        }
                    }
                }
            });

            loop {
                tokio::select! {
                    _ = task_cancel.cancelled() => {
                        break;
                    }
                    maybe_msg = reader.wait() => {
                        match maybe_msg {
                            Some(ChannelMsg::Data { data }) => {
                                if stdout_tx.send(data.to_vec()).await.is_err() {
                                    break;
                                }
                            }
                            Some(ChannelMsg::ExtendedData { data, ext: 1 }) => {
                                let _ = stderr_tx.try_send(data.to_vec());
                            }
                            Some(ChannelMsg::Eof | ChannelMsg::Close) | None => {
                                break;
                            }
                            _ => {}
                        }
                    }
                }
            }

            task_cancel.cancel();
            let _ = write_task.await;
            if let Err(err) = session
                .disconnect(Disconnect::ByApplication, "stream closed", "en")
                .await
            {
                warn!(host = %task_host, error = %err, "断开 SSH 流连接时返回错误");
            }
        });

        Ok(SshStream {
            host,
            stdin_tx,
            stdout_rx,
            stderr_rx,
            cancel,
        })
    }
}

/// 多主机自动探测与回退客户端（USB `10.79.64.1` 优先 → LAN 地址回退）。
#[derive(Clone)]
pub struct SshClient {
    transport: Arc<dyn SshTransport>,
    config: Arc<RwLock<DeviceConfig>>,
    credentials: Arc<CredentialProvider>,
    last_active_host: Arc<RwLock<Option<String>>>,
}

impl fmt::Debug for SshClient {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("SshClient")
            .field("last_active_host", &self.last_active_host())
            .field("credentials", &self.credentials)
            .finish()
    }
}

impl SshClient {
    /// 创建多主机 SSH 客户端。
    pub fn new(
        transport: Arc<dyn SshTransport>,
        config: DeviceConfig,
        credentials: Arc<CredentialProvider>,
    ) -> Self {
        Self {
            transport,
            config: Arc::new(RwLock::new(config)),
            credentials,
            last_active_host: Arc::new(RwLock::new(None)),
        }
    }

    /// 返回当前设备配置快照。
    pub fn device_config(&self) -> DeviceConfig {
        self.config
            .read()
            .map(|guard| guard.clone())
            .unwrap_or_default()
    }

    /// 热更新设备连接配置并清空旧活跃主机缓存。
    pub fn update_device_config(&self, config: DeviceConfig) -> DeviceResult<()> {
        config.validate()?;
        if let Ok(mut guard) = self.config.write() {
            *guard = config;
        }
        if let Ok(mut host_guard) = self.last_active_host.write() {
            *host_guard = None;
        }
        Ok(())
    }

    /// 返回凭据提供者引用。
    pub fn credentials(&self) -> &Arc<CredentialProvider> {
        &self.credentials
    }

    /// 返回底层传输实现引用。
    pub fn transport(&self) -> &Arc<dyn SshTransport> {
        &self.transport
    }

    /// 返回最近一次成功通信的活跃主机地址。
    pub fn last_active_host(&self) -> Option<String> {
        self.last_active_host
            .read()
            .ok()
            .and_then(|guard| guard.clone())
    }

    /// 记录最近活跃主机。
    pub fn set_last_active_host(&self, host: impl Into<String>) {
        if let Ok(mut guard) = self.last_active_host.write() {
            *guard = Some(host.into());
        }
    }

    /// 按 USB 优先 → LAN 顺序自动回退执行远端命令；命令非零退出码直接返回 `CommandFailed`。
    pub async fn exec(
        &self,
        command: &str,
        options: ExecOptions,
        preferred_host: Option<&str>,
    ) -> DeviceResult<ExecOutput> {
        let cfg = self.device_config();
        let auth = self.credentials.resolve_ssh_auth(&cfg)?;
        let candidates = resolve_candidate_hosts(&cfg.hosts, preferred_host)?;

        let mut conn_errors = Vec::new();
        for host in candidates {
            let target = SshTarget {
                host: host.clone(),
                port: cfg.port,
                user: cfg.user.clone(),
                connect_timeout: Duration::from_secs(cfg.connect_timeout_s.max(1)),
            };

            match self
                .transport
                .exec(&target, &auth, command, options.clone())
                .await
            {
                Ok(output) if output.exit_code == 0 => {
                    self.set_last_active_host(&output.host);
                    return Ok(output);
                }
                Ok(output) => {
                    self.set_last_active_host(&output.host);
                    return Err(DeviceError::CommandFailed {
                        host: output.host.clone(),
                        exit_code: output.exit_code,
                        stderr: output.stderr_lossy(),
                    });
                }
                Err(DeviceError::Connection(msg)) => {
                    conn_errors.push(format!("{host}: {msg}"));
                }
                Err(DeviceError::Timeout { timeout_ms, .. }) => {
                    conn_errors.push(format!("{host}: 连接或执行超时 ({timeout_ms}ms)"));
                }
                Err(err) => return Err(err),
            }
        }

        Err(DeviceError::Connection(conn_errors.join("；")))
    }

    /// 按 USB 优先 → LAN 顺序建立全双工长连接流。
    pub async fn open_stream(
        &self,
        command: &str,
        preferred_host: Option<&str>,
    ) -> DeviceResult<SshStream> {
        let cfg = self.device_config();
        let auth = self.credentials.resolve_ssh_auth(&cfg)?;
        let candidates = resolve_candidate_hosts(&cfg.hosts, preferred_host)?;

        let mut conn_errors = Vec::new();
        for host in candidates {
            let target = SshTarget {
                host: host.clone(),
                port: cfg.port,
                user: cfg.user.clone(),
                connect_timeout: Duration::from_secs(cfg.connect_timeout_s.max(1)),
            };

            match self.transport.open_stream(&target, &auth, command).await {
                Ok(stream) => {
                    self.set_last_active_host(&stream.host);
                    return Ok(stream);
                }
                Err(DeviceError::Connection(msg)) => {
                    conn_errors.push(format!("{host}: {msg}"));
                }
                Err(DeviceError::Timeout { timeout_ms, .. }) => {
                    conn_errors.push(format!("{host}: 连接超时 ({timeout_ms}ms)"));
                }
                Err(err) => return Err(err),
            }
        }

        Err(DeviceError::Connection(conn_errors.join("；")))
    }

    /// 自动探测当前活跃的板端主机并返回协议层连接摘要。
    pub async fn discover_active_host(&self) -> BoardConnectionSummary {
        self.discover_active_host_with_preferred(None).await
    }

    /// 探测指定优先主机（或按配置自动回退探测）并返回协议层连接摘要。
    pub async fn discover_active_host_with_preferred(
        &self,
        preferred_host: Option<&str>,
    ) -> BoardConnectionSummary {
        let probe_opts = ExecOptions {
            stdin: None,
            timeout: Duration::from_secs(self.device_config().connect_timeout_s.saturating_add(4)),
        };

        match self.exec("echo __PINEA_OK__", probe_opts, preferred_host).await {
            Ok(out) => {
                let kind = endpoint_kind_for_host(&out.host);
                BoardConnectionSummary {
                    state: BoardConnectionState::Connected,
                    active_host: Some(out.host),
                    endpoint_kind: Some(kind),
                    last_error: None,
                }
            }
            Err(err) => BoardConnectionSummary {
                state: BoardConnectionState::Disconnected,
                active_host: None,
                endpoint_kind: None,
                last_error: Some(err.to_string()),
            },
        }
    }
}

/// 将 USB 直连地址排在 LAN/Wi-Fi 地址之前并保序去重。
pub fn prioritize_hosts(hosts: &[String]) -> Vec<String> {
    let mut usb_hosts = Vec::new();
    let mut other_hosts = Vec::new();
    let mut seen = HashSet::new();

    for raw in hosts {
        let host = raw.trim();
        if host.is_empty() || !seen.insert(host.to_string()) {
            continue;
        }
        if is_usb_host(host) {
            usb_hosts.push(host.to_string());
        } else {
            other_hosts.push(host.to_string());
        }
    }

    usb_hosts.extend(other_hosts);
    usb_hosts
}

/// 校验应用 ID 合法性（防止路径穿越与命令注入）。
pub fn validate_app_id(app_id: &str) -> DeviceResult<String> {
    let cleaned = app_id.trim();
    validate_identifier("app_id", cleaned)?;
    Ok(cleaned.to_string())
}

/// 校验板端 IP 或主机名合法性（防止参数注入）。
pub fn validate_board_host(raw_host: &str) -> DeviceResult<String> {
    let cleaned = raw_host.trim();
    if cleaned.is_empty()
        || cleaned.starts_with('-')
        || cleaned.chars().any(char::is_whitespace)
    {
        return Err(DeviceError::InvalidArgument(format!(
            "非法设备地址: {raw_host:?}"
        )));
    }
    let bare = if cleaned.starts_with('[') && cleaned.ends_with(']') {
        &cleaned[1..cleaned.len() - 1]
    } else {
        cleaned
    };
    if bare.parse::<IpAddr>().is_ok() {
        return Ok(bare.to_string());
    }
    let valid_hostname = cleaned.len() <= 253
        && cleaned
            .chars()
            .next()
            .is_some_and(|ch| ch.is_ascii_alphanumeric())
        && cleaned
            .chars()
            .last()
            .is_some_and(|ch| ch.is_ascii_alphanumeric())
        && cleaned
            .chars()
            .all(|ch| ch.is_ascii_alphanumeric() || ch == '.' || ch == '-');
    if valid_hostname {
        return Ok(cleaned.to_string());
    }
    Err(DeviceError::InvalidArgument(format!(
        "非法设备地址: {raw_host:?}"
    )))
}

/// POSIX shell 安全单引号转义（`'` -> `'\''`）。
pub fn shell_quote(input: &str) -> String {
    if input.is_empty() {
        return "''".to_string();
    }
    let escaped = input.replace('\'', "'\\''");
    format!("'{escaped}'")
}

fn resolve_candidate_hosts(
    configured_hosts: &[String],
    preferred_host: Option<&str>,
) -> DeviceResult<Vec<String>> {
    if let Some(host) = preferred_host.map(str::trim).filter(|h| !h.is_empty()) {
        return Ok(vec![validate_board_host(host)?]);
    }
    let candidates = prioritize_hosts(configured_hosts);
    if candidates.is_empty() {
        return Err(DeviceError::Connection(
            "未配置任何板端地址（board.hosts 为空）".to_string(),
        ));
    }
    let mut validated = Vec::with_capacity(candidates.len());
    for host in candidates {
        validated.push(validate_board_host(&host)?);
    }
    Ok(validated)
}
