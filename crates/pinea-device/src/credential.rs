//! 跨平台 SSH 凭据管理（密钥发现、内存密码、可选系统钥匙串封装与一键免密公钥授权）。
//!
//! 安全约束：
//! - 密码仅驻留进程内存或交由操作系统原生钥匙串托管，严禁写入配置文件、命令行或日志；
//! - 所有结构体的 `Debug` 输出对密码自动脱敏。

use std::collections::{HashMap, HashSet};
use std::fmt;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::{Arc, RwLock};
use std::time::Duration;

use directories::BaseDirs;
use pinea_protocol::{DeviceConfig, SshAuthMode, SshRuntimeCredential};
use serde::{Deserialize, Serialize};

use crate::error::{DeviceError, DeviceResult};
use crate::ssh::{
    prioritize_hosts, shell_quote, ExecOptions, SshAuth, SshTarget, SshTransport,
};

/// 操作系统钥匙串默认服务标识。
pub const KEYRING_SERVICE_NAME: &str = "com.pineadeck.ssh";

/// 本机公钥最多返回的候选条目数量。
const MAX_DISCOVERED_KEYS: usize = 8;

/// 默认私钥扫描优先级（现代算法优先）。
const DEFAULT_PRIVATE_KEY_NAMES: &[&str] = &["id_ed25519", "id_ecdsa", "id_rsa"];

/// 默认公钥扫描优先级。
const DEFAULT_PUBLIC_KEY_NAMES: &[&str] = &["id_ed25519.pub", "id_ecdsa.pub", "id_rsa.pub"];

/// 本机可用于免密授权的 SSH 公钥摘要（不含任何私钥内容）。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct LocalPublicKeyInfo {
    /// `.pub` 公钥文件完整路径。
    pub pub_path: PathBuf,
    /// 对应私钥路径（存在时提供，否则为 `None`）。
    pub private_path: Option<PathBuf>,
    /// 密钥算法标识（如 `ssh-ed25519`、`ssh-rsa`、`ecdsa-sha2-nistp256`）。
    pub key_type: String,
    /// 公钥注释或文件名。
    pub comment: String,
    /// 规范化后的单行公钥内容（用于写入 `authorized_keys`）。
    pub public_key_line: String,
}

/// 脱敏后的凭据状态摘要（可安全序列化返回前端或打印日志，绝不含密码）。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct CredentialStatusSummary {
    pub auth_mode: SshAuthMode,
    pub ssh_key_path: String,
    pub has_memory_password: bool,
    pub has_keychain_password: Option<bool>,
    pub local_public_keys: Vec<LocalPublicKeyInfo>,
}

/// 跨平台钥匙串抽象（生产环境对接 OS 钥匙串，单元测试使用内存实现避免触碰真实系统钥匙串）。
pub trait SecretStore: Send + Sync {
    /// 读取已保存的密码凭据；不存在时返回 `Ok(None)`。
    fn get_password(
        &self,
        service: &str,
        account: &str,
    ) -> DeviceResult<Option<SshRuntimeCredential>>;

    /// 保存或覆盖密码凭据。
    fn set_password(
        &self,
        service: &str,
        account: &str,
        secret: &SshRuntimeCredential,
    ) -> DeviceResult<()>;

    /// 删除密码凭据（条目不存在时视为幂等成功）。
    fn delete_password(&self, service: &str, account: &str) -> DeviceResult<()>;
}

/// 操作系统原生钥匙串实现（macOS Keychain / Windows Credential Manager / Linux Keyutils）。
#[derive(Debug, Default, Clone)]
pub struct OsKeyringStore;

impl SecretStore for OsKeyringStore {
    fn get_password(
        &self,
        service: &str,
        account: &str,
    ) -> DeviceResult<Option<SshRuntimeCredential>> {
        let entry = keyring::Entry::new(service, account)
            .map_err(|err| DeviceError::Credential(format!("初始化系统钥匙串条目失败: {err}")))?;
        match entry.get_password() {
            Ok(secret) => Ok(Some(SshRuntimeCredential::new(secret))),
            Err(keyring::Error::NoEntry) => Ok(None),
            Err(err) => Err(DeviceError::Credential(format!(
                "从系统钥匙串读取凭据失败: {err}"
            ))),
        }
    }

