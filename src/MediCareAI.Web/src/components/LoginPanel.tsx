import { useState, type FormEvent } from 'react';
import type { CapabilitiesResponse } from '../types/api';

interface LoginPanelProps {
  capabilities: CapabilitiesResponse | null;
  error: string | null;
  isSubmitting: boolean;
  onLogin: (username: string, password: string) => Promise<void>;
}

export function LoginPanel({ capabilities, error, isSubmitting, onLogin }: LoginPanelProps) {
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [localError, setLocalError] = useState<string | null>(null);

  async function handleSubmit(event: FormEvent) {
    event.preventDefault();
    const trimmedUser = username.trim();
    if (!trimmedUser || !password) {
      setLocalError('يرجى إدخال اسم المستخدم وكلمة المرور.');
      return;
    }
    setLocalError(null);
    await onLogin(trimmedUser, password);
    setPassword('');
  }

  const webAuthEnabled = capabilities?.webAuth ?? true;

  return (
    <section className="card login-card" aria-labelledby="login-heading">
      <div className="card-header">
        <div>
          <h2 id="login-heading">تسجيل الدخول إلى واجهة MediCareAI</h2>
          <p className="muted-text">
            تُدار جلسة الدخول بملف تعريف ارتباط آمن (`HttpOnly`, `SameSite=Strict`) دون حفظ أي
            مفاتيح سرية في المتصفح.
          </p>
        </div>
        <span className="pill pill-info">
          الوضع الشبكي: {capabilities?.networkMode === 'lan-demo' ? 'LAN آمن (HTTPS/TLS)' : 'Loopback محلي'}
        </span>
      </div>

      {!webAuthEnabled ? (
        <div className="alert alert-warn" role="status">
          لم تُضبط حسابات تسجيل الدخول للويب على الخادم (`MEDICARE_ADMIN_PASSWORD` أو
          `MEDICARE_USER_PASSWORD`). في وضع التطوير المحلي يمكنك تشغيل Vite مع `MEDICARE_ADMIN_KEY`.
        </div>
      ) : null}

      {localError ? (
        <div className="alert alert-warn" role="alert">
          {localError}
        </div>
      ) : null}

      {error ? (
        <div className="alert alert-danger" role="alert">
          {error}
        </div>
      ) : null}

      <form className="login-form" onSubmit={handleSubmit} noValidate>
        <div className="field-group">
          <label htmlFor="login-username">اسم المستخدم</label>
          <input
            id="login-username"
            type="text"
            dir="ltr"
            autoComplete="username"
            value={username}
            onChange={(e) => setUsername(e.target.value)}
            disabled={isSubmitting || !webAuthEnabled}
            placeholder="operator أو admin"
            maxLength={64}
          />
        </div>

        <div className="field-group">
          <label htmlFor="login-password">كلمة المرور</label>
          <input
            id="login-password"
            type="password"
            dir="ltr"
            autoComplete="current-password"
            value={password}
            onChange={(e) => setPassword(e.target.value)}
            disabled={isSubmitting || !webAuthEnabled}
            maxLength={256}
          />
        </div>

        <div className="login-actions">
          <button
            type="submit"
            className="btn btn-primary"
            disabled={isSubmitting || !webAuthEnabled}
          >
            {isSubmitting ? 'جارٍ التحقق...' : 'تسجيل الدخول'}
          </button>
          <span className="muted-text">
            المستخدم العادي يتابع الجلسات والقياسات والمحادثة، بينما تسجيل وإلغاء الأجهزة للمسؤول فقط.
          </span>
        </div>
      </form>
    </section>
  );
}
