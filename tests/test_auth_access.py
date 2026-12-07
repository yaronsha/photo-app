"""Cloudflare Access mode for app/api/auth.py.

With ACCESS_TEAM_DOMAIN + ACCESS_AUD set, only the Cf-Access-Jwt-Assertion
header is accepted (RS256, this app's AUD, this team's issuer), and the email
must still be in ALLOWED_EMAILS. `_signing_key` is monkeypatched to the test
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


def test_unlisted_email_rejected(access_client):
    assert _get(access_client, _mint("stranger@example.com")).status_code == 403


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


def test_only_team_domain_without_aud_does_not_enable_access(tmp_env, monkeypatch):
    monkeypatch.setenv("ACCESS_TEAM_DOMAIN", TEAM)
    monkeypatch.delenv("ACCESS_AUD", raising=False)
    import app.api.auth as auth_mod
    assert auth_mod._access_config() is None