    fn set_password(
        &self,
        service: &str,
        account: &str,
        secret: &SshRuntimeCredential,
    ) -> DeviceResult<()> {
        let entry = keyring::Entry::new(service, account)
            .map_err(|err| DeviceError::Credential(format!("初始化系统钥匙串条目失败: {err}")))?;
        entry
            .set_password(secret.expose_secret())
            .map_err(|err| DeviceError::Credential(format!("写入系统钥匙串失败: {err}")))
    }

    fn delete_password(&self, service: &str, account: &str) -> DeviceResult<()> {
        let entry = keyring::Entry::new(service, account)
            .map_err(|err| DeviceError::Credential(format!("初始化系统钥匙串条目失败: {err}")))?;
        match entry.delete_credential() {
            Ok(()) | Err(keyring::Error::NoEntry) => Ok(()),
            Err(err) => Err(DeviceError::Credential(format!(
                "删除系统钥匙串凭据失败: {err}"
            ))),
        }
    }
}

/// 纯内存钥匙串实现（专供离线单元测试或禁用系统钥匙串的环境使用）。
#[derive(Default)]
pub struct MemorySecretStore {
    entries: RwLock<HashMap<(String, String), SshRuntimeCredential>>,
}

impl MemorySecretStore {
    /// 创建空的内存凭据存储。
    pub fn new() -> Self {
        Self::default()
    }
}

impl fmt::Debug for MemorySecretStore {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        let count = self.entries.read().map(|guard| guard.len()).unwrap_or(0);
        f.debug_struct("MemorySecretStore")
            .field("entry_count", &count)
            .finish()
    }
}

impl SecretStore for MemorySecretStore {
    fn get_password(
        &self,
        service: &str,
        account: &str,
    ) -> DeviceResult<Option<SshRuntimeCredential>> {
        let guard = self
            .entries
            .read()
            .map_err(|_| DeviceError::Credential("内存凭据锁已损坏".to_string()))?;
        Ok(guard
            .get(&(service.to_string(), account.to_string()))
            .cloned())
    }

    fn set_password(
        &self,
        service: &str,
        account: &str,
        secret: &SshRuntimeCredential,
    ) -> DeviceResult<()> {
        let mut guard = self
            .entries
            .write()
            .map_err(|_| DeviceError::Credential("内存凭据锁已损坏".to_string()))?;
        guard.insert((service.to_string(), account.to_string()), secret.clone());
        Ok(())
    }

    fn delete_password(&self, service: &str, account: &str) -> DeviceResult<()> {
        let mut guard = self
            .entries
            .write()
            .map_err(|_| DeviceError::Credential("内存凭据锁已损坏".to_string()))?;
        guard.remove(&(service.to_string(), account.to_string()));
        Ok(())
    }
}

/// 跨平台运行时 SSH 凭据提供者。
pub struct CredentialProvider {
    memory_password: RwLock<Option<SshRuntimeCredential>>,
    secret_store: Option<Arc<dyn SecretStore>>,
    keyring_service: String,
    ssh_dir_override: Option<PathBuf>,
}

impl fmt::Debug for CredentialProvider {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        let has_mem = self
            .memory_password
            .read()
            .ok()
            .and_then(|guard| guard.as_ref().map(|cred| !cred.is_empty()))
            .unwrap_or(false);
        f.debug_struct("CredentialProvider")
            .field("has_memory_password", &has_mem)
            .field("has_secret_store", &self.secret_store.is_some())
            .field("keyring_service", &self.keyring_service)
            .field("ssh_dir_override", &self.ssh_dir_override)
            .finish()
    }
}

impl Default for CredentialProvider {
    fn default() -> Self {
        Self::new(Some(Arc::new(OsKeyringStore)))
    }
}

impl CredentialProvider {
    /// 创建凭据提供者；传入 `None` 时禁用系统钥匙串。
    pub fn new(secret_store: Option<Arc<dyn SecretStore>>) -> Self {
        Self {
            memory_password: RwLock::new(None),
            secret_store,
            keyring_service: KEYRING_SERVICE_NAME.to_string(),
            ssh_dir_override: None,
        }
    }

