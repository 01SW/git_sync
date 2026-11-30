/** 登录页。 */
import { useState } from 'react';
import type { FormEvent } from 'react';
import { useNavigate } from 'react-router-dom';
import { login } from '../lib/api';
import { useAuth } from '../auth';
import { AuthLayout } from '../components/AuthLayout';
import { IconLock } from '../components/Icons';
import { Spinner } from '../components/Spinner';
import { useToast } from '../components/Toast';
import { errorMessage } from '../utils';

export function LoginPage() {
  const [password, setPassword] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const auth = useAuth();
  const navigate = useNavigate();
  const toast = useToast();

  const handleSubmit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (submitting) return;
    if (password.length === 0) {
      setError('请输入管理员密码');
      return;
    }
    setSubmitting(true);
    setError(null);
    try {
      await login(password);
      auth.markAuthenticated();
      toast.success('登录成功');
      navigate('/', { replace: true });
    } catch (err) {
      setError(errorMessage(err));
      setSubmitting(false);
    }
  };

  return (
    <AuthLayout>
      <div className="auth-card-head">
        <span className="auth-card-icon">
          <IconLock size={20} />
        </span>
        <h2 className="auth-title">欢迎回来</h2>
        <p className="auth-subtitle">请输入管理员密码以继续</p>
      </div>

      <form className="auth-form" onSubmit={handleSubmit} noValidate>
        <div className="field">
          <label className="field-label" htmlFor="login-password">
            管理员密码
          </label>
          <input
            id="login-password"
            className="input"
            type="password"
            autoComplete="current-password"
            placeholder="请输入密码"
            value={password}
            onChange={(event) => {
              setPassword(event.target.value);
              if (error) setError(null);
            }}
            disabled={submitting}
            autoFocus
          />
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
              登录中…
            </>
          ) : (
            '登录'
          )}
        </button>
      </form>
    </AuthLayout>
  );
}
