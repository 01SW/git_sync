/** 设置页：SMTP 邮件告警、系统参数、运行时信息与管理员改密。 */
import { useCallback, useEffect, useState } from 'react';
import type { FormEvent } from 'react';
import {
  ApiError,
  changePassword,
  getSettings,
  sendTestEmail,
  updateSettings,
} from '../lib/api';
import { LoadError } from '../components/EmptyState';
import { Field, FormSection, Switch } from '../components/Form';
import { IconBell, IconLock, IconServer, IconShield } from '../components/Icons';
import { Spinner } from '../components/Spinner';
import { Badge, SchedulerBadge } from '../components/StatusBadge';
import { useToast } from '../components/Toast';
import { useAppUi, useRefreshSignal } from '../hooks';
import type { SettingsDto, SettingsInput } from '../../shared/types';
import { cn, errorMessage, formatUptime, formatVersion, validateEmailList } from '../utils';

interface SettingsFormState {
  smtpHost: string;
  smtpPort: string;
  smtpSecure: boolean;
  smtpUser: string;
  smtpFrom: string;
  defaultAlertEmails: string;
  alertCooldownMinutes: string;
  recoveryEmailEnabled: boolean;
  maxConcurrentRuns: string;
  runRetentionDays: string;
  gitTimeoutSeconds: string;
}

function formFromSettings(settings: SettingsDto): SettingsFormState {
  return {
    smtpHost: settings.smtp.host,
    smtpPort: String(settings.smtp.port),
    smtpSecure: settings.smtp.secure,
    smtpUser: settings.smtp.user,
    smtpFrom: settings.smtp.from,
    defaultAlertEmails: settings.defaultAlertEmails,
    alertCooldownMinutes: String(settings.alertCooldownMinutes),
    recoveryEmailEnabled: settings.recoveryEmailEnabled,
    maxConcurrentRuns: String(settings.maxConcurrentRuns),
    runRetentionDays: String(settings.runRetentionDays),
    gitTimeoutSeconds: String(settings.gitTimeoutSeconds),
  };
}

function NumberField({
  id,
  label,
  value,
  min,
  max,
  hint,
  error,
  onChange,
}: {
  id: string;
  label: string;
  value: string;
  min: number;
  max: number;
  hint?: string;
  error?: string;
  onChange: (value: string) => void;
}) {
  return (
    <Field label={label} htmlFor={id} hint={hint} error={error}>
      <input
        id={id}
        className="input"
        type="number"
        min={min}
        max={max}
        step={1}
        value={value}
        onChange={(event) => onChange(event.target.value)}
      />
    </Field>
  );
}