    /// 构造仅使用内存钥匙串与指定 `.ssh` 目录的测试实例（绝不触碰宿主机 `~/.ssh` 或系统钥匙串）。
    pub fn with_store_and_ssh_dir(
        secret_store: Option<Arc<dyn SecretStore>>,
        ssh_dir: PathBuf,
    ) -> Self {
        Self {
            memory_password: RwLock::new(None),
            secret_store,
            keyring_service: KEYRING_SERVICE_NAME.to_string(),
            ssh_dir_override: Some(ssh_dir),
        }
    }

    /// 仅在进程内存中缓存 SSH 密码（严禁落盘）。
    pub fn set_memory_password(&self, credential: SshRuntimeCredential) -> DeviceResult<()> {
        let mut guard = self
            .memory_password
            .write()
            .map_err(|_| DeviceError::Credential("内存密码锁已损坏".to_string()))?;
        if credential.is_empty() {
            *guard = None;
        } else {
            *guard = Some(credential);
        }
        Ok(())
    }

    /// 清空进程内存中的临时密码。
    pub fn clear_memory_password(&self) -> DeviceResult<()> {
        let mut guard = self
            .memory_password
            .write()
            .map_err(|_| DeviceError::Credential("内存密码锁已损坏".to_string()))?;
        *guard = None;
        Ok(())
    }

    /// 查询进程内存中是否存有非空密码。
    pub fn has_memory_password(&self) -> bool {
        self.memory_password
            .read()
            .ok()
            .and_then(|guard| guard.as_ref().map(|cred| !cred.is_empty()))
            .unwrap_or(false)
    }

    /// 读取进程内存密码副本。
    pub fn memory_password(&self) -> DeviceResult<Option<SshRuntimeCredential>> {
        let guard = self
            .memory_password
            .read()
            .map_err(|_| DeviceError::Credential("内存密码锁已损坏".to_string()))?;
        Ok(guard.clone())
    }

    /// 将密码写入系统钥匙串。
    pub fn save_keychain_password(
        &self,
        device_cfg: &DeviceConfig,
        credential: &SshRuntimeCredential,
    ) -> DeviceResult<()> {
        let store = self
            .secret_store
            .as_ref()
            .ok_or_else(|| DeviceError::Credential("当前环境未启用系统钥匙串".to_string()))?;
        let account = keyring_account_key(device_cfg);
        store.set_password(&self.keyring_service, &account, credential)
    }

    /// 从系统钥匙串读取密码。
    pub fn load_keychain_password(
        &self,
        device_cfg: &DeviceConfig,
    ) -> DeviceResult<Option<SshRuntimeCredential>> {
        let Some(store) = self.secret_store.as_ref() else {
            return Ok(None);
        };
        let account = keyring_account_key(device_cfg);
        store.get_password(&self.keyring_service, &account)
    }

    /// 删除系统钥匙串中当前设备的密码条目。
    pub fn delete_keychain_password(&self, device_cfg: &DeviceConfig) -> DeviceResult<()> {
        let Some(store) = self.secret_store.as_ref() else {
            return Ok(());
        };
        let account = keyring_account_key(device_cfg);
        store.delete_password(&self.keyring_service, &account)
    }

