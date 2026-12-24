import { useEffect, useId, useRef, useState } from "react";

import {
  DEFAULT_USB_BOARD_FALLBACK_HOST,
  DEFAULT_USB_BOARD_HOST,
  DEFAULT_USB_BOARD_HOSTS,
  type AppPaths,
  type CredentialStatus,
  type InstallSshKeyRequest,
  type PineaConfig,
  type SshAuthMode,
  type ThemeMode,
} from "../api/types";
import { CopyIcon, HelpCircleIcon, TrashIcon } from "../components/Icons";
import { ContextMenu, type ContextMenuItem } from "../components/ui/ContextMenu";
import { SegmentedControl, type SegmentedOption } from "../components/ui/SegmentedControl";

const PROTECTED_USB_HOSTS: ReadonlySet<string> = new Set<string>([
  DEFAULT_USB_BOARD_HOST,
  DEFAULT_USB_BOARD_FALLBACK_HOST,
]);

const AUTH_MODE_OPTIONS: readonly SegmentedOption<SshAuthMode>[] = [
  { value: "password_memory", label: "仅本次使用" },
  { value: "password_keychain", label: "记住密码" },
  { value: "key", label: "SSH 密钥" },
];

const THEME_OPTIONS: readonly SegmentedOption<ThemeMode>[] = [
  { value: "light", label: "浅色" },
  { value: "dark", label: "深色" },
  { value: "system", label: "跟随系统" },
];

export interface SettingsViewProps {
  config: PineaConfig;
  paths: AppPaths | null;
  credentialStatus: CredentialStatus | null;
  theme: ThemeMode;
  onChangeTheme: (theme: ThemeMode) => void;
  onSaveConfig: (
    patch: Partial<PineaConfig>,
    options?: { silent?: boolean },
  ) => Promise<void>;
  onScanAndConnect: () => Promise<void>;
  onInstallSshKey: (req: InstallSshKeyRequest) => Promise<void>;
  onSetPassword: (password: string, persistKeychain: boolean) => Promise<void>;
  onClearPassword: () => Promise<void>;
  onNotify: (level: "info" | "warn" | "error", message: string) => void;
}

function ensureProtectedUsbHosts(hosts: readonly string[]): string[] {
  const result: string[] = [];
  const seen = new Set<string>();
  for (const required of DEFAULT_USB_BOARD_HOSTS) {
    if (!hosts.includes(required)) {
      result.push(required);
      seen.add(required);
    }
  }
  for (const host of hosts) {
    const trimmed = host.trim();
    if (trimmed && !seen.has(trimmed)) {
      result.push(trimmed);
      seen.add(trimmed);
    }
  }
  return result;
}

function SettingsInfoTip({ label, text }: { label: string; text: string }) {
  const tipId = useId();
  const [pinned, setPinned] = useState(false);

  return (
    <span className={`info-tip${pinned ? " is-open" : ""}`}>
      <button
        type="button"
        className="info-tip-btn"
        aria-label={`${label}说明`}
        aria-describedby={tipId}
        aria-expanded={pinned}
        title={text}
        onClick={() => setPinned((prev) => !prev)}
        onBlur={() => setPinned(false)}
        onKeyDown={(e) => {
          if (e.key === "Escape") {
            setPinned(false);
          }
        }}
      >
        <HelpCircleIcon width={14} height={14} />
      </button>
      <span id={tipId} role="tooltip" className="info-tip-bubble">
        {text}
      </span>
    </span>
  );
}

