"""JWT verification + email allowlist for Supabase-issued tokens.

**Cloudflare Access mode** (`ACCESS_TEAM_DOMAIN` + `ACCESS_AUD` set): Access
sits in front of the Worker (Google + one-time email codes) and every request
it lets through carries a `Cf-Access-Jwt-Assertion` header. We verify only
that header (RS256 against the team's certs, audience = the app's AUD,
issuer = the team domain). Supabase tokens are not accepted in this mode, so
if Access is switched off by mistake everyone is locked out rather than let
in. The token must carry an email. The Access policy is the allowlist;
`ALLOWED_EMAILS` is enforced too only if it is set (a backstop).

Auth is **opt-in**: if neither Access nor `SUPABASE_URL`/`SUPABASE_JWKS_URL`
nor `SUPABASE_JWT_SECRET` is set, `require_auth` is a no-op. This preserves the
"run locally with env vars only" rollback path (see
docs/migration/README.md "Critical invariant").

Supabase signs access tokens with **asymmetric keys (ES256/RS256)** by
default on current projects, fetched from the project's JWKS endpoint.
Older / migrated projects may still use the **HS256 shared secret**. We
support both, but pick the verifier strictly from configured trust
material so the two paths never blur into an algorithm-confusion hole:

  - `SUPABASE_URL` (or explicit `SUPABASE_JWKS_URL`) set  → ES256/RS256
    verified against JWKS public keys.
  - `SUPABASE_JWT_SECRET` set                              → HS256 verified
    against the shared secret.

If both are set, the token's `alg` header selects the path (each path has
independent trust material, so this is safe). The `email` claim must be in
`ALLOWED_EMAILS` (comma-separated env list).

Admin-only endpoints (hide/unhide photos) use `require_admin`: the verified
`email` claim must also be in `ADMIN_EMAILS`. Empty list = nobody is admin
(fail closed). With auth disabled (local dev), everyone is admin.

Cron endpoints use `require_cron` instead — shared bearer in
`Authorization` header or `X-Cron-Secret`, compared to `CRON_SECRET`.
"""
from __future__ import annotations

import hmac
import logging
import os

import jwt
from fastapi import HTTPException, Request

logger = logging.getLogger(__name__)

_ASYM_ALGS = ("ES256", "RS256")

# PyJWKClient caches keys internally; reuse one client per JWKS URL so we
# don't re-fetch the key set on every request.
_jwks_clients: dict[str, jwt.PyJWKClient] = {}


def _jwks_url() -> str | None:
    """JWKS endpoint, from explicit override or derived from SUPABASE_URL.

    Derived only from a *configured* base URL — never from the token's own
    `iss` claim — so an attacker can't point verification at a JWKS they
    control.
    """
    explicit = os.environ.get("SUPABASE_JWKS_URL")
    if explicit:
        return explicit
    base = os.environ.get("SUPABASE_URL")
    if base:
        return base.rstrip("/") + "/auth/v1/.well-known/jwks.json"
    return None


def _access_parts() -> tuple[str, list[str]]:
    team = os.environ.get("ACCESS_TEAM_DOMAIN", "").strip()
    team = team.removeprefix("https://").removeprefix("http://").rstrip("/")
    auds = [a.strip() for a in os.environ.get("ACCESS_AUD", "").split(",") if a.strip()]
    return team, auds


def _access_config() -> tuple[str, list[str]] | None:
    """(team domain, AUD tags) when Cloudflare Access is fully configured.

    The team domain may be written bare or as a URL. `ACCESS_AUD` may list
    several comma-separated tags (e.g. a separate Access app for previews).
    """
    team, auds = _access_parts()
    if team and auds:
        return team, auds
    return None


def _auth_misconfigured() -> bool:
    """Deny-all states: one Access value without the other, or REQUIRE_AUTH
    with no provider. Never fall back to another provider or to open."""
    team, auds = _access_parts()
    if bool(team) != bool(auds):
        return True
    has_provider = bool(
        _access_config() or _jwks_url() or os.environ.get("SUPABASE_JWT_SECRET")
    )
    require = os.environ.get("REQUIRE_AUTH", "").strip().lower() == "true"
    return require and not has_provider


def _auth_enabled() -> bool:
    return bool(
        _auth_misconfigured()
        or _access_config()
        or _jwks_url()
        or os.environ.get("SUPABASE_JWT_SECRET")
    )


def _allowed_emails() -> set[str]:
    raw = os.environ.get("ALLOWED_EMAILS", "")
    return {e.strip().lower() for e in raw.split(",") if e.strip()}


def _extract_token(request: Request) -> str | None:
    auth = request.headers.get("Authorization", "")
    if auth.startswith("Bearer "):
        return auth[7:]
    return request.cookies.get("sb_jwt")


def _signing_key(token: str, jwks_url: str):
    """Resolve the asymmetric public key for `token` from the JWKS endpoint.

    Split out so tests can monkeypatch it with a local key and avoid a
    network call.
    """
    client = _jwks_clients.get(jwks_url)
    if client is None:
        client = jwt.PyJWKClient(jwks_url)
        _jwks_clients[jwks_url] = client
    return client.get_signing_key_from_jwt(token).key