    /// 根据 `DeviceConfig.auth_mode` 解析供 `SshTransport` 使用的认证策略。
    pub fn resolve_ssh_auth(&self, device_cfg: &DeviceConfig) -> DeviceResult<SshAuth> {
        let ssh_dir = self.effective_ssh_dir();
        let preferred = if device_cfg.ssh_key_path.trim().is_empty() {
            None
        } else {
            Some(device_cfg.ssh_key_path.as_str())
        };

        match device_cfg.auth_mode {
            SshAuthMode::Key => {
                let key_paths = match ssh_dir.as_deref() {
                    Some(dir) => resolve_private_key_paths_in(dir, preferred),
                    None => Vec::new(),
                };
                if key_paths.is_empty() {
                    return Err(DeviceError::Auth(
                        "未找到可用的本机 SSH 私钥（请检查 ~/.ssh/ 或配置 ssh_key_path）"
                            .to_string(),
                    ));
                }
                Ok(SshAuth::PublicKey {
                    key_paths,
                    passphrase: None,
                })
            }
            SshAuthMode::PasswordMemory => {
                if let Some(cred) = self.memory_password()? {
                    return Ok(SshAuth::Password(cred));
                }
                // 尚未输入内存密码时，自动回退尝试本机可用私钥，兼顾已做过免密授权的老用户
                let key_paths = match ssh_dir.as_deref() {
                    Some(dir) => resolve_private_key_paths_in(dir, preferred),
                    None => Vec::new(),
                };
                if !key_paths.is_empty() {
                    return Ok(SshAuth::PublicKey {
                        key_paths,
                        passphrase: None,
                    });
                }
                Err(DeviceError::Auth(
                    "尚未输入 SSH 密码（且未发现本机免密私钥），请在连接栏或设置中输入板端密码"
                        .to_string(),
                ))
            }
            SshAuthMode::PasswordKeychain => {
                if let Some(cred) = self.load_keychain_password(device_cfg)? {
                    return Ok(SshAuth::Password(cred));
                }
                if let Some(cred) = self.memory_password()? {
                    return Ok(SshAuth::Password(cred));
                }
                let key_paths = match ssh_dir.as_deref() {
                    Some(dir) => resolve_private_key_paths_in(dir, preferred),
                    None => Vec::new(),
                };
                if !key_paths.is_empty() {
                    return Ok(SshAuth::PublicKey {
                        key_paths,
                        passphrase: None,
                    });
                }
                Err(DeviceError::Auth(
                    "系统钥匙串与进程内存中均未找到 SSH 登录密码".to_string(),
                ))
            }
        }
    }

    /// 发现本机可用公钥列表（仅返回脱敏元数据）。
    pub fn discover_public_keys(&self, preferred_key_path: Option<&str>) -> Vec<LocalPublicKeyInfo> {
        match self.effective_ssh_dir() {
            Some(dir) => discover_local_public_keys_in(&dir, preferred_key_path),
            None => Vec::new(),
        }
    }

    /// 返回脱敏凭据状态摘要（严禁包含明文密码）。
    pub fn status_summary(
        &self,
        device_cfg: &DeviceConfig,
    ) -> DeviceResult<CredentialStatusSummary> {
        let has_keychain = self
            .load_keychain_password(device_cfg)?
            .is_some_and(|cred| !cred.is_empty());
        Ok(self.status_with_keychain_state(device_cfg, Some(has_keychain)))
    }

    /// 构造操作回执，不为读取未知状态而访问系统钥匙串。
    pub fn status_with_keychain_state(
        &self,
        device_cfg: &DeviceConfig,
        has_keychain: Option<bool>,
    ) -> CredentialStatusSummary {
        let preferred = (!device_cfg.ssh_key_path.trim().is_empty())
            .then_some(device_cfg.ssh_key_path.as_str());
        CredentialStatusSummary {
            auth_mode: device_cfg.auth_mode,
            ssh_key_path: device_cfg.ssh_key_path.clone(),
            has_memory_password: self.has_memory_password(),
            has_keychain_password: has_keychain,
            local_public_keys: self.discover_public_keys(preferred),
        }
    }

    fn effective_ssh_dir(&self) -> Option<PathBuf> {
        if let Some(custom) = &self.ssh_dir_override {
            return Some(custom.clone());
        }
        BaseDirs::new().map(|base| base.home_dir().join(".ssh"))
    }
}

/// 生成钥匙串账号键（由登录用户与主目标地址共同限定）。
pub fn keyring_account_key(device_cfg: &DeviceConfig) -> String {
    let primary_host = prioritize_hosts(&device_cfg.hosts)
        .into_iter()
        .next()
        .unwrap_or_else(|| pinea_protocol::DEFAULT_USB_BOARD_HOST.to_string());
    format!("{}@{}:{}", device_cfg.user.trim(), primary_host, device_cfg.port)
}

/// 跨平台展开路径中的 `~` 或 `~/` 前缀。
pub fn expand_tilde_path(raw: &str) -> PathBuf {
    let trimmed = raw.trim();
    if let Some(base) = BaseDirs::new() {
        let home = base.home_dir();
        if trimmed == "~" {
            return home.to_path_buf();
        }
        if let Some(rest) = trimmed
            .strip_prefix("~/")
            .or_else(|| trimmed.strip_prefix("~\\"))
        {
            return home.join(rest);
        }
    }
    PathBuf::from(trimmed)
}

