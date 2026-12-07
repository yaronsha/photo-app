"""Cloudflare Access mode for app/api/auth.py.

With ACCESS_TEAM_DOMAIN + ACCESS_AUD set, only the Cf-Access-Jwt-Assertion
header is accepted (RS256, this app's AUD, this team's issuer) and it must
carry an email. ALLOWED_EMAILS is enforced only if it is set (a backstop);
unset, the Access policy is the one email list. `_signing_key` is monkeypatched to the test
team key so no network call is made; it also records which URL keys were
requested from, so we can check it's the configured team's certs endpoint.
"""
from __future__ import annotations

import importlib
import time

import jwt
import pytest
from cryptography.hazmat.primitives.asymmetric import rsa
from fastapi.testclient import TestClient

TEAM = "family.cloudflareaccess.com"
AUD = "aud-photo-app-123"

_TEAM_PRIV = rsa.generate_private_key(public_exponent=65537, key_size=2048)
_TEAM_PUB = _TEAM_PRIV.public_key()
_OTHER_PRIV = rsa.generate_private_key(public_exponent=65537, key_size=2048)


def _mint(email: str | None = "ok@example.com", *, signer=_TEAM_PRIV, aud: str = AUD,
          iss: str = f"https://{TEAM}", exp: int | None = None) -> str:
    payload = {
        "aud": [aud],
        "iss": iss,
        "type": "app",
        "exp": exp if exp is not None else int(time.time()) + 600,
    }
    if email is not None:
        payload["email"] = email
    return jwt.encode(payload, signer, algorithm="RS256")


@pytest.fixture()
def key_urls():
    return []


@pytest.fixture()
def access_client(tmp_env, monkeypatch, key_urls):
    monkeypatch.setenv("ACCESS_TEAM_DOMAIN", TEAM)
    monkeypatch.setenv("ACCESS_AUD", AUD)
    # Supabase stays configured during the switch; Access must take over.
    monkeypatch.setenv("SUPABASE_URL", "https://test.supabase.co")
    monkeypatch.delenv("SUPABASE_JWT_SECRET", raising=False)
    monkeypatch.setenv("ALLOWED_EMAILS", "ok@example.com")
    monkeypatch.setenv("ADMIN_EMAILS", "ok@example.com")
    import app.api.auth as auth_mod

    def _key(token, url):
        key_urls.append(url)
        return _TEAM_PUB

    monkeypatch.setattr(auth_mod, "_signing_key", _key)
    import app.api.main as main_mod
    importlib.reload(main_mod)
    return TestClient(main_mod.app)


def _get(client, token=None, **headers):
    if token is not None:
        headers["Cf-Access-Jwt-Assertion"] = token
    return client.get("/api/me", headers=headers)


def test_valid_access_token_accepted(access_client, key_urls):
    resp = _get(access_client, _mint())
    assert resp.status_code == 200
    assert resp.json()["email"] == "ok@example.com"
    assert key_urls == [f"https://{TEAM}/cdn-cgi/access/certs"]


def test_admin_flag_from_access_email(access_client):
    assert _get(access_client, _mint()).json()["is_admin"] is True


def test_allowed_emails_backstops_when_set(access_client):
    """If ALLOWED_EMAILS is set, an email a (weaker) Access policy let in but
    that isn't on it is still refused."""
    assert _get(access_client, _mint("let-in-by-weak-policy@example.com")).status_code == 403


def test_access_policy_is_the_list_when_allowed_emails_unset(access_client, monkeypatch):
    monkeypatch.delenv("ALLOWED_EMAILS", raising=False)
    resp = _get(access_client, _mint("added-in-dashboard@example.com"))
    assert resp.status_code == 200
    assert resp.json()["is_admin"] is False


def test_works_without_allowed_emails(access_client, monkeypatch):
    monkeypatch.delenv("ALLOWED_EMAILS", raising=False)
    assert _get(access_client, _mint()).status_code == 200


def test_empty_email_rejected(access_client):
    assert _get(access_client, _mint("")).status_code == 403


def test_token_without_email_rejected(access_client):
    """A service token has no email claim; it must not get in."""
    assert _get(access_client, _mint(None)).status_code == 403


