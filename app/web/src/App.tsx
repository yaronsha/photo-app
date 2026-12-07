import { Routes, Route } from 'react-router-dom';
import { SideNav } from './layout/SideNav';
import { MobileBottomNav } from './layout/MobileBottomNav';
import { GalleryPage } from './features/gallery/GalleryPage';
import { GamesPage } from './features/games/GamesPage';
import { AlbumsPage } from './features/albums/AlbumsPage';
import { AlbumPage } from './features/albums/AlbumPage';
import { LoginPage } from './features/auth/LoginPage';
import { AccessDenied } from './features/auth/AccessDenied';
import { useSession, toAuthUser, type AuthUser } from './lib/session';
import { useAuthMode } from './lib/authMode';
import { isAuthEnabled } from './lib/supabase';
import { useMe } from './api/queries';

type Authz = 'na' | 'checking' | 'allowed' | 'denied';

/** Verify the signed-in account is authorized (server-side allowlist) before
 *  rendering the app. `/api/me` returns 200 when allowed, 403 when the
 *  server refuses the email. Transient failures (network/5xx) don't lock a
 *  legit user out — only an explicit 403 denies. The same query also gives
 *  the admin flag, so the app makes one /api/me call per signed-in user. */
function useAuthorization(userId: string | undefined): { authz: Authz; isAdmin: boolean } {
  const signedIn = !!userId;
  const me = useMe(userId ?? null, !isAuthEnabled || signedIn);
  const isAdmin = !!me.data?.is_admin;
  if (!isAuthEnabled || !signedIn) return { authz: 'na', isAdmin };
  if (me.isPending) return { authz: 'checking', isAdmin };
  const status = (me.error as (Error & { status?: number }) | null)?.status;
  return { authz: status === 403 ? 'denied' : 'allowed', isAdmin };
}

function FullScreenMessage({ text }: { text: string }) {
  return (
    <div className="min-h-screen flex items-center justify-center bg-background text-on-surface">
      <p className="opacity-60">{text}</p>
    </div>
  );
}

export function App() {
  const { mode } = useAuthMode();
  if (mode === null) return <FullScreenMessage text="Loading…" />;
  if (mode === 'access') return <AccessApp />;
  if (mode === 'error') return <SignInAgain />;
  return <SupabaseApp />;
}

/** Shown when sign-in can't be checked: usually an expired Cloudflare Access
 *  session. Reloading the page goes through Cloudflare's sign-in again. */
function SignInAgain() {
  return (
    <div className="min-h-screen flex flex-col items-center justify-center gap-md bg-background text-on-surface px-4">
      <p className="opacity-80 text-center">Your sign-in has expired or the server can't be reached.</p>
      <button
        type="button"
        onClick={() => window.location.reload()}
        className="rounded-md border border-on-surface/20 bg-surface px-4 py-2 text-sm font-medium hover:bg-on-surface/5"
      >
        Sign in again
      </button>
    </div>
  );
}

/** Cloudflare Access is in front of the site, so whoever sees this page has
 *  already signed in with Google or an email code. /api/me still decides:
 *  the server verifies the Access token (team, AUD, email) on every request. */
function AccessApp() {
  const me = useMe('access', true);
  if (me.isPending) return <FullScreenMessage text="Loading…" />;
  if (me.isError) {
    const status = (me.error as Error & { status?: number }).status;
    if (status === 403) return <AccessDenied />;
    // 401 or no answer: usually an expired Access session.
    return <SignInAgain />;
  }
  const user: AuthUser = { email: me.data.email };
  return <Shell user={user} isAdmin={!!me.data.is_admin} />;
}

function SupabaseApp() {
  const { session, loading } = useSession();
  const { authz, isAdmin } = useAuthorization(session?.user?.id);

  if (isAuthEnabled && loading) {
    return <FullScreenMessage text="Loading…" />;
  }

  if (isAuthEnabled && !session) {
    return <LoginPage />;
  }

  const user = toAuthUser(session);

  if (isAuthEnabled && authz === 'checking') {
    return <FullScreenMessage text="Loading…" />;
  }

  if (isAuthEnabled && authz === 'denied') {
    return <AccessDenied email={user?.email} />;
  }

  return <Shell user={user} isAdmin={isAdmin} />;
}

function Shell({ user, isAdmin }: { user: AuthUser | null; isAdmin: boolean }) {
  return (
    <div className="bg-background text-on-surface min-h-screen">
      <SideNav user={user} />

      <div className="md:ml-[280px] min-h-screen flex flex-col pb-[60px] md:pb-0">
        <Routes>
          <Route path="/" element={<GalleryPage isAdmin={isAdmin} />} />
          <Route path="/albums" element={<AlbumsPage />} />
          <Route path="/albums/:albumId" element={<AlbumPage isAdmin={isAdmin} />} />
          <Route path="/games" element={<GamesPage />} />
          {/* Catch-all → gallery */}
          <Route path="*" element={<GalleryPage isAdmin={isAdmin} />} />
        </Routes>
      </div>

      <MobileBottomNav user={user} />
    </div>
  );
}
