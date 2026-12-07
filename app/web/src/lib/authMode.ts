import { useEffect, useState } from 'react';

// Which sign-in the server enforces, from the Worker's GET /api/auth-mode.
//
// - 'access': Cloudflare Access sits in front of the whole site (Google or a
//   one-time email code on Cloudflare's own page). By the time this app runs
//   the visitor is already signed in, so there is no login screen here; the
//   server still checks ALLOWED_EMAILS on every request.
// - 'supabase' / 'none': the app's own Supabase login (or none in local dev).
// - 'unknown': the endpoint isn't there (local dev against FastAPI) or failed.
//   Treated like before this endpoint existed: Supabase login if configured.
export type ServerAuthMode = 'access' | 'supabase' | 'none' | 'unknown';

/** Cloudflare Access's sign-out URL; ends the Access session on this site. */
export const ACCESS_LOGOUT_URL = '/cdn-cgi/access/logout';

let accessMode = false;

/** True once the server has said it uses Cloudflare Access. */
export function isAccessMode(): boolean {
  return accessMode;
}

export async function fetchAuthMode(): Promise<ServerAuthMode> {
  try {
    const resp = await fetch('/api/auth-mode', { cache: 'no-store' });
    if (!resp.ok) return 'unknown';
    const body = (await resp.json()) as { mode?: unknown };
    const mode = body.mode;
    if (mode === 'access' || mode === 'supabase' || mode === 'none') {
      accessMode = mode === 'access';
      return mode;
    }
    return 'unknown';
  } catch {
    // Network error, or an HTML page instead of JSON.
    return 'unknown';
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
