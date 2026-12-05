// Google Identity Services (GIS) sign-in.
//
// Why not supabase.auth.signInWithOAuth? That redirects through
// `<project-ref>.supabase.co`, so Google's account chooser says
// "to continue to <project-ref>.supabase.co". With GIS, Google talks to this
// page's own origin, and we hand the returned ID token to Supabase via
// signInWithIdToken. Opt-in: only used when VITE_GOOGLE_CLIENT_ID is set.

export const googleClientId = import.meta.env.VITE_GOOGLE_CLIENT_ID as
  | string
  | undefined;

const GIS_SRC = 'https://accounts.google.com/gsi/client';

interface CredentialResponse {
  credential: string;
}

interface GoogleIdApi {
  initialize(config: {
    client_id: string;
    callback: (res: CredentialResponse) => void;
    nonce?: string;
    use_fedcm_for_button?: boolean;
  }): void;
  renderButton(parent: HTMLElement, options: Record<string, unknown>): void;
}

declare global {
  interface Window {
    google?: { accounts: { id: GoogleIdApi } };
  }
}

let scriptPromise: Promise<GoogleIdApi> | null = null;

export function loadGis(): Promise<GoogleIdApi> {
  if (window.google?.accounts?.id) return Promise.resolve(window.google.accounts.id);
  if (scriptPromise) return scriptPromise;
  scriptPromise = new Promise((resolve, reject) => {
    const script = document.createElement('script');
    script.src = GIS_SRC;
    script.async = true;
    script.onload = () => {
      const api = window.google?.accounts?.id;
      if (api) resolve(api);
      else reject(new Error('Google sign-in failed to load'));
    };
    script.onerror = () => {
      scriptPromise = null;
      reject(new Error('Google sign-in failed to load'));
    };
    document.head.appendChild(script);
  });
  return scriptPromise;
}

// Raw nonce goes to Supabase; its SHA-256 hex goes to Google, which embeds it
// in the ID token. Supabase hashes the raw nonce and compares — this stops a
// token captured elsewhere from being replayed here.
export async function makeNonce(): Promise<{ raw: string; hashed: string }> {
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  const raw = btoa(String.fromCharCode(...bytes));
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(raw));
  const hashed = Array.from(new Uint8Array(digest))
    .map(b => b.toString(16).padStart(2, '0'))
    .join('');
  return { raw, hashed };
}