export function SettingsPage() {
  const [settings, setSettings] = useState<SettingsDto | null>(null);
  const [form, setForm] = useState<SettingsFormState | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [emailErrors, setEmailErrors] = useState<Record<string, string>>({});
  const [systemErrors, setSystemErrors] = useState<Record<string, string>>({});
  const [smtpPassword, setSmtpPassword] = useState('');
  const [clearPassword, setClearPassword] = useState(false);
  const [testTo, setTestTo] = useState('');
  const [savingEmail, setSavingEmail] = useState(false);
  const [savingSystem, setSavingSystem] = useState(false);
  const [testing, setTesting] = useState(false);
  const [currentPassword, setCurrentPassword] = useState('');
  const [newPassword, setNewPassword] = useState('');
  const [confirmNewPassword, setConfirmNewPassword] = useState('');
  const [passwordError, setPasswordError] = useState<string | null>(null);
  const [changingPassword, setChangingPassword] = useState(false);
  const { setGlobalError } = useAppUi();
  const toast = useToast();

  const load = useCallback(async () => {
    try {
      const response = await getSettings();
      setSettings(response);
      setForm(formFromSettings(response));
      setLoadError(null);
      setGlobalError(null);
    } catch (error) {
      const message = errorMessage(error);
      setLoadError(message);
      setGlobalError(message);
    }
  }, [setGlobalError]);

  useEffect(() => {
    void load();
  }, [load]);

  useRefreshSignal(() => {
    void load();
  });

  const setField = <K extends keyof SettingsFormState>(key: K, value: SettingsFormState[K]) => {
    setForm((previous) => (previous ? { ...previous, [key]: value } : previous));
    setEmailErrors((previous) => {
      if (!previous[key]) return previous;
      const next = { ...previous };
      delete next[key];
      return next;
    });
    setSystemErrors((previous) => {
      if (!previous[key]) return previous;
      const next = { ...previous };
      delete next[key];
      return next;
    });
  };

  const handleSaveEmail = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!form || savingEmail) return;
    const errors: Record<string, string> = {};
    const port = Number(form.smtpPort);
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      errors.smtpPort = '端口需为 1-65535 的整数';
    }
    const cooldown = Number(form.alertCooldownMinutes);
    if (!Number.isInteger(cooldown) || cooldown < 0 || cooldown > 10080) {
      errors.alertCooldownMinutes = '冷却时间需为 0-10080 分钟';
    }
    const emailError = validateEmailList(form.defaultAlertEmails);
    if (emailError) errors.defaultAlertEmails = emailError;
    setEmailErrors(errors);
    if (Object.keys(errors).length > 0) {
      toast.error('请检查邮件设置中的格式');
      return;
    }
    setSavingEmail(true);
    const payload: SettingsInput = {
      smtp: {
        host: form.smtpHost.trim(),
        port,
        secure: form.smtpSecure,
        user: form.smtpUser.trim(),
        from: form.smtpFrom.trim(),
      },
      defaultAlertEmails: form.defaultAlertEmails.trim(),
      alertCooldownMinutes: cooldown,
      recoveryEmailEnabled: form.recoveryEmailEnabled,
    };
    if (payload.smtp) {
      if (smtpPassword.length > 0) payload.smtp.password = smtpPassword;
      if (clearPassword) payload.smtp.clearPassword = true;
    }
    try {
      const response = await updateSettings(payload);
      setSettings(response);
      setForm(formFromSettings(response));
      setSmtpPassword('');
      setClearPassword(false);
      toast.success('邮件设置已保存');
    } catch (error) {
      if (error instanceof ApiError && error.issues.length > 0) {
        const mapped: Record<string, string> = {};
        for (const issue of error.issues) {
          if (!issue.path) continue;
          const key = issue.path.startsWith('smtp.') ? issue.path.slice(5) : issue.path;
          mapped[key.startsWith('smtp') ? key : `smtp${key.charAt(0).toUpperCase()}${key.slice(1)}`] =
            issue.message;
        }
        setEmailErrors(mapped);
      }
      toast.error(errorMessage(error));
    } finally {
      setSavingEmail(false);
    }
  };

  const handleSaveSystem = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!form || savingSystem) return;
    const errors: Record<string, string> = {};
    const maxConcurrent = Number(form.maxConcurrentRuns);
    if (!Number.isInteger(maxConcurrent) || maxConcurrent < 1 || maxConcurrent > 8) {
      errors.maxConcurrentRuns = '需为 1-8 的整数';
    }
    const retention = Number(form.runRetentionDays);
    if (!Number.isInteger(retention) || retention < 1 || retention > 365) {
      errors.runRetentionDays = '需为 1-365 的整数';
    }
    const timeout = Number(form.gitTimeoutSeconds);
    if (!Number.isInteger(timeout) || timeout < 30 || timeout > 7200) {
      errors.gitTimeoutSeconds = '需为 30-7200 的整数';
    }
    setSystemErrors(errors);
    if (Object.keys(errors).length > 0) {
      toast.error('请检查系统参数中的数值范围');
      return;
    }
    setSavingSystem(true);
    try {
      const response = await updateSettings({
        maxConcurrentRuns: maxConcurrent,
        runRetentionDays: retention,
        gitTimeoutSeconds: timeout,
      });
      setSettings(response);
      setForm(formFromSettings(response));
      toast.success('系统参数已保存');
    } catch (error) {
      if (error instanceof ApiError && error.issues.length > 0) {
        const mapped: Record<string, string> = {};
        for (const issue of error.issues) {
          if (issue.path) mapped[issue.path] = issue.message;
        }
        setSystemErrors(mapped);
      }
      toast.error(errorMessage(error));
    } finally {
      setSavingSystem(false);
    }
  };

  const handleTestEmail = async () => {
    if (testing) return;
    const emailError = testTo.trim() ? validateEmailList(testTo) : null;
    if (emailError) {
      toast.error(emailError);
      return;
    }
    setTesting(true);
    try {
      const response = await sendTestEmail(testTo.trim() || undefined);
      toast.success(response.message || '测试邮件已发送');
    } catch (error) {
      toast.error(errorMessage(error));
    } finally {
      setTesting(false);
    }
  };

  const handleChangePassword = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (changingPassword) return;
    if (!currentPassword) {
      setPasswordError('请输入当前密码');
      return;
    }
    if (newPassword.length < 8) {
      setPasswordError('新密码至少 8 位');
      return;
    }
    if (newPassword !== confirmNewPassword) {
      setPasswordError('两次输入的新密码不一致');
      return;
    }
    setChangingPassword(true);
    setPasswordError(null);
    try {
      await changePassword(currentPassword, newPassword);
      toast.success('管理员密码已更新');
      setCurrentPassword('');
      setNewPassword('');
      setConfirmNewPassword('');
    } catch (error) {
      setPasswordError(errorMessage(error));
    } finally {
      setChangingPassword(false);
    }
  };

  if (!settings || !form) {
    return (
      <div className="page">
        {loadError ? (
          <div className="card">
            <LoadError message={loadError} onRetry={() => void load()} />
          </div>
        ) : (
          <>
            <div className="card settings-skeleton">
              <span className="skeleton skeleton-title" />
              <span className="skeleton skeleton-line" />
              <span className="skeleton skeleton-line" />
              <span className="skeleton skeleton-line skeleton-line-short" />
            </div>
            <div className="card settings-skeleton">
              <span className="skeleton skeleton-title" />
              <span className="skeleton skeleton-line" />
              <span className="skeleton skeleton-line skeleton-line-short" />
            </div>
          </>
        )}
      </div>
    );
  }

  return (
    <div className="page">
      <FormSection
        title="邮件通知（SMTP）"
        description="同步失败、推送失败或发生冲突时，通过 SMTP 服务器发送告警邮件"
        actions={<IconBell size={18} className="section-icon" />}
      >
        <form className="form-stack" onSubmit={handleSaveEmail} noValidate>
          <div className="form-grid">
            <Field
              label="SMTP 主机"
              htmlFor="smtp-host"
              hint="例如 smtp.example.com"
            >
              <input
                id="smtp-host"
                className="input input-mono"
                type="text"
                placeholder="smtp.example.com"
                value={form.smtpHost}
                onChange={(event) => setField('smtpHost', event.target.value)}
              />
            </Field>
            <Field label="端口" htmlFor="smtp-port" error={emailErrors.smtpPort} hint="SSL 常用 465，STARTTLS 常用 587">
              <input
                id="smtp-port"
                className="input"
                type="number"
                min={1}
                max={65535}
                step={1}
                value={form.smtpPort}
                onChange={(event) => setField('smtpPort', event.target.value)}
              />
            </Field>
            <Field
              label={
                <>
                  密码
                  {settings.smtp.hasPassword ? (
                    <Badge tone="success">已设置</Badge>
                  ) : (
                    <Badge tone="neutral">未设置</Badge>
                  )}
                </>
              }
              htmlFor="smtp-password"
              hint={settings.smtp.hasPassword ? '留空表示保持已保存的密码不变' : 'SMTP 账户密码或授权码'}
            >
              <input
                id="smtp-password"
                className="input"
                type="password"
                autoComplete="new-password"
                placeholder={settings.smtp.hasPassword ? '••••••••（留空保持不变）' : '输入 SMTP 密码'}
                value={smtpPassword}
                onChange={(event) => setSmtpPassword(event.target.value)}
                disabled={clearPassword}
              />
            </Field>
            <Field label="用户名" htmlFor="smtp-user" hint="部分 SMTP 服务需要，例如 alert@example.com">
              <input
                id="smtp-user"
                className="input input-mono"
                type="text"
                placeholder="alert@example.com"
                value={form.smtpUser}
                onChange={(event) => setField('smtpUser', event.target.value)}
              />
            </Field>
            <Field
              label="发件人"
              htmlFor="smtp-from"
              hint="收件人看到的发件人地址，例如 Git Sync <alert@example.com>"
            >
              <input
                id="smtp-from"
                className="input input-mono"
                type="text"
                placeholder="git-sync <alert@example.com>"
                value={form.smtpFrom}
                onChange={(event) => setField('smtpFrom', event.target.value)}
              />
            </Field>
            <div className="field">
              <span className="field-label">连接加密</span>
              <Switch
                checked={form.smtpSecure}
                onChange={(checked) => setField('smtpSecure', checked)}
                label="使用 SSL/TLS（secure）"
                hint="465 端口通常开启，587 端口通常关闭"
              />
              {settings.smtp.hasPassword ? (
                <label className="checkbox-row">
                  <input
                    type="checkbox"
                    className="checkbox"
                    checked={clearPassword}
                    onChange={(event) => {
                      setClearPassword(event.target.checked);
                      if (event.target.checked) setSmtpPassword('');
                    }}
                  />
                  清除已保存的密码
                </label>
              ) : null}
            </div>
            <Field
              label="默认告警邮箱"
              className="span-2"
              htmlFor="default-alert-emails"
              error={emailErrors.defaultAlertEmails}
              hint="多个邮箱用逗号分隔；同步项未单独配置告警邮箱时使用这里的地址"
            >
              <input
                id="default-alert-emails"
                className="input"
                type="text"
                placeholder="ops@example.com, dev@example.com"
                value={form.defaultAlertEmails}
                onChange={(event) => setField('defaultAlertEmails', event.target.value)}
              />
            </Field>
            <NumberField
              id="alert-cooldown"
              label="告警冷却（分钟）"
              value={form.alertCooldownMinutes}
              min={0}
              max={10080}
              error={emailErrors.alertCooldownMinutes}
              hint="同一同步项在该时间内不重复发送同类告警"
              onChange={(value) => setField('alertCooldownMinutes', value)}
            />
            <div className="field">
              <span className="field-label">恢复通知</span>
              <Switch
                checked={form.recoveryEmailEnabled}
                onChange={(checked) => setField('recoveryEmailEnabled', checked)}
                label="恢复成功后发送通知邮件"
                hint="此前发送过失败告警时生效"
              />
            </div>
          </div>

          <div className="form-row form-save-bar">
            <div className="test-email-row">
              <input
                className="input"
                type="text"
                placeholder="测试收件地址（留空使用默认告警邮箱）"
                value={testTo}
                onChange={(event) => setTestTo(event.target.value)}
              />
              <button
                type="button"
                className="btn btn-secondary"
                onClick={() => void handleTestEmail()}
                disabled={testing}
              >
                {testing ? (
                  <>
                    <Spinner size={14} />
                    发送中…
                  </>
                ) : (
                  '发送测试邮件'
                )}
              </button>
            </div>
            <button type="submit" className="btn btn-primary" disabled={savingEmail}>
              {savingEmail ? (
                <>
                  <Spinner size={14} />
                  保存中…
                </>
              ) : (
                '保存邮件设置'
              )}
            </button>
          </div>
        </form>
      </FormSection>

      <FormSection
        title="系统参数"
        description="调度并发、历史记录保留与 Git 命令超时"
        actions={<IconServer size={18} className="section-icon" />}
      >
        <form className="form-stack" onSubmit={handleSaveSystem} noValidate>
          <div className="form-grid">
            <NumberField
              id="max-concurrent-runs"
              label="最大并发运行数"
              value={form.maxConcurrentRuns}
              min={1}
              max={8}
              error={systemErrors.maxConcurrentRuns}
              hint="同时执行的同步任务数量上限（1-8）"
              onChange={(value) => setField('maxConcurrentRuns', value)}
            />
            <NumberField
              id="run-retention-days"
              label="运行记录保留天数"
              value={form.runRetentionDays}
              min={1}
              max={365}
              error={systemErrors.runRetentionDays}
              hint="超过天数的历史运行记录会被清理（1-365）"
              onChange={(value) => setField('runRetentionDays', value)}
            />
            <NumberField
              id="git-timeout-seconds"
              label="Git 超时（秒）"
              value={form.gitTimeoutSeconds}
              min={30}
              max={7200}
              error={systemErrors.gitTimeoutSeconds}
              hint="单条 Git 命令的最长执行时间（30-7200）"
              onChange={(value) => setField('gitTimeoutSeconds', value)}
            />
          </div>
          <div className="form-row form-row-end form-save-bar">
            <button type="submit" className="btn btn-primary" disabled={savingSystem}>
              {savingSystem ? (
                <>
                  <Spinner size={14} />
                  保存中…
                </>
              ) : (
                '保存系统参数'
              )}
            </button>
          </div>
        </form>
      </FormSection>

      <div className="settings-grid">
        <section className="card form-section">
          <header className="form-section-head">
            <div>
              <h2 className="form-section-title">运行时信息</h2>
              <p className="form-section-desc">只读状态，随页面刷新更新</p>
            </div>
            <IconShield size={18} className="section-icon" />
          </header>
          <div className="form-section-body">
            <dl className="runtime-grid">
              <div className="info-item">
                <dt>版本</dt>
                <dd>{formatVersion(settings.version)}</dd>
              </div>
              <div className="info-item">
                <dt>运行时长</dt>
                <dd>{formatUptime(settings.uptimeSeconds)}</dd>
              </div>
              <div className="info-item">
                <dt>调度器</dt>
                <dd>
                  <SchedulerBadge running={settings.schedulerRunning} />
                </dd>
              </div>
              <div className="info-item">
                <dt>队列中 / 运行中</dt>
                <dd>
                  {settings.queueSize} / {settings.runningCount}
                </dd>
              </div>
              <div className="info-item info-item-wide">
                <dt>数据目录</dt>
                <dd>
                  <code className="code-block">{settings.dataDir}</code>
                </dd>
              </div>
            </dl>
          </div>
        </section>

        <section className="card form-section">
          <header className="form-section-head">
            <div>
              <h2 className="form-section-title">管理员密码</h2>
              <p className="form-section-desc">修改后请使用新密码登录</p>
            </div>
            <IconLock size={18} className="section-icon" />
          </header>
          <div className="form-section-body">
            <form className="form-stack" onSubmit={handleChangePassword} noValidate>
              <Field label="当前密码" htmlFor="current-password">
                <input
                  id="current-password"
                  className="input"
                  type="password"
                  autoComplete="current-password"
                  value={currentPassword}
                  onChange={(event) => {
                    setCurrentPassword(event.target.value);
                    if (passwordError) setPasswordError(null);
                  }}
                />
              </Field>
              <Field label="新密码" htmlFor="new-password" hint="至少 8 位">
                <input
                  id="new-password"
                  className="input"
                  type="password"
                  autoComplete="new-password"
                  value={newPassword}
                  onChange={(event) => {
                    setNewPassword(event.target.value);
                    if (passwordError) setPasswordError(null);
                  }}
                />
              </Field>
              <Field label="确认新密码" htmlFor="confirm-new-password">
                <input
                  id="confirm-new-password"
                  className="input"
                  type="password"
                  autoComplete="new-password"
                  value={confirmNewPassword}
                  onChange={(event) => {
                    setConfirmNewPassword(event.target.value);
                    if (passwordError) setPasswordError(null);
                  }}
                />
              </Field>
              {passwordError ? (
                <p className={cn('form-error')} role="alert">
                  {passwordError}
                </p>
              ) : null}
              <div className="form-row form-row-end">
                <button type="submit" className="btn btn-secondary" disabled={changingPassword}>
                  {changingPassword ? (
                    <>
                      <Spinner size={14} />
                      更新中…
                    </>
                  ) : (
                    '修改密码'
                  )}
                </button>
              </div>
            </form>
          </div>
        </section>
      </div>
    </div>
  );
}
