// JWT verification + email allowlist.
//
// Two sign-in providers, picked strictly from configuration:
//
// - Cloudflare Access (ACCESS_TEAM_DOMAIN + ACCESS_AUD set). Access sits in
//   front of the Worker and handles Google and one-time email codes; each
//   request it lets through carries a `Cf-Access-Jwt-Assertion` header signed
//   by the team's keys. We verify that header (RS256, audience = this app's
//   AUD, issuer = the team domain). Supabase tokens are NOT accepted in this
//   mode, so turning Access off by mistake locks everyone out instead of
//   opening the app.
// - Supabase Auth (SUPABASE_URL set, Access not configured): the existing
//   bearer / `sb_jwt` cookie path.
//
// Supabase: the verified `email` claim must be in ALLOWED_EMAILS. Access: the
// Access policy is the allowlist; ALLOWED_EMAILS is enforced too only if set.
// Keys are
// always fetched from the *configured* location, never from the token's own
// `iss`, so an attacker can't point verification at keys they control. With
// neither provider configured, auth is disabled (local-dev passthrough).
import { createRemoteJWKSet, jwtVerify, errors } from "jose";

export interface AuthEnv {
  SUPABASE_URL?: string;
  SUPABASE_JWKS_URL?: string;
  ALLOWED_EMAILS?: string;
  ADMIN_EMAILS?: string;
  /** Cloudflare Access team domain, e.g. "myteam.cloudflareaccess.com". */
  ACCESS_TEAM_DOMAIN?: string;
  /** The Access application's Audience (AUD) tag. Comma-separated if
   *  more than one Access application fronts this Worker (e.g. previews). */
  ACCESS_AUD?: string;
  /** "true" on deployed Workers: running with no sign-in configured is then
   *  a misconfiguration that denies everything, never an open app. */
  REQUIRE_AUTH?: string;
}

/** "misconfigured" = only one of the two Access values set, or REQUIRE_AUTH
 *  set with no provider. Every request is denied in that mode. */
export type AuthMode = "access" | "supabase" | "none" | "misconfigured";

interface AccessConfig {
  issuer: string;
  certsUrl: string;
  auds: string[];
}

