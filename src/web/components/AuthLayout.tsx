/** 认证页（登录 / 初始化）共用布局：左侧品牌介绍 + 右侧表单卡片。 */
import type { ReactNode } from 'react';
import { useAuth } from '../auth';
import { formatVersion } from '../utils';
import { IconCheck, IconGitBranch, IconLock, IconRuns, IconShield } from './Icons';
import { ThemeToggle } from './ThemeToggle';

const FEATURES: ReadonlyArray<{ icon: ReactNode; text: string }> = [
  { icon: <IconRuns size={15} />, text: '定时同步与本地镜像备份，一处统一管理' },
  { icon: <IconCheck size={15} />, text: '分支级冲突检测，结果摘要清晰可查' },
  { icon: <IconLock size={15} />, text: 'SSH 密钥与 HTTPS 令牌加密存储' },
  { icon: <IconShield size={15} />, text: '失败告警邮件与恢复通知' },
];

export function AuthLayout({ children }: { children: ReactNode }) {
  const { status } = useAuth();
  const version = formatVersion(status.version);

  return (
    <div className="auth-page">
      <aside className="auth-brand-panel">
        <div className="auth-brand-deco auth-brand-deco-1" aria-hidden="true" />
        <div className="auth-brand-deco auth-brand-deco-2" aria-hidden="true" />
        <div className="auth-brand-top">
          <span className="brand-logo brand-logo-lg">
            <IconGitBranch size={22} />
          </span>
          <span className="auth-brand-titles">
            <span className="auth-brand-name">Git Sync</span>
            <span className="auth-brand-sub">仓库同步中心</span>
          </span>
        </div>
        <div className="auth-brand-copy">
          <h1 className="auth-brand-headline">
            让仓库同步
            <br />
            自动、可靠、可观测
          </h1>
          <p className="auth-brand-desc">
            集中管理 Git 仓库之间的同步与本地镜像备份，冲突与失败第一时间通过邮件告警。
          </p>
          <ul className="auth-feature-list">
            {FEATURES.map((feature) => (
              <li key={feature.text}>
                <span className="auth-feature-icon">{feature.icon}</span>
                {feature.text}
              </li>
            ))}
          </ul>
        </div>
        <div className="auth-brand-footer">
          <span>Git Sync {version}</span>
          <span>·</span>
          <span>内网自托管</span>
        </div>
      </aside>

      <main className="auth-main">
        <div className="auth-theme-toggle">
          <ThemeToggle />
        </div>
        <div className="auth-mobile-brand">
          <span className="brand-logo">
            <IconGitBranch size={18} />
          </span>
          <span className="auth-brand-titles">
            <span className="auth-brand-name">Git Sync</span>
            <span className="auth-brand-sub">仓库同步中心</span>
          </span>
        </div>
        <div className="auth-card">{children}</div>
        <p className="auth-footer-note">
          <IconLock size={13} />
          会话使用 HttpOnly Cookie 保护
        </p>
      </main>
    </div>
  );
}
