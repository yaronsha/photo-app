import { useState, type FormEvent } from 'react';
import { isAuthRetryableFetchError } from '@supabase/supabase-js';
import { supabase } from '../../lib/supabase';

// Passwordless sign-in with a one-time code sent by email (Supabase email OTP).
//
// - `shouldCreateUser: false`: only accounts that already exist in Supabase
//   Auth get a code. Nobody can sign up from this form; the server-side
//   ALLOWED_EMAILS check still gates every API call after sign-in.
// - We never say whether an address has an account. Supabase rejects unknown
//   addresses, but the UI shows the same "check your inbox" step either way.
// - If the Supabase email template still sends a link instead of a code,
//   clicking that link also signs in (supabase-js reads the session from the
//   URL on load), so the form works with either template.

const CODE_RE = /^\d{6,10}$/;

type Step = 'email' | 'code';

export function EmailCodeSignIn() {
  const [step, setStep] = useState<Step>('email');
  const [email, setEmail] = useState('');
  const [code, setCode] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const sendCode = async (e: FormEvent) => {
    e.preventDefault();
    if (!supabase) {
      setError('Auth is not configured.');
      return;
    }
    const addr = email.trim().toLowerCase();
    if (!addr) return;
    setBusy(true);
    setError(null);
    const { error } = await supabase.auth.signInWithOtp({
      email: addr,
      options: { shouldCreateUser: false, emailRedirectTo: window.location.origin },
    });
    setBusy(false);
    // Only a failure to reach Supabase at all (network error, or a 502/503/504
    // from the gateway) gets its own message: it happens the same way for
    // every address. Every answer Supabase itself gives moves on to the same
    // code step, including "no such user" (422), the per-user 60-second
    // resend limit (429, which only existing accounts can hit) and a 500 from
    // a failed email send (also only for existing accounts). Showing any of
    // those would tell a visitor which addresses have accounts.
    if (error && isAuthRetryableFetchError(error)) {
      setError("Couldn't send a code right now. Try again.");
      return;
    }
    setEmail(addr);
    setCode('');
    setStep('code');
  };

  const verifyCode = async (e: FormEvent) => {
    e.preventDefault();
    if (!supabase) return;
    const token = code.replace(/\s+/g, '');
    if (!CODE_RE.test(token)) {
      setError('Enter the code from the email.');
      return;
    }
    setBusy(true);
    setError(null);
    const { error } = await supabase.auth.verifyOtp({ email, token, type: 'email' });
    setBusy(false);
    if (error) {
      setError('That code is wrong or has expired.');
    }
    // On success, onAuthStateChange in useSession swaps LoginPage for the app.
  };

  const inputClass =
    'w-full rounded-md border border-on-surface/20 bg-surface px-3 py-2 text-sm';
  const buttonClass =
    'w-full rounded-md border border-on-surface/20 bg-surface px-4 py-2 text-sm font-medium hover:bg-on-surface/5 disabled:opacity-50';

  if (step === 'email') {
    return (
      <form onSubmit={sendCode} className="space-y-3" aria-label="Sign in with email">
        <label className="block text-sm" htmlFor="login-email">
          Or get a sign-in code by email
        </label>
        <input
          id="login-email"
          type="email"
          autoComplete="email"
          required
          value={email}
          onChange={(e) => setEmail(e.target.value)}
          placeholder="you@example.com"
          className={inputClass}
        />
        <button type="submit" disabled={busy} className={buttonClass}>
          {busy ? 'Sending…' : 'Email me a code'}
        </button>
        {error && (
          <p role="alert" className="text-sm text-red-500 text-center">
            {error}
          </p>
        )}
      </form>
    );
  }

  return (
    <form onSubmit={verifyCode} className="space-y-3" aria-label="Enter sign-in code">
      <p className="text-sm text-center">
        If <span className="font-medium">{email}</span> has access, we sent it a sign-in
        code. Enter it below.
      </p>
      <p className="text-xs text-center opacity-70">
        It can take a minute to arrive. A new code can be requested once a minute.
      </p>
      <label className="sr-only" htmlFor="login-code">
        Sign-in code
      </label>
      <input
        id="login-code"
        type="text"
        inputMode="numeric"
        autoComplete="one-time-code"
        required
        value={code}
        onChange={(e) => setCode(e.target.value)}
        placeholder="123456"
        className={`${inputClass} tracking-widest text-center`}
      />
      <button type="submit" disabled={busy} className={buttonClass}>
        {busy ? 'Checking…' : 'Sign in'}
      </button>
      <button
        type="button"
        onClick={() => {
          setStep('email');
          setError(null);
        }}
        className="w-full text-sm underline opacity-80"
      >
        Use a different email
      </button>
      {error && (
        <p role="alert" className="text-sm text-red-500 text-center">
          {error}
        </p>
      )}
    </form>
  );
}
