import { useId, useState, type FormEvent } from "react";

export interface HardwareOnboardingProps {
  /** 是否处于连接中（外部连接状态或表单提交期间均可驱动呼吸指示灯）。 */
  connecting?: boolean;
  /** 最近一次连接错误说明。 */
  boardError?: string | null;
  /** 可选默认地址提示（如 `10.79.64.1`）。 */
  defaultHostHint?: string | null;
  /** 提交设备密码（空串表示尝试免密登录）。 */
  onConnect: (password: string) => Promise<void> | void;
  /** 打开连接设置视图。 */
  onOpenSettings: () => void;
}

/**
 * 未连接态居中硬件引导舞台：
 * - 纯内联 SVG 呈现松果 CAM 2.4″ 硬件轮廓，深浅双主题自适应；
 * - 连接中仅亮起克制呼吸指示灯，日常完全静止；
 * - 提交后立即清空输入密码，严守凭据零滞留铁律。
 */
export function HardwareOnboarding({
  connecting: externalConnecting = false,
  boardError = null,
  defaultHostHint = null,
  onConnect,
  onOpenSettings,
}: HardwareOnboardingProps) {
  const passwordInputId = useId();
  const [password, setPassword] = useState("");
  const [submitting, setSubmitting] = useState(false);

  const isConnecting = externalConnecting || submitting;

  const handleSubmit = async (event: FormEvent<HTMLFormElement>): Promise<void> => {
    event.preventDefault();
    if (isConnecting) {
      return;
    }
    const secret = password;
    setPassword("");
    setSubmitting(true);
    try {
      await onConnect(secret);
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <section className="onboarding-stage" aria-label="连接松果 CAM 设备">
      <div className="onboarding-card">
        <div className="onboarding-illustration" aria-hidden="true">
          <svg
            className="onboarding-svg"
            width="216"
            height="148"
            viewBox="0 0 216 148"
            fill="none"
          >
            {/* 顶部物理功能键微凸起 */}
            <rect
              x="148"
              y="12"
              width="22"
              height="5"
              rx="2.5"
              fill="var(--surface-2)"
              stroke="var(--border-strong)"
              strokeWidth="1.2"
            />

            {/* 松果 CAM 机身主体轮廓 */}
            <rect
              x="20"
              y="17"
              width="176"
              height="114"
              rx="18"
              fill="var(--surface)"
              stroke="var(--border-strong)"
              strokeWidth="1.5"
            />

            {/* 左侧 2.4″ 4:3 触控显示屏 */}
            <rect
              x="34"
              y="31"
              width="108"
              height="86"
              rx="9"
              fill="var(--icon-well-bg)"
              stroke="var(--border)"
              strokeWidth="1.2"
            />

            {/* 屏幕内克制几何待机网格线（静止无噪点） */}
            <rect
              x="46"
              y="45"
              width="34"
              height="24"
              rx="4"
              fill="var(--surface-2)"
              opacity="0.72"
            />
            <rect
              x="86"
              y="45"
              width="44"
              height="24"
              rx="4"
              fill="var(--surface-2)"
              opacity="0.46"
            />
            <rect
              x="46"
              y="76"
              width="84"
              height="26"
              rx="4"
              fill="var(--surface-2)"
              opacity="0.34"
            />

            {/* 右侧镜头环与状态指示灯 */}
            <circle
              cx="168"
              cy="64"
              r="14"
              fill="var(--bg-subtle)"
              stroke="var(--border-strong)"
              strokeWidth="1.4"
            />
            <circle
              cx="168"
              cy="64"
              r="6.5"
              fill="var(--icon-well-bg)"
              stroke="var(--fg-subtle)"
              strokeWidth="1.2"
              opacity="0.75"
            />

            {/* 状态呼吸灯：仅在连接中平滑脉动 */}
            <circle
              cx="168"
              cy="98"
              r="3.5"
              className={isConnecting ? "onboarding-led is-connecting" : "onboarding-led"}
            />

            {/* 底部 USB-C 接口示意 */}
            <rect
              x="92"
              y="131"
              width="32"
              height="4"
              rx="2"
              fill="var(--surface-2)"
            />
          </svg>
        </div>

        <div className="onboarding-heading">
          <h2 className="onboarding-title">连接松果 CAM</h2>
          {boardError ? (
            <p className="onboarding-error" role="alert">
              {boardError}
            </p>
          ) : (
            <p className="onboarding-hint">
              {defaultHostHint ? (
                <>
                  插入 USB 数据线或接入同一局域网（默认 <span className="mono">{defaultHostHint}</span>）
                </>
              ) : (
                "插入 USB 数据线或接入同一局域网后输入密码连接"
              )}
            </p>
          )}
        </div>

        <form className="onboarding-form" onSubmit={(event) => void handleSubmit(event)}>
          <div className="schema-field">
            <label className="schema-label" htmlFor={passwordInputId}>
              设备密码
            </label>
            <input
              id={passwordInputId}
              type="password"
              className="input"
              autoComplete="off"
              value={password}
              placeholder="留空将尝试免密登录"
              disabled={isConnecting}
              onChange={(event) => setPassword(event.target.value)}
            />
          </div>

          <div className="onboarding-actions">
            <button
              type="submit"
              className="btn btn-primary onboarding-submit-btn"
              disabled={isConnecting}
            >
              {isConnecting ? "连接中..." : "连接设备"}
            </button>
            <button
              type="button"
              className="btn btn-ghost btn-sm"
              onClick={onOpenSettings}
            >
              连接设置
            </button>
          </div>
        </form>
      </div>
    </section>
  );
}