def _decode_access(token: str, team: str, aud: list[str]) -> dict:
    """Verify a Cloudflare Access token against the configured team's keys."""
    certs_url = f"https://{team}/cdn-cgi/access/certs"
    key = _signing_key(token, certs_url)
    return jwt.decode(
        token,
        key,
        algorithms=["RS256"],
        audience=aud,
        issuer=f"https://{team}",
        options={"require": ["exp", "iss", "aud"]},
    )


def _decode(token: str) -> dict:
    """Verify `token` and return its claims, or raise jwt.PyJWTError."""
    try:
        alg = jwt.get_unverified_header(token).get("alg")
    except jwt.PyJWTError:
        raise jwt.InvalidTokenError("malformed token header")

    jwks_url = _jwks_url()
    secret = os.environ.get("SUPABASE_JWT_SECRET")

    if alg in _ASYM_ALGS and jwks_url:
        key = _signing_key(token, jwks_url)
        return jwt.decode(token, key, algorithms=list(_ASYM_ALGS), audience="authenticated")
    if alg == "HS256" and secret:
        return jwt.decode(token, secret, algorithms=["HS256"], audience="authenticated")

    raise jwt.InvalidAlgorithmError(f"The specified alg value is not allowed: {alg}")


def require_auth(request: Request) -> dict:
    """FastAPI dependency. Returns decoded claims (or `{}` if auth disabled)."""
    if not _auth_enabled():
        return {}

    if _auth_misconfigured():
        logger.error("auth: misconfigured (half-set Access config, or REQUIRE_AUTH with no provider)")
        raise HTTPException(status_code=500, detail="auth misconfigured")

    access = _access_config()
    if access:
        # Only the header Access adds; never a Supabase bearer or cookie.
        token = request.headers.get("Cf-Access-Jwt-Assertion")
        if not token:
            raise HTTPException(status_code=401, detail="missing Access token")
    else:
        token = _extract_token(request)
        if not token:
            raise HTTPException(status_code=401, detail="missing bearer token")

    try:
        claims = _decode_access(token, *access) if access else _decode(token)
    except jwt.ExpiredSignatureError:
        raise HTTPException(status_code=401, detail="token expired")
    except jwt.PyJWKClientConnectionError as exc:
        # JWKS endpoint unreachable: an infra outage, not a bad token. Every
        # authenticated request fails until it recovers, so log at ERROR so
        # the operator can tell this apart from per-token 401s.
        keys_url = (
            f"https://{access[0]}/cdn-cgi/access/certs" if access else _jwks_url()
        )
        logger.error("auth: JWKS endpoint unreachable (%s): %s", keys_url, exc)
        raise HTTPException(status_code=401, detail="could not fetch signing key")
    except jwt.PyJWKClientError as exc:
        raise HTTPException(status_code=401, detail=f"could not fetch signing key: {exc}")
    except jwt.PyJWTError as exc:
        raise HTTPException(status_code=401, detail=f"invalid token: {exc}")

    email = (claims.get("email") or "").lower()

    if access:
        # Service tokens (no email) are refused.
        if not email:
            raise HTTPException(status_code=403, detail="email not allowed")
        # The Access policy is meant to be the one list: Cloudflare only
        # issues an Access app's token to emails that app's policy allows, so
        # every AUD in ACCESS_AUD must use the same policy. ALLOWED_EMAILS, if
        # set, is still enforced as a backstop; leave it unset to rely on the
        # policy alone.
        backstop = _allowed_emails()
        if backstop and email not in backstop:
            raise HTTPException(status_code=403, detail="email not allowed")
        return claims

    allowed = _allowed_emails()
    # Fail closed: with auth enabled, an empty allowlist denies everyone
    # rather than admitting any validly-signed token (a forgotten
    # ALLOWED_EMAILS must not silently expose the library).
    if not allowed or email not in allowed:
        raise HTTPException(status_code=403, detail="email not allowed")

    return claims


def _admin_emails() -> set[str]:
    raw = os.environ.get("ADMIN_EMAILS", "")
    return {e.strip().lower() for e in raw.split(",") if e.strip()}


def is_admin(claims: dict) -> bool:
    """True if the caller may hide/unhide photos and see hidden ones.

    Auth disabled (local-dev rollback path) → everyone is admin, matching
    `require_auth` being a no-op there. Auth enabled → the verified email
    must be in `ADMIN_EMAILS`; an empty list means nobody is admin.
    """
    if not _auth_enabled():
        return True
    email = (claims.get("email") or "").lower()
    return bool(email) and email in _admin_emails()


def require_admin(request: Request) -> dict:
    """FastAPI dependency: `require_auth` plus an `ADMIN_EMAILS` check."""
    claims = require_auth(request)
    if not is_admin(claims):
        raise HTTPException(status_code=403, detail="admin only")
    return claims


def require_cron(request: Request) -> None:
    """FastAPI dependency for cron endpoints. Bypassed if `CRON_SECRET` unset."""
    expected = os.environ.get("CRON_SECRET")
    if not expected:
        return

    bearer = request.headers.get("Authorization", "")
    bearer_tok = bearer[7:] if bearer.startswith("Bearer ") else ""
    header_tok = request.headers.get("X-Cron-Secret", "")

    if not (
        hmac.compare_digest(bearer_tok, expected)
        or hmac.compare_digest(header_tok, expected)
    ):
        raise HTTPException(status_code=403, detail="invalid cron secret")