/// 在宿主机默认 `~/.ssh` 目录中发现可用于免密授权的 `.pub` 公钥。
pub fn discover_local_public_keys(preferred_key_path: Option<&str>) -> Vec<LocalPublicKeyInfo> {
    let Some(base) = BaseDirs::new() else {
        return Vec::new();
    };
    discover_local_public_keys_in(&base.home_dir().join(".ssh"), preferred_key_path)
}

/// 在指定 `.ssh` 目录中扫描并解析 `.pub` 公钥文件（便于跨平台与离线单测）。
pub fn discover_local_public_keys_in(
    ssh_dir: &Path,
    preferred_key_path: Option<&str>,
) -> Vec<LocalPublicKeyInfo> {
    let mut candidates: Vec<PathBuf> = Vec::new();
    let mut seen: HashSet<PathBuf> = HashSet::new();

    if let Some(pref) = preferred_key_path
        .map(str::trim)
        .filter(|value| !value.is_empty())
    {
        let expanded = expand_tilde_path(pref);
        let pub_candidate = if expanded.extension().and_then(|ext| ext.to_str()) == Some("pub") {
            expanded
        } else {
            append_pub_extension(&expanded)
        };
        if pub_candidate.is_file() {
            let key = canonical_or_self(&pub_candidate);
            if seen.insert(key) {
                candidates.push(pub_candidate);
            }
        }
    }

    if ssh_dir.is_dir() {
        for default_name in DEFAULT_PUBLIC_KEY_NAMES {
            let path = ssh_dir.join(default_name);
            if path.is_file() {
                let key = canonical_or_self(&path);
                if seen.insert(key) {
                    candidates.push(path);
                }
            }
        }

        if let Ok(entries) = fs::read_dir(ssh_dir) {
            let mut extra_pubs: Vec<PathBuf> = entries
                .flatten()
                .map(|entry| entry.path())
                .filter(|path| {
                    path.is_file() && path.extension().and_then(|ext| ext.to_str()) == Some("pub")
                })
                .collect();
            extra_pubs.sort();
            for path in extra_pubs {
                let key = canonical_or_self(&path);
                if seen.insert(key) {
                    candidates.push(path);
                }
            }
        }
    }

    let mut results = Vec::new();
    for pub_path in candidates.into_iter().take(MAX_DISCOVERED_KEYS) {
        let Ok(content) = fs::read_to_string(&pub_path) else {
            continue;
        };
        let Some(first_line) = content
            .lines()
            .map(str::trim)
            .find(|line| !line.is_empty() && !line.starts_with('#'))
        else {
            continue;
        };
        let parts: Vec<&str> = first_line.split_whitespace().collect();
        if parts.len() < 2
            || !(parts[0].starts_with("ssh-")
                || parts[0].starts_with("ecdsa-")
                || parts[0].starts_with("sk-"))
        {
            continue;
        }
        let private_candidate = strip_pub_extension(&pub_path);
        let private_path = private_candidate.filter(|path| path.is_file());
        let comment = if parts.len() >= 3 {
            parts[2..].join(" ")
        } else {
            pub_path
                .file_name()
                .map(|name| name.to_string_lossy().into_owned())
                .unwrap_or_default()
        };

        results.push(LocalPublicKeyInfo {
            pub_path,
            private_path,
            key_type: parts[0].to_string(),
            comment,
            public_key_line: first_line.to_string(),
        });
    }

    results
}