/** v2「设置」主工作区：3 列设备地址网格 + 2 列外观/托盘并排 + 2 列数据目录网格，全量接入右键菜单与弹簧分段滑块。 */
export function SettingsView({
  config,
  paths,
  credentialStatus,
  theme,
  onChangeTheme,
  onSaveConfig,
  onScanAndConnect,
  onInstallSshKey,
  onSetPassword,
  onClearPassword,
  onNotify,
}: SettingsViewProps) {
  const addHostId = useId();
  const closeToTrayId = useId();
  const startMinimizedId = useId();

  const [hosts, setHosts] = useState<string[]>(() =>
    ensureProtectedUsbHosts(config.board.hosts),
  );
  const [newHost, setNewHost] = useState("");
  const [sshUser, setSshUser] = useState(config.board.user);
  const [sshPortText, setSshPortText] = useState(() => String(config.board.port));
  const [portError, setPortError] = useState<string | null>(null);
  const [authMode, setAuthMode] = useState<SshAuthMode>(config.board.auth_mode);
  const [sshKeyPath, setSshKeyPath] = useState(config.board.ssh_key_path);

  // 密码输入状态永不回显服务端已存明文，提交后立即清空
  const [passwordInput, setPasswordInput] = useState("");
  const [bootstrapPassword, setBootstrapPassword] = useState("");

  const [closeToTray, setCloseToTray] = useState(config.tray.close_to_tray);
  const [startMinimized, setStartMinimized] = useState(config.tray.start_minimized);
  const [busyAction, setBusyAction] = useState<string | null>(null);

  const latestThemeRef = useRef<ThemeMode>(config.theme);
  latestThemeRef.current = config.theme;
  const themeReqSeqRef = useRef(0);

  const latestTrayConfigRef = useRef(config.tray);
  latestTrayConfigRef.current = config.tray;
  const trayDraftRef = useRef({
    close_to_tray: config.tray.close_to_tray,
    start_minimized: config.tray.start_minimized,
  });
  const traySavingRef = useRef(false);
  const trayPendingRef = useRef(false);

  // 仅当服务端设备连接配置值实际变化时同步表单，避免切换主题/托盘覆写未保存编辑
  const boardHostsKey = ensureProtectedUsbHosts(config.board.hosts).join("\0");
  useEffect(() => {
    setHosts(boardHostsKey ? boardHostsKey.split("\0") : [...DEFAULT_USB_BOARD_HOSTS]);
    setSshUser(config.board.user);
    setSshPortText(String(config.board.port));
    setPortError(null);
    setAuthMode(config.board.auth_mode);
    setSshKeyPath(config.board.ssh_key_path);
  }, [
    boardHostsKey,
    config.board.user,
    config.board.port,
    config.board.auth_mode,
    config.board.ssh_key_path,
  ]);

  // 托盘偏好单独同步（若有飞行中保存队列则等待队列落定，避免旧响应闪回）
  useEffect(() => {
    if (traySavingRef.current || trayPendingRef.current) {
      return;
    }
    trayDraftRef.current = {
      close_to_tray: config.tray.close_to_tray,
      start_minimized: config.tray.start_minimized,
    };
    setCloseToTray(config.tray.close_to_tray);
    setStartMinimized(config.tray.start_minimized);
  }, [config.tray.close_to_tray, config.tray.start_minimized]);

  const parseValidPort = (): number | null => {
    const trimmed = sshPortText.trim();
    if (!/^\d+$/.test(trimmed)) {
      return null;
    }
    const parsed = Number(trimmed);
    if (!Number.isInteger(parsed) || parsed < 1 || parsed > 65535) {
      return null;
    }
    return parsed;
  };

  const handleAddHost = (): void => {
    const trimmed = newHost.trim();
    if (!trimmed || hosts.includes(trimmed)) {
      return;
    }
    setHosts((prev) => [...prev, trimmed]);
    setNewHost("");
  };

  const handleRemoveHost = (target: string): void => {
    if (PROTECTED_USB_HOSTS.has(target)) {
      return;
    }
    setHosts((prev) => prev.filter((item) => item !== target));
  };

  const handleCopyText = async (successMessage: string, value: string): Promise<void> => {
    try {
      await navigator.clipboard.writeText(value);
      onNotify("info", successMessage);
    } catch {
      onNotify("warn", "当前环境无法访问剪贴板");
    }
  };

  const buildBoardPatch = (port: number, overrideMode?: SshAuthMode) => ({
    ...config.board,
    hosts: ensureProtectedUsbHosts(hosts),
    user: sshUser.trim() || "root",
    port,
    auth_mode: overrideMode ?? authMode,
    ssh_key_path: sshKeyPath.trim(),
  });

  const handleSaveAndConnect = async (): Promise<void> => {
    const validPort = parseValidPort();
    if (validPort === null) {
      setPortError("端口需为 1–65535 之间的整数");
      return;
    }
    setPortError(null);
    const secret = authMode !== "key" ? passwordInput : "";
    if (secret) {
      setPasswordInput("");
    }
    setBusyAction("save-connect");
    try {
      await onSaveConfig({ board: buildBoardPatch(validPort) });
      if (secret) {
        await onSetPassword(secret, authMode === "password_keychain");
      }
      await onScanAndConnect();
    } catch {
      // 错误提示已由宿主统一通知
    } finally {
      setBusyAction(null);
    }
  };

  const handleInstallKey = async (): Promise<void> => {
    const validPort = parseValidPort();
    if (validPort === null) {
      setPortError("端口需为 1–65535 之间的整数");
      return;
    }
    setPortError(null);
    setBusyAction("install-key");
    const oneTimePwd = bootstrapPassword;
    setBootstrapPassword("");
    const trimmedKey = sshKeyPath.trim();
    const publicKeyPath = trimmedKey
      ? trimmedKey.endsWith(".pub")
        ? trimmedKey
        : `${trimmedKey}.pub`
      : undefined;
    try {
      await onSaveConfig({ board: buildBoardPatch(validPort, "key") }, { silent: true });
      await onInstallSshKey({
        public_key_path: publicKeyPath,
        bootstrap_password: oneTimePwd || undefined,
      });
      await onScanAndConnect();
    } catch {
      // 错误提示已由宿主统一通知
    } finally {
      setBusyAction(null);
    }
  };

  const handleThemeSelect = (nextTheme: ThemeMode): void => {
    const reqSeq = ++themeReqSeqRef.current;
    onChangeTheme(nextTheme);
    void onSaveConfig({ theme: nextTheme }, { silent: true }).catch(() => {
      if (themeReqSeqRef.current === reqSeq) {
        onChangeTheme(latestThemeRef.current);
      }
    });
  };

  const flushTraySave = async (): Promise<void> => {
    if (traySavingRef.current) {
      trayPendingRef.current = true;
      return;
    }
    traySavingRef.current = true;
    try {
      while (true) {
        trayPendingRef.current = false;
        const snapshot = { ...trayDraftRef.current };
        await onSaveConfig(
          {
            tray: {
              ...latestTrayConfigRef.current,
              close_to_tray: snapshot.close_to_tray,
              start_minimized: snapshot.start_minimized,
            },
          },
          { silent: true },
        );
        if (!trayPendingRef.current) {
          break;
        }
      }
    } catch {
      const rollback = latestTrayConfigRef.current;
      trayDraftRef.current = {
        close_to_tray: rollback.close_to_tray,
        start_minimized: rollback.start_minimized,
      };
      setCloseToTray(rollback.close_to_tray);
      setStartMinimized(rollback.start_minimized);
    } finally {
      traySavingRef.current = false;
      trayPendingRef.current = false;
    }
  };

  const handleToggleCloseToTray = (nextValue: boolean): void => {
    setCloseToTray(nextValue);
    trayDraftRef.current = {
      ...trayDraftRef.current,
      close_to_tray: nextValue,
    };
    void flushTraySave();
  };

  const handleToggleStartMinimized = (nextValue: boolean): void => {
    setStartMinimized(nextValue);
    trayDraftRef.current = {
      ...trayDraftRef.current,
      start_minimized: nextValue,
    };
    void flushTraySave();
  };

  const hasStoredPassword = Boolean(
    credentialStatus?.has_keychain_password || credentialStatus?.has_memory_password,
  );

  const pathRows: Array<{ label: string; value: string }> = paths
    ? [
        { label: "配置目录", value: paths.config_dir },
        { label: "数据目录", value: paths.data_dir },
        { label: "运行态目录", value: paths.state_dir },
        { label: "缓存目录", value: paths.cache_dir },
        { label: "日志目录", value: paths.logs_dir },
      ]
    : [];

  return (
    <>
      <div className="settings-layout">
        {/* 1. 唯一主区块：设备连接（3 列紧凑地址网格 + 认证方式） */}
        <section className="settings-section" aria-label="设备连接">
          <div className="settings-section-head">
            <h2 className="settings-section-title">设备连接</h2>
          </div>

          <div className="settings-hosts-grid" role="list" aria-label="设备地址列表">
            {hosts.map((host) => {
              const isProtectedUsb = PROTECTED_USB_HOSTS.has(host);
              const hostMenuItems: ContextMenuItem[] = [
                {
                  id: "copy-host",
                  label: "复制地址",
                  icon: <CopyIcon width={14} height={14} />,
                  onSelect: () => {
                    void handleCopyText(`已复制地址 ${host}`, host);
                  },
                },
              ];
              if (!isProtectedUsb) {
                hostMenuItems.push({
                  id: "remove-host",
                  label: "移除地址",
                  icon: <TrashIcon width={14} height={14} />,
                  danger: true,
                  separatorBefore: true,
                  onSelect: () => {
                    handleRemoveHost(host);
                  },
                });
              }

              return (
                <ContextMenu key={host} items={hostMenuItems}>
                  <div
                    role="listitem"
                    className="settings-host-tile"
                    data-host={host}
                  >
                    <span className="settings-host-addr mono" title={host}>
                      {host}
                    </span>
                    {isProtectedUsb ? (
                      <span className="meta-status">USB 直连</span>
                    ) : (
                      <button
                        type="button"
                        className="btn btn-ghost btn-xs"
                        aria-label={`移除地址 ${host}`}
                        onClick={() => handleRemoveHost(host)}
                      >
                        移除
                      </button>
                    )}
                  </div>
                </ContextMenu>
              );
            })}
          </div>

          <div className="schema-field">
            <label className="schema-label" htmlFor={addHostId}>
              添加局域网地址
            </label>
            <div className="schema-list-add">
              <input
                id={addHostId}
                type="text"
                className="input mono"
                placeholder="例如 192.168.1.50"
                value={newHost}
                onChange={(e) => setNewHost(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter") {
                    e.preventDefault();
                    handleAddHost();
                  }
                }}
              />
              <button
                type="button"
                className="btn btn-secondary btn-sm"
                onClick={handleAddHost}
              >
                添加地址
              </button>
            </div>
          </div>

          <div className="field-grid-2">
            <div className="schema-field">
              <label className="schema-label" htmlFor="ssh-user">
                用户名
              </label>
              <input
                id="ssh-user"
                className="input mono"
                type="text"
                value={sshUser}
                onChange={(e) => setSshUser(e.target.value)}
              />
            </div>
            <div className="schema-field">
              <label className="schema-label" htmlFor="ssh-port">
                端口
              </label>
              <input
                id="ssh-port"
                className={`input mono input-numeric${portError ? " is-invalid" : ""}`}
                type="number"
                min={1}
                max={65535}
                value={sshPortText}
                aria-invalid={Boolean(portError) || undefined}
                aria-describedby={portError ? "ssh-port-err" : undefined}
                onChange={(e) => {
                  setSshPortText(e.target.value);
                  if (portError) {
                    setPortError(null);
                  }
                }}
              />
              {portError ? (
                <span id="ssh-port-err" className="field-error" role="alert">
                  {portError}
                </span>
              ) : null}
            </div>
          </div>

          <div className="schema-field">
            <span className="schema-label">认证方式</span>
            <SegmentedControl
              id="settings-auth-mode"
              ariaLabel="认证方式"
              options={AUTH_MODE_OPTIONS}
              value={authMode}
              onChange={setAuthMode}
            />
          </div>

          {authMode === "key" ? (
            <>
              <div className="schema-field">
                <div className="schema-label-row">
                  <label className="schema-label" htmlFor="ssh-key-path">
                    私钥路径
                  </label>
                  <SettingsInfoTip
                    label="私钥路径"
                    text="留空将自动探测本机 ~/.ssh/ 目录下的可用私钥。"
                  />
                </div>
                <input
                  id="ssh-key-path"
                  className="input mono"
                  type="text"
                  value={sshKeyPath}
                  placeholder={credentialStatus?.detected_key_path || "~/.ssh/id_ed25519"}
                  onChange={(e) => setSshKeyPath(e.target.value)}
                />
              </div>

              <div className="schema-field">
                <div className="schema-label-row">
                  <label className="schema-label" htmlFor="bootstrap-pwd">
                    设备密码
                  </label>
                  <SettingsInfoTip
                    label="设备密码"
                    text="仅用于一次性配置免密登录，将本机公钥写入设备后立即销毁，不会保存到磁盘或配置文件中。"
                  />
                </div>
                <div className="schema-list-add">
                  <input
                    id="bootstrap-pwd"
                    className="input"
                    type="password"
                    autoComplete="off"
                    value={bootstrapPassword}
                    placeholder="输入当前设备密码以配置免密"
                    onChange={(e) => setBootstrapPassword(e.target.value)}
                  />
                  <button
                    type="button"
                    className="btn btn-secondary btn-sm"
                    disabled={busyAction === "install-key"}
                    onClick={() => void handleInstallKey()}
                  >
                    {busyAction === "install-key" ? "配置中..." : "配置免密登录"}
                  </button>
                </div>
              </div>
            </>
          ) : (
            <div className="schema-field">
              <div className="schema-label-row">
                <label className="schema-label" htmlFor="runtime-ssh-pwd">
                  设备密码
                </label>
                <SettingsInfoTip
                  label="设备密码"
                  text={
                    authMode === "password_keychain"
                      ? "密码将安全保存在系统钥匙串中，绝不写入配置文件或明文回显。"
                      : "密码仅保留在本次运行内存中，应用退出后自动销毁，绝不写入磁盘。"
                  }
                />
              </div>
              {credentialStatus?.has_keychain_password === null ? (
                <span role="status">
                  未查询系统钥匙串，临时密码仅在本次运行期间有效。
                </span>
              ) : null}
              <div className="schema-list-add">
                <input
                  id="runtime-ssh-pwd"
                  className="input"
                  type="password"
                  autoComplete="off"
                  value={passwordInput}
                  placeholder={
                    hasStoredPassword
                      ? "已保存设备密码，输入新密码可更新"
                      : "输入设备密码"
                  }
                  onChange={(e) => setPasswordInput(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter") {
                      e.preventDefault();
                      void handleSaveAndConnect();
                    }
                  }}
                />
                {hasStoredPassword ? (
                  <button
                    type="button"
                    className="btn btn-ghost btn-sm"
                    disabled={busyAction === "clear-password"}
                    onClick={async () => {
                      setBusyAction("clear-password");
                      try {
                        await onClearPassword();
                      } finally {
                        setBusyAction(null);
                      }
                    }}
                  >
                    清除密码
                  </button>
                ) : null}
              </div>
            </div>
          )}

          <div className="schema-actions">
            <button
              type="button"
              className="btn btn-primary btn-sm"
              disabled={busyAction === "save-connect" || busyAction === "install-key"}
              onClick={() => void handleSaveAndConnect()}
            >
              {busyAction === "save-connect" ? "连接中..." : "保存并连接"}
            </button>
          </div>
        </section>

        {/* 2. 外观与窗口行为（2 列左右并排，即时自动保存） */}
        <section className="settings-section" aria-label="外观与窗口行为">
          <div className="settings-section-head">
            <h2 className="settings-section-title">外观与窗口行为</h2>
          </div>

          <div className="settings-prefs-grid">
            <div className="schema-field">
              <span className="schema-label">外观主题</span>
              <SegmentedControl
                id="settings-theme"
                ariaLabel="外观主题"
                options={THEME_OPTIONS}
                value={theme}
                onChange={handleThemeSelect}
              />
            </div>

            <div className="settings-tray-col">
              <div className="toggle-row">
                <span className="toggle-switch">
                  <input
                    id={closeToTrayId}
                    type="checkbox"
                    className="toggle-input"
                    checked={closeToTray}
                    onChange={(e) => handleToggleCloseToTray(e.target.checked)}
                  />
                  <span className="toggle-track" aria-hidden="true" />
                </span>
                <label className="schema-label" htmlFor={closeToTrayId}>
                  最小化到托盘
                </label>
              </div>

              <div className="toggle-row">
                <span className="toggle-switch">
                  <input
                    id={startMinimizedId}
                    type="checkbox"
                    className="toggle-input"
                    checked={startMinimized}
                    onChange={(e) => handleToggleStartMinimized(e.target.checked)}
                  />
                  <span className="toggle-track" aria-hidden="true" />
                </span>
                <label className="schema-label" htmlFor={startMinimizedId}>
                  启动时最小化到托盘
                </label>
              </div>
            </div>
          </div>
        </section>

        {/* 3. 数据目录（2 列紧凑网格，点击/右键即复制） */}
        <section className="settings-section" aria-label="数据目录">
          <div className="settings-section-head">
            <h2 className="settings-section-title">数据目录</h2>
          </div>

          {pathRows.length === 0 ? (
            <div
              className="settings-paths-grid"
              aria-busy="true"
              aria-label="正在加载数据目录"
            >
              {Array.from({ length: 4 }, (_, idx) => (
                <div key={idx} className="settings-path-skeleton" />
              ))}
            </div>
          ) : (
            <div className="settings-paths-grid" role="list" aria-label="数据目录列表">
              {pathRows.map((row) => (
                <ContextMenu
                  key={row.label}
                  items={[
                    {
                      id: "copy-path",
                      label: "复制路径",
                      icon: <CopyIcon width={14} height={14} />,
                      onSelect: () => {
                        void handleCopyText(`已复制${row.label}路径`, row.value);
                      },
                    },
                  ]}
                >
                  <div
                    role="listitem"
                    className="settings-path-tile"
                    title={`点击复制 ${row.value}`}
                    onClick={() =>
                      void handleCopyText(`已复制${row.label}路径`, row.value)
                    }
                  >
                    <span className="path-key">{row.label}</span>
                    <span className="path-val" title={row.value}>
                      {row.value}
                    </span>
                    <button
                      type="button"
                      className="btn btn-ghost btn-xs"
                      aria-label={`复制${row.label}路径`}
                      onClick={(e) => {
                        e.stopPropagation();
                        void handleCopyText(`已复制${row.label}路径`, row.value);
                      }}
                    >
                      复制
                    </button>
                  </div>
                </ContextMenu>
              ))}
            </div>
          )}
        </section>
      </div>
    </>
  );
}
