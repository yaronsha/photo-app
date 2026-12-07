import { useEffect, useState } from 'react';

// Which sign-in the server enforces, from the Worker's GET /api/auth-mode.
//
// - 'access': Cloudflare Access sits in front of the whole site (Google or a
//   one-time email code on Cloudflare's own page). By the time this app runs
//   the visitor is already signed in, so there is no login screen here; the
//   server still verifies Access's signed token on every request.
// - 'supabase' / 'none': the app's own Supabase login (or none in local dev).
// - 'unknown': the endpoint isn't there (404: local dev against FastAPI).
//   Treated like before this endpoint existed: Supabase login if configured.
// - 'error': the server answered "misconfigured", or the check failed some
//   other way (5xx, network, or an expired Access session redirecting the
//   fetch). Showing the Supabase login then could loop under Access, so the
//   app shows a "try again" screen instead.
export type ServerAuthMode = 'access' | 'supabase' | 'none' | 'unknown' | 'error';

/** Cloudflare Access's sign-out URL; ends the Access session on this site. */
export const ACCESS_LOGOUT_URL = '/cdn-cgi/access/logout';

let accessMode = false;

/** True once the server has said it uses Cloudflare Access. */
export function isAccessMode(): boolean {
  return accessMode;
}

// The Vite dev server (local dev, e2e) proxies /api to a FastAPI that may not
// be running and never sits behind Access, so there a failed check just means
// "no answer". Production builds are served by the Worker, which always
// answers this endpoint itself, so a failure there is a real problem.
function failure(): ServerAuthMode {
  return import.meta.env.DEV ? 'unknown' : 'error';
}

export async function fetchAuthMode(): Promise<ServerAuthMode> {
  try {
    const resp = await fetch('/api/auth-mode', { cache: 'no-store' });
    if (resp.status === 404) return 'unknown';
    if (!resp.ok) return failure();
    const body = (await resp.json()) as { mode?: unknown };
    const mode = body.mode;
    if (mode === 'access' || mode === 'supabase' || mode === 'none') {
      accessMode = mode === 'access';
      return mode;
    }
    return 'error';
  } catch {
    // Network error, a redirect to the Access sign-in, or HTML instead of JSON.
    return failure();
  }
}

export function useAuthMode(): { mode: ServerAuthMode | null } {
  const [mode, setMode] = useState<ServerAuthMode | null>(null);
  useEffect(() => {
    let live = true;
    fetchAuthMode().then((m) => {
      if (live) setMode(m);
    });
    return () => {
      live = false;
    };
  }, []);
  return { mode };
}