/// 在指定 `.ssh` 目录中按优先级解析可用私钥文件路径。
pub fn resolve_private_key_paths_in(
    ssh_dir: &Path,
    preferred_key_path: Option<&str>,
) -> Vec<PathBuf> {
    let mut results = Vec::new();
    let mut seen = HashSet::new();

    if let Some(pref) = preferred_key_path
        .map(str::trim)
        .filter(|value| !value.is_empty())
    {
        let mut expanded = expand_tilde_path(pref);
        if expanded.extension().and_then(|ext| ext.to_str()) == Some("pub") {
            if let Some(priv_path) = strip_pub_extension(&expanded) {
                expanded = priv_path;
            }
        }
        if expanded.is_file() {
            let key = canonical_or_self(&expanded);
            if seen.insert(key) {
                results.push(expanded);
            }
        }
    }

    if ssh_dir.is_dir() {
        for name in DEFAULT_PRIVATE_KEY_NAMES {
            let path = ssh_dir.join(name);
            if path.is_file() {
                let key = canonical_or_self(&path);
                if seen.insert(key) {
                    results.push(path);
                }
            }
        }

        // 追加扫描本机已发现 `.pub` 公钥对应的配对私钥（兼容自定义密钥命名如 `ed25519_*`）
        for pub_info in discover_local_public_keys_in(ssh_dir, preferred_key_path) {
            if let Some(priv_path) = pub_info.private_path {
                if priv_path.is_file() {
                    let key = canonical_or_self(&priv_path);
                    if seen.insert(key) {
                        results.push(priv_path);
                    }
                }
            }
        }
    }

    results
}

/// 校验 OpenSSH 公钥行合法性（单行、合法算法前缀、严禁换行与控制字符）。
pub fn validate_public_key_line(raw: &str) -> DeviceResult<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.contains('\n') || trimmed.contains('\r') {
        return Err(DeviceError::InvalidArgument(
            "SSH 公钥必须为非空单行文本".to_string(),
        ));
    }
    let parts: Vec<&str> = trimmed.split_whitespace().collect();
    if parts.len() < 2
        || !(parts[0].starts_with("ssh-")
            || parts[0].starts_with("ecdsa-")
            || parts[0].starts_with("sk-"))
    {
        return Err(DeviceError::InvalidArgument(
            "SSH 公钥格式不合法（需以 ssh-/ecdsa-/sk- 开头）".to_string(),
        ));
    }
    Ok(trimmed.to_string())
}

/// 构造幂等写入板端 `/root/.ssh/authorized_keys`（或对应账号 `~/.ssh/authorized_keys`）并设 `0600` 的远端命令。
///
/// 公钥内容必须通过 stdin 传入，严禁直接拼接到命令行参数中。
pub fn build_authorize_key_command(user: &str) -> String {
    let target_ssh_dir = if user.trim() == "root" {
        "/root/.ssh"
    } else {
        "~/.ssh"
    };
    let install_py = format!(
        concat!(
            "import os, sys\n",
            "pub = sys.stdin.read().strip()\n",
            "if not pub or '\\n' in pub:\n",
            "  sys.stderr.write('invalid public key\\n')\n",
            "  sys.exit(2)\n",
            "ssh_dir = os.path.expanduser('{target_ssh_dir}')\n",
            "os.makedirs(ssh_dir, mode=0o700, exist_ok=True)\n",
            "os.chmod(ssh_dir, 0o700)\n",
            "auth = os.path.join(ssh_dir, 'authorized_keys')\n",
            "existing = []\n",
            "if os.path.isfile(auth):\n",
            "  with open(auth, 'r', encoding='utf-8', errors='ignore') as f:\n",
            "    existing = [ln.strip() for ln in f if ln.strip()]\n",
            "if pub not in existing:\n",
            "  with open(auth, 'a', encoding='utf-8') as f:\n",
            "    if existing: f.write('\\n')\n",
            "    f.write(pub + '\\n')\n",
            "os.chmod(auth, 0o600)\n",
            "try:\n",
            "  os.sync()\n",
            "except Exception:\n",
            "  pass\n",
        ),
        target_ssh_dir = target_ssh_dir,
    );
    format!("python3 -c {}", shell_quote(&install_py))
}

/// 一键免密授权结果。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AuthorizeKeyOutcome {
    /// 成功完成授权的板端活跃主机。
    pub active_host: String,
    /// 使用的本地公钥摘要信息（若是手动传入公钥行则为 `None`）。
    pub local_key: Option<LocalPublicKeyInfo>,
    /// 是否已完成密钥免密复验。
    pub verified_key_login: bool,
}

