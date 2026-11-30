/** 首次初始化管理员密码页。 */
import { useState } from 'react';
import type { FormEvent } from 'react';
import { useNavigate } from 'react-router-dom';
import { setupAdmin } from '../lib/api';
import { useAuth } from '../auth';
import { AuthLayout } from '../components/AuthLayout';
import { IconShield } from '../components/Icons';
import { Spinner } from '../components/Spinner';
import { useToast } from '../components/Toast';
import { errorMessage } from '../utils';

export function SetupPage() {
  const [password, setPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const auth = useAuth();
  const navigate = useNavigate();
  const toast = useToast();

  const handleSubmit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (submitting) return;
    if (password.length < 8) {
      setError('密码至少 8 位');
      return;
    }
    if (password !== confirmPassword) {
      setError('两次输入的密码不一致');
      return;
    }
    setSubmitting(true);
    setError(null);
    try {
      await setupAdmin(password, confirmPassword);
      auth.markAuthenticated();
      toast.success('初始化完成，已自动登录');
      navigate('/', { replace: true });
    } catch (err) {
      setError(errorMessage(err));
      setSubmitting(false);
    }
  };

  return (
    <AuthLayout>
      <div className="auth-card-head">
        <span className="auth-card-icon auth-card-icon-warn">
          <IconShield size={20} />
        </span>
        <h2 className="auth-title">初始化管理密码</h2>
        <p className="auth-subtitle">首次使用，请为管理员账号设置密码</p>
      </div>

      <form className="auth-form" onSubmit={handleSubmit} noValidate>
        <div className="field">
          <label className="field-label" htmlFor="setup-password">
            新密码
            <span className="field-required" aria-hidden="true">*</span>
          </label>
          <input
            id="setup-password"
            className="input"
            type="password"
            autoComplete="new-password"
            placeholder="至少 8 位字符"
            value={password}
            onChange={(event) => {
              setPassword(event.target.value);
              if (error) setError(null);
            }}
            disabled={submitting}
            autoFocus
          />
        </div>

        <div className="field">
          <label className="field-label" htmlFor="setup-confirm">
            确认密码
            <span className="field-required" aria-hidden="true">*</span>
          </label>
          <input
            id="setup-confirm"
            className="input"
            type="password"
            autoComplete="new-password"
            placeholder="再次输入密码"
            value={confirmPassword}
            onChange={(event) => {
              setConfirmPassword(event.target.value);
              if (error) setError(null);
            }}
            disabled={submitting}
          />
          <p className="field-hint">密码至少 8 位，请妥善保管，这是登录管理界面的唯一凭据。</p>
        </div>

        {error ? (
          <p className="auth-error" role="alert">
            {error}
          </p>
        ) : null}

        <button type="submit" className="btn btn-primary btn-block" disabled={submitting}>
          {submitting ? (
            <>
              <Spinner size={16} />
              正在初始化…
            </>
          ) : (
            '创建密码并登录'
          )}
        </button>
      </form>
    </AuthLayout>
  );
}