def test_missing_header_rejected(access_client):
    assert _get(access_client).status_code == 401


def test_supabase_bearer_and_cookie_ignored(access_client):
    token = _mint()
    resp = access_client.get(
        "/api/me",
        headers={"Authorization": f"Bearer {token}", "Cookie": f"sb_jwt={token}"},
    )
    assert resp.status_code == 401


def test_other_app_audience_rejected(access_client):
    assert _get(access_client, _mint(aud="another-app")).status_code == 401


def test_other_team_issuer_rejected(access_client):
    token = _mint(iss="https://evil.cloudflareaccess.com")
    assert _get(access_client, token).status_code == 401


def test_wrong_signer_rejected(access_client):
    assert _get(access_client, _mint(signer=_OTHER_PRIV)).status_code == 401


def test_expired_rejected(access_client):
    assert _get(access_client, _mint(exp=int(time.time()) - 60)).status_code == 401


def test_team_domain_written_as_url(tmp_env, monkeypatch, key_urls):
    monkeypatch.setenv("ACCESS_TEAM_DOMAIN", f"https://{TEAM}/")
    monkeypatch.setenv("ACCESS_AUD", AUD)
    monkeypatch.setenv("ALLOWED_EMAILS", "ok@example.com")
    import app.api.auth as auth_mod

    def _key(token, url):
        key_urls.append(url)
        return _TEAM_PUB

    monkeypatch.setattr(auth_mod, "_signing_key", _key)
    import app.api.main as main_mod
    importlib.reload(main_mod)
    client = TestClient(main_mod.app)
    assert _get(client, _mint()).status_code == 200
    assert key_urls == [f"https://{TEAM}/cdn-cgi/access/certs"]


@pytest.mark.parametrize("env", [
    {"ACCESS_TEAM_DOMAIN": TEAM, "SUPABASE_URL": "https://test.supabase.co"},
    {"ACCESS_AUD": AUD},
    {"ACCESS_TEAM_DOMAIN": TEAM, "ACCESS_AUD": " , "},
    {"REQUIRE_AUTH": "true"},
])
def test_misconfigured_denies_everything(tmp_env, monkeypatch, env):
    """Half-set Access, or REQUIRE_AUTH with no provider: deny all, never
    fall back to Supabase or to open."""
    for k in ("ACCESS_TEAM_DOMAIN", "ACCESS_AUD", "SUPABASE_URL", "SUPABASE_JWT_SECRET",
              "SUPABASE_JWKS_URL", "REQUIRE_AUTH"):
        monkeypatch.delenv(k, raising=False)
    for k, v in env.items():
        monkeypatch.setenv(k, v)
    monkeypatch.setenv("ALLOWED_EMAILS", "ok@example.com")
    import app.api.auth as auth_mod
    monkeypatch.setattr(auth_mod, "_signing_key", lambda token, url: _TEAM_PUB)
    import app.api.main as main_mod
    importlib.reload(main_mod)
    client = TestClient(main_mod.app)
    assert _get(client, _mint()).status_code == 500
    assert client.get("/people").status_code == 500


def test_multiple_auds_accepted(tmp_env, monkeypatch):
    monkeypatch.setenv("ACCESS_TEAM_DOMAIN", TEAM)
    monkeypatch.setenv("ACCESS_AUD", f"{AUD}, aud-previews")
    monkeypatch.setenv("ALLOWED_EMAILS", "ok@example.com")
    import app.api.auth as auth_mod
    monkeypatch.setattr(auth_mod, "_signing_key", lambda token, url: _TEAM_PUB)
    import app.api.main as main_mod
    importlib.reload(main_mod)
    client = TestClient(main_mod.app)
    assert _get(client, _mint(aud="aud-previews")).status_code == 200
    assert _get(client, _mint(aud="aud-other")).status_code == 401


def test_certs_outage_logs_access_url(access_client, monkeypatch, caplog):
    import app.api.auth as auth_mod

    def _boom(token, url):
        raise jwt.PyJWKClientConnectionError("down")

    monkeypatch.setattr(auth_mod, "_signing_key", _boom)
    assert _get(access_client, _mint()).status_code == 401
    assert f"https://{TEAM}/cdn-cgi/access/certs" in caplog.text