function accessConfig(env: AuthEnv): AccessConfig | "partial" | null {
  const team = (env.ACCESS_TEAM_DOMAIN ?? "")
    .trim()
    .replace(/^https?:\/\//, "")
    .replace(/\/+$/, "");
  const auds = (env.ACCESS_AUD ?? "")
    .split(",")
    .map((a) => a.trim())
    .filter((a) => a.length > 0);
  if (!team && auds.length === 0) return null;
  // One set without the other is a mistake. Never fall back to another
  // provider (or to open) because of it.
  if (!team || auds.length === 0) return "partial";
  return { issuer: `https://${team}`, certsUrl: `https://${team}/cdn-cgi/access/certs`, auds };
}

/** Which sign-in provider this deployment enforces. Access wins when set. */
export function authMode(env: AuthEnv): AuthMode {
  const access = accessConfig(env);
  if (access === "partial") return "misconfigured";
  if (access) return "access";
  if (jwksUrl(env)) return "supabase";
  if ((env.REQUIRE_AUTH ?? "").trim().toLowerCase() === "true") return "misconfigured";
  return "none";
}

/** False only for local dev with no provider configured (everything open). */
export function authEnabled(env: AuthEnv): boolean {
  return authMode(env) !== "none";
}

export type AuthResult =
  | { ok: true; claims: Record<string, unknown> }
  | { ok: false; status: number; detail: string };

// createRemoteJWKSet caches keys internally; reuse one per JWKS URL.
const _jwksCache = new Map<string, ReturnType<typeof createRemoteJWKSet>>();

function jwksUrl(env: AuthEnv): string | null {
  if (env.SUPABASE_JWKS_URL) return env.SUPABASE_JWKS_URL;
  if (env.SUPABASE_URL) {
    return env.SUPABASE_URL.replace(/\/+$/, "") + "/auth/v1/.well-known/jwks.json";
  }
  return null;
}

function getJwks(url: string): ReturnType<typeof createRemoteJWKSet> {
  let jwks = _jwksCache.get(url);
  if (!jwks) {
    jwks = createRemoteJWKSet(new URL(url));
    _jwksCache.set(url, jwks);
  }
  return jwks;
}

function emailSet(raw: string | undefined): Set<string> {
  return new Set(
    (raw ?? "")
      .split(",")
      .map((e) => e.trim().toLowerCase())
      .filter((e) => e.length > 0),
  );
}

function getCookie(request: Request, name: string): string | null {
  const header = request.headers.get("Cookie");
  if (!header) return null;
  for (const part of header.split(";")) {
    const idx = part.indexOf("=");
    if (idx === -1) continue;
    if (part.slice(0, idx).trim() === name) return part.slice(idx + 1).trim();
  }
  return null;
}

function extractToken(request: Request): string | null {
  const auth = request.headers.get("Authorization") ?? "";
  if (auth.startsWith("Bearer ")) return auth.slice(7);
  return getCookie(request, "sb_jwt");
}

type VerifyResult =
  | { ok: true; claims: Record<string, unknown> }
  | { ok: false; status: 401; detail: string };

async function verifyToken(
  token: string,
  keysUrl: string,
  options: {
    audience: string | string[];
    issuer?: string;
    algorithms: string[];
    requiredClaims?: string[];
  },
): Promise<VerifyResult> {
  try {
    const { payload } = await jwtVerify(token, getJwks(keysUrl), options);
    return { ok: true, claims: payload as Record<string, unknown> };
  } catch (err) {
    if (err instanceof errors.JWTExpired) {
      return { ok: false, status: 401, detail: "token expired" };
    }
    if (err instanceof errors.JOSEError) {
      return { ok: false, status: 401, detail: `invalid token: ${err.message}` };
    }
    return { ok: false, status: 401, detail: "could not fetch signing key" };
  }
}

// Returns { ok: true, claims } or { ok: false, status, detail }.
// 401 = missing/invalid/expired token. 403 = valid token, email not allowlisted.
export async function verifyAuth(request: Request, env: AuthEnv): Promise<AuthResult> {
  const mode = authMode(env);
  if (mode === "misconfigured") {
    return { ok: false, status: 500, detail: "auth misconfigured" };
  }
  const access = accessConfig(env);
  let verified: VerifyResult;

  if (access && access !== "partial") {
    // Only the header Access adds. Not the CF_Authorization cookie (the
    // header is what Access itself vouches for on this request) and never
    // a Supabase token.
    const token = request.headers.get("Cf-Access-Jwt-Assertion");
    if (!token) {
      return { ok: false, status: 401, detail: "missing Access token" };
    }
    verified = await verifyToken(token, access.certsUrl, {
      audience: access.auds,
      issuer: access.issuer,
      algorithms: ["RS256"],
      requiredClaims: ["exp"],
    });
  } else {
    const url = jwksUrl(env);
    if (!url) {
      // Auth disabled (no configured trust material) — local-dev passthrough.
      return { ok: true, claims: {} };
    }
    const token = extractToken(request);
    if (!token) {
      return { ok: false, status: 401, detail: "missing bearer token" };
    }
    verified = await verifyToken(token, url, {
      audience: "authenticated",
      algorithms: ["ES256", "RS256"],
    });
  }

  if (!verified.ok) return verified;
  const claims = verified.claims;

  const email = String(claims.email ?? "").toLowerCase();

  if (access && access !== "partial") {
    // A token must name a person (service tokens have no email).
    if (!email) {
      return { ok: false, status: 403, detail: "email not allowed" };
    }
    // The Access policy is meant to be the one list of who may sign in:
    // Cloudflare only issues a token for an Access app to emails that app's
    // policy allows. Every AUD in ACCESS_AUD must therefore use that same
    // policy. If ALLOWED_EMAILS is set, it is still enforced as a backstop
    // (e.g. during the switch); leave it unset to rely on the policy alone.
    const backstop = emailSet(env.ALLOWED_EMAILS);
    if (backstop.size > 0 && !backstop.has(email)) {
      return { ok: false, status: 403, detail: "email not allowed" };
    }
    return { ok: true, claims };
  }

  // Supabase: any Google account can get a token, so ALLOWED_EMAILS is the
  // gate. Fail closed: an empty allowlist denies everyone.
  const allowed = emailSet(env.ALLOWED_EMAILS);
  if (allowed.size === 0 || !allowed.has(email)) {
    return { ok: false, status: 403, detail: "email not allowed" };
  }

  return { ok: true, claims };
}

/** Same rule as is_admin in app/api/auth.py: with auth disabled (no sign-in
 *  provider configured, local dev) everyone is admin; otherwise the verified
 *  email must be in ADMIN_EMAILS, and an empty list means nobody is. */
export function isAdmin(claims: Record<string, unknown>, env: AuthEnv): boolean {
  if (!authEnabled(env)) return true;
  const email = String(claims.email ?? "").toLowerCase();
  return email.length > 0 && emailSet(env.ADMIN_EMAILS).has(email);
}

const SAFE_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);

/** Refuses state-changing requests sent from another site. Under Access the
 *  only credential is the CF_Authorization cookie, which a cross-site form
 *  POST would carry unless its SameSite setting is on, so this check doesn't
 *  depend on that dashboard toggle. Returns a 403 or null to go on. */
export function rejectCrossSite(request: Request): Response | null {
  if (SAFE_METHODS.has(request.method.toUpperCase())) return null;
  const origin = request.headers.get("Origin");
  const self = new URL(request.url).origin;
  if (origin !== null) {
    if (origin === self) return null;
  } else {
    // No Origin header: only allow when the browser says it isn't cross-site
    // (or, for non-browser clients, says nothing at all).
    const site = request.headers.get("Sec-Fetch-Site");
    if (site === null || site === "same-origin" || site === "none") return null;
  }
  return Response.json({ detail: "cross-site request refused" }, { status: 403 });
}