/// 使用内存密码通过 SSH 将指定公钥行幂等追加到板端 `authorized_keys`（`0600`）。
pub async fn authorize_public_key(
    transport: &dyn SshTransport,
    device_cfg: &DeviceConfig,
    password: &SshRuntimeCredential,
    public_key_line: &str,
) -> DeviceResult<String> {
    if password.is_empty() {
        return Err(DeviceError::Auth("一键免密授权需要提供非空登录密码".to_string()));
    }
    let clean_key = validate_public_key_line(public_key_line)?;
    let hosts = prioritize_hosts(&device_cfg.hosts);
    if hosts.is_empty() {
        return Err(DeviceError::Connection(
            "未配置任何板端地址（board.hosts 为空）".to_string(),
        ));
    }

    let remote_cmd = build_authorize_key_command(&device_cfg.user);
    let auth = SshAuth::Password(password.clone());
    let mut errors = Vec::new();

    for host in hosts {
        let target = SshTarget {
            host: host.clone(),
            port: device_cfg.port,
            user: device_cfg.user.clone(),
            connect_timeout: Duration::from_secs(device_cfg.connect_timeout_s.max(1)),
        };
        let options = ExecOptions {
            stdin: Some(format!("{clean_key}\n").into_bytes()),
            timeout: Duration::from_secs(15),
        };
        match transport.exec(&target, &auth, &remote_cmd, options).await {
            Ok(out) if out.exit_code == 0 => return Ok(host),
            Ok(out) => {
                return Err(DeviceError::CommandFailed {
                    host,
                    exit_code: out.exit_code,
                    stderr: out.stderr_lossy(),
                });
            }
            Err(DeviceError::Connection(msg)) => errors.push(format!("{host}: {msg}")),
            Err(DeviceError::Timeout { timeout_ms, .. }) => {
                errors.push(format!("{host}: 连接或执行超时 ({timeout_ms}ms)"));
            }
            Err(err) => return Err(err),
        }
    }

    Err(DeviceError::Connection(errors.join("；")))
}

/// 自动发现本机首选公钥，执行一键免密写入，并在存在对应私钥时立即复验密钥登录。
pub async fn authorize_local_public_key(
    transport: &dyn SshTransport,
    device_cfg: &DeviceConfig,
    provider: &CredentialProvider,
    password: &SshRuntimeCredential,
) -> DeviceResult<AuthorizeKeyOutcome> {
    let preferred = if device_cfg.ssh_key_path.trim().is_empty() {
        None
    } else {
        Some(device_cfg.ssh_key_path.as_str())
    };
    let keys = provider.discover_public_keys(preferred);
    let chosen = keys.into_iter().next().ok_or_else(|| {
        DeviceError::NotFound("本机 ~/.ssh/ 下未找到可用的 .pub 公钥文件".to_string())
    })?;

    let active_host =
        authorize_public_key(transport, device_cfg, password, &chosen.public_key_line).await?;

    let mut verified_key_login = false;
    if let Some(priv_path) = &chosen.private_path {
        let target = SshTarget {
            host: active_host.clone(),
            port: device_cfg.port,
            user: device_cfg.user.clone(),
            connect_timeout: Duration::from_secs(device_cfg.connect_timeout_s.max(1)),
        };
        let key_auth = SshAuth::PublicKey {
            key_paths: vec![priv_path.clone()],
            passphrase: None,
        };
        let verify_out = transport
            .exec(
                &target,
                &key_auth,
                "true",
                ExecOptions {
                    stdin: None,
                    timeout: Duration::from_secs(10),
                },
            )
            .await?;
        if verify_out.exit_code != 0 {
            return Err(DeviceError::Auth(format!(
                "公钥写入完成，但免密复验失败 (exit={})",
                verify_out.exit_code
            )));
        }
        verified_key_login = true;
    }

    Ok(AuthorizeKeyOutcome {
        active_host,
        local_key: Some(chosen),
        verified_key_login,
    })
}

fn append_pub_extension(path: &Path) -> PathBuf {
    let mut os = path.as_os_str().to_os_string();
    os.push(".pub");
    PathBuf::from(os)
}

fn strip_pub_extension(path: &Path) -> Option<PathBuf> {
    let text = path.to_str()?;
    text.strip_suffix(".pub").map(PathBuf::from)
}

fn canonical_or_self(path: &Path) -> PathBuf {
    fs::canonicalize(path).unwrap_or_else(|_| path.to_path_buf())
}
