import {useEffect, useState, type FormEvent} from 'react';
import {CheckCircle2, Eye, EyeOff, KeyRound, LogOut, ShieldCheck, User, X} from 'lucide-react';
import {BRAND_ICON, BRAND_NAME} from '../lib/vidyagramApi';
import {useAuth} from './AuthContext';
import {showToast} from './Toast';

export function LoginModal() {
  const {
    user,
    vgSession,
    loginModalOpen,
    initialTab,
    closeLoginModal,
    signInWithGoogle,
    signOutAll,
    refreshVgSession,
  } = useAuth();

  const [tab, setTab] = useState<'google' | 'vidyagram'>(initialTab);
  const [vgMode, setVgMode] = useState<'login' | 'register'>('login');
  const [identifier, setIdentifier] = useState('');
  const [name, setName] = useState('');
  const [mobile, setMobile] = useState('');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [showPassword, setShowPassword] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);

  useEffect(() => {
    if (loginModalOpen) {
      setTab(initialTab);
      setFormError(null);
    }
  }, [loginModalOpen, initialTab]);

  if (!loginModalOpen) return null;

  const handleVgSubmit = async (e: FormEvent) => {
    e.preventDefault();
    setFormError(null);

    if (vgMode === 'login') {
      if (!identifier.trim() || !password) {
        setFormError('Enter your mobile number or email and password.');
        return;
      }
      setSubmitting(true);
      try {
        const res = await fetch('/api/vg/login', {
          method: 'POST',
          credentials: 'same-origin',
          headers: {
            'Content-Type': 'application/json',
            'X-Requested-With': 'XMLHttpRequest',
          },
          body: JSON.stringify({identifier: identifier.trim(), password}),
        });
        const data = (await res.json().catch(() => null)) as {ok?: boolean; error?: string} | null;
        if (!res.ok || !data?.ok) {
          setFormError(data?.error || 'Login failed. Please check credentials.');
          return;
        }
        await refreshVgSession();
        showToast('Vidyagram account linked!', 'success');
        setPassword('');
        closeLoginModal();
      } catch {
        setFormError('Network error while signing in.');
      } finally {
        setSubmitting(false);
      }
      return;
    }

    if (!name.trim() || (!mobile.trim() && !email.trim()) || password.length < 4) {
      setFormError('Enter your name, mobile or email, and a password (min 4 characters).');
      return;
    }
    setSubmitting(true);
    try {
      const res = await fetch('/api/vg/register', {
        method: 'POST',
        credentials: 'same-origin',
        headers: {
          'Content-Type': 'application/json',
          'X-Requested-With': 'XMLHttpRequest',
        },
        body: JSON.stringify({
          name: name.trim(),
          mobile: mobile.trim(),
          email: email.trim(),
          password,
        }),
      });
      const data = (await res.json().catch(() => null)) as {
        ok?: boolean;
        linked?: boolean;
        error?: string;
      } | null;
      if (!res.ok || !data?.ok) {
        setFormError(data?.error || 'Could not create account.');
        return;
      }
      await refreshVgSession();
      showToast(
        data.linked ? 'Account created and signed in!' : 'Account created! Sign in now.',
        'success'
      );
      setPassword('');
      if (data.linked) closeLoginModal();
      else setVgMode('login');
    } catch {
      setFormError('Network error while creating account.');
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/65 p-4 backdrop-blur-xs"
      onClick={closeLoginModal}
    >
      <div
        className="relative w-full max-w-md overflow-hidden rounded-2xl border bg-background p-6 text-foreground shadow-2xl"
        onClick={(e) => e.stopPropagation()}
      >
        <button
          type="button"
          onClick={closeLoginModal}
          className="absolute right-4 top-4 rounded-md p-1.5 text-muted-foreground hover:bg-muted hover:text-foreground"
          aria-label="Close login"
        >
          <X className="h-5 w-5" />
        </button>

        <div className="flex flex-col items-center text-center">
          <div className="h-14 w-14 overflow-hidden rounded-full border bg-muted">
            <img src={BRAND_ICON} alt={BRAND_NAME} className="h-full w-full object-cover" />
          </div>
          <h2 className="mt-3 text-xl font-bold tracking-tight">{BRAND_NAME} Account</h2>
          <p className="mt-1 text-xs text-muted-foreground">
            Sync your batches, watch history, and unlock direct stream & notes access
          </p>
        </div>

        <div className="mt-5 grid grid-cols-2 gap-2 rounded-lg bg-muted p-1">
          <button
            type="button"
            onClick={() => {
              setTab('google');
              setFormError(null);
            }}
            className={`cursor-pointer rounded-md py-2 text-xs font-semibold transition-colors ${
              tab === 'google'
                ? 'bg-background text-foreground shadow-xs'
                : 'text-muted-foreground hover:text-foreground'
            }`}
          >
            Student Login
          </button>
          <button
            type="button"
            onClick={() => {
              setTab('vidyagram');
              setFormError(null);
            }}
            className={`cursor-pointer rounded-md py-2 text-xs font-semibold transition-colors ${
              tab === 'vidyagram'
                ? 'bg-background text-foreground shadow-xs'
                : 'text-muted-foreground hover:text-foreground'
            }`}
          >
            Course Account
          </button>
        </div>

        {tab === 'google' ? (
          <div className="mt-5 space-y-4">
            {user ? (
              <div className="rounded-xl border bg-muted/40 p-4">
                <div className="flex items-center gap-3">
                  {user.photoURL ? (
                    <img
                      src={user.photoURL}
                      alt={user.displayName || 'Student'}
                      referrerPolicy="no-referrer"
                      className="h-11 w-11 rounded-full border object-cover"
                    />
                  ) : (
                    <div className="grid h-11 w-11 place-items-center rounded-full bg-[#5a4bda] text-white">
                      <User className="h-5 w-5" />
                    </div>
                  )}
                  <div className="min-w-0 flex-1">
                    <p className="truncate text-sm font-semibold">
                      {user.displayName || 'GB STUDY Student'}
                    </p>
                    <p className="truncate text-xs text-muted-foreground">{user.email}</p>
                  </div>
                  <CheckCircle2 className="h-5 w-5 shrink-0 text-green-500" />
                </div>
                <p className="mt-3 text-xs text-muted-foreground">
                  Enrolled batches and watch history are synced to your cloud account.
                </p>
                <div className="mt-4 flex gap-2">
                  <button
                    type="button"
                    onClick={() => setTab('vidyagram')}
                    className="flex-1 cursor-pointer rounded-lg border px-3 py-2 text-xs font-medium hover:bg-accent"
                  >
                    {vgSession.linked ? 'Course Linked' : 'Link Course Account'}
                  </button>
                  <button
                    type="button"
                    onClick={() => void signOutAll()}
                    className="inline-flex cursor-pointer items-center gap-1.5 rounded-lg bg-destructive/10 px-3 py-2 text-xs font-semibold text-destructive hover:bg-destructive/20"
                  >
                    <LogOut className="h-3.5 w-3.5" />
                    Sign Out
                  </button>
                </div>
              </div>
            ) : (
              <>
                <button
                  type="button"
                  onClick={() => void signInWithGoogle()}
                  className="flex w-full cursor-pointer items-center justify-center gap-2.5 rounded-xl bg-[#5a4bda] px-4 py-3 text-sm font-semibold text-white transition hover:bg-[#4c3ec7]"
                >
                  <ShieldCheck className="h-5 w-5" />
                  <span>Continue with Google</span>
                </button>
                <p className="text-center text-xs text-muted-foreground">
                  Have a Vidyagram mobile/password account for locked notes? Switch to{' '}
                  <button
                    type="button"
                    onClick={() => setTab('vidyagram')}
                    className="cursor-pointer font-semibold text-[#5a4bda] hover:underline dark:text-[#29ff94]"
                  >
                    Course Account
                  </button>
                  .
                </p>
              </>
            )}
          </div>
        ) : (
          <div className="mt-5">
            {vgSession.linked ? (
              <div className="rounded-xl border bg-muted/40 p-4">
                <div className="flex items-center gap-3">
                  <div className="grid h-10 w-10 place-items-center rounded-full bg-green-500/15 text-green-500">
                    <KeyRound className="h-5 w-5" />
                  </div>
                  <div className="min-w-0 flex-1">
                    <p className="truncate text-sm font-semibold">
                      {vgSession.name || 'Linked Account'}
                    </p>
                    <p className="text-xs text-muted-foreground">
                      Direct lecture & notes session active
                    </p>
                  </div>
                  <CheckCircle2 className="h-5 w-5 shrink-0 text-green-500" />
                </div>
                <button
                  type="button"
                  onClick={() => void signOutAll()}
                  className="mt-4 inline-flex w-full cursor-pointer items-center justify-center gap-1.5 rounded-lg border px-3 py-2 text-xs font-semibold text-destructive hover:bg-destructive/10"
                >
                  <LogOut className="h-3.5 w-3.5" />
                  Unlink & Sign Out
                </button>
              </div>
            ) : (
              <form onSubmit={(e) => void handleVgSubmit(e)} className="space-y-3">
                <div className="flex items-center justify-between text-xs">
                  <span className="font-medium text-muted-foreground">
                    {vgMode === 'login' ? 'Sign in directly to Vidyagram' : 'Create new account'}
                  </span>
                  <button
                    type="button"
                    onClick={() => {
                      setVgMode((m) => (m === 'login' ? 'register' : 'login'));
                      setFormError(null);
                    }}
                    className="cursor-pointer font-semibold text-[#5a4bda] hover:underline dark:text-[#29ff94]"
                  >
                    {vgMode === 'login' ? 'Create Account' : 'Already have an account?'}
                  </button>
                </div>

                {vgMode === 'login' ? (
                  <input
                    type="text"
                    value={identifier}
                    onChange={(e) => setIdentifier(e.target.value)}
                    placeholder="Mobile number or Email"
                    autoComplete="username"
                    className="w-full rounded-xl border bg-background px-3.5 py-2.5 text-sm outline-none focus:border-[#5a4bda]"
                  />
                ) : (
                  <>
                    <input
                      type="text"
                      value={name}
                      onChange={(e) => setName(e.target.value)}
                      placeholder="Full Name"
                      autoComplete="name"
                      className="w-full rounded-xl border bg-background px-3.5 py-2.5 text-sm outline-none focus:border-[#5a4bda]"
                    />
                    <input
                      type="tel"
                      value={mobile}
                      onChange={(e) => setMobile(e.target.value.replace(/\D/g, '').slice(0, 10))}
                      placeholder="10-digit Mobile Number"
                      autoComplete="tel"
                      className="w-full rounded-xl border bg-background px-3.5 py-2.5 text-sm outline-none focus:border-[#5a4bda]"
                    />
                    <input
                      type="email"
                      value={email}
                      onChange={(e) => setEmail(e.target.value)}
                      placeholder="Email (optional)"
                      autoComplete="email"
                      className="w-full rounded-xl border bg-background px-3.5 py-2.5 text-sm outline-none focus:border-[#5a4bda]"
                    />
                  </>
                )}

                <div className="relative">
                  <input
                    type={showPassword ? 'text' : 'password'}
                    value={password}
                    onChange={(e) => setPassword(e.target.value)}
                    placeholder="Password"
                    autoComplete={vgMode === 'login' ? 'current-password' : 'new-password'}
                    className="w-full rounded-xl border bg-background px-3.5 py-2.5 pr-10 text-sm outline-none focus:border-[#5a4bda]"
                  />
                  <button
                    type="button"
                    onClick={() => setShowPassword((v) => !v)}
                    className="absolute right-3 top-1/2 -translate-y-1/2 text-muted-foreground hover:text-foreground"
                    aria-label={showPassword ? 'Hide password' : 'Show password'}
                  >
                    {showPassword ? <EyeOff className="h-4 w-4" /> : <Eye className="h-4 w-4" />}
                  </button>
                </div>

                {formError && <p className="text-xs font-medium text-destructive">{formError}</p>}

                <button
                  type="submit"
                  disabled={submitting}
                  className="w-full cursor-pointer rounded-xl bg-[#5a4bda] py-2.5 text-sm font-semibold text-white transition hover:bg-[#4c3ec7] disabled:opacity-60"
                >
                  {submitting
                    ? 'Please wait...'
                    : vgMode === 'login'
                      ? 'Login'
                      : 'Create Account'}
                </button>
              </form>
            )}
          </div>
        )}
      </div>
    </div>
  );
}
