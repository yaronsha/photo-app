import { describe, it, expect, beforeAll, vi } from "vitest";
import { SignJWT, exportJWK, generateKeyPair } from "jose";
import { authEnabled, authMode, rejectCrossSite, verifyAuth } from "./auth";

// Cloudflare Access mode: the Worker accepts only the Cf-Access-Jwt-Assertion
// header, signed by the team's keys for this app's AUD, carrying an email.
// ALLOWED_EMAILS is enforced only if it is set (a backstop); unset, the Access
// policy is the one email list.

const TEAM = "family.cloudflareaccess.com";
const CERTS_URL = `https://${TEAM}/cdn-cgi/access/certs`;
const AUD = "aud-photo-app-123";
const ALLOWED = "alice@example.com";

let teamKey: CryptoKey;
let otherKey: CryptoKey;

beforeAll(async () => {
  const team = await generateKeyPair("RS256", { extractable: true });
  teamKey = team.privateKey;
  otherKey = (await generateKeyPair("RS256", { extractable: true })).privateKey;
  const jwk = await exportJWK(team.publicKey);
  jwk.alg = "RS256";
  jwk.kid = "team-key";
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL) => {
      const u = typeof input === "string" ? input : input.toString();
      if (u === CERTS_URL) {
        return new Response(JSON.stringify({ keys: [jwk] }), {
          headers: { "content-type": "application/json" },
        });
      }
      throw new Error("unexpected fetch: " + u);
    }),
  );
});

async function accessToken({
  email = "alice@example.com",
  aud = AUD,
  iss = `https://${TEAM}`,
  key,
  exp = "1h",
}: { email?: string; aud?: string; iss?: string; key?: CryptoKey; exp?: string | number } = {}) {
  return new SignJWT({ email, type: "app" })
    .setProtectedHeader({ alg: "RS256", kid: "team-key" })
    .setIssuedAt()
    .setIssuer(iss)
    .setAudience(aud)
    .setExpirationTime(exp)
    .sign(key ?? teamKey);
}

function req(headers: Record<string, string> = {}): Request {
  return new Request("https://photo-app.example.workers.dev/thumb/00112233aabbccdd", { headers });
}

const env = { ACCESS_TEAM_DOMAIN: TEAM, ACCESS_AUD: AUD, ALLOWED_EMAILS: ALLOWED };
// Supabase is still configured in wrangler.jsonc during the switch; Access must win.
const bothEnv = { ...env, SUPABASE_URL: "https://test.supabase.co" };

describe("authMode", () => {
  it("is access when both Access values are set, even with Supabase configured", () => {
    expect(authMode(bothEnv)).toBe("access");
    expect(authEnabled(bothEnv)).toBe(true);
  });
  it("treats a half-set Access config as misconfigured, never falling back", () => {
    expect(authMode({ ACCESS_TEAM_DOMAIN: TEAM, SUPABASE_URL: "https://x.supabase.co" })).toBe("misconfigured");
    expect(authMode({ ACCESS_AUD: AUD })).toBe("misconfigured");
    expect(authMode({ ACCESS_TEAM_DOMAIN: TEAM, ACCESS_AUD: " , " })).toBe("misconfigured");
    expect(authEnabled({ ACCESS_AUD: AUD })).toBe(true);
  });
  it("REQUIRE_AUTH with no provider is misconfigured, not open", () => {
    expect(authMode({ REQUIRE_AUTH: "true" })).toBe("misconfigured");
    expect(authMode({ REQUIRE_AUTH: "true", SUPABASE_URL: "https://x.supabase.co" })).toBe("supabase");
    expect(authMode({})).toBe("none");
  });
  it("accepts a team domain written as a URL", () => {
    expect(authMode({ ACCESS_TEAM_DOMAIN: `https://${TEAM}/`, ACCESS_AUD: AUD })).toBe("access");
  });
});

describe("verifyAuth with Cloudflare Access", () => {
  it("accepts a valid Access token for an allowed email", async () => {
    const res = await verifyAuth(req({ "Cf-Access-Jwt-Assertion": await accessToken() }), bothEnv);
    expect(res.ok).toBe(true);
    if (res.ok) expect(res.claims.email).toBe("alice@example.com");
  });

  it("accepts a team domain configured with https:// and a trailing slash", async () => {
    const res = await verifyAuth(req({ "Cf-Access-Jwt-Assertion": await accessToken() }), {
      ...env,
      ACCESS_TEAM_DOMAIN: `https://${TEAM}/`,
    });
    expect(res.ok).toBe(true);
  });

  it("with ALLOWED_EMAILS unset, the Access policy is the one list", async () => {
    const token = await accessToken({ email: "added-in-dashboard@example.com" });
    const res = await verifyAuth(req({ "Cf-Access-Jwt-Assertion": token }), {
      ACCESS_TEAM_DOMAIN: TEAM,
      ACCESS_AUD: AUD,
    });
    expect(res.ok).toBe(true);
  });

  it("with ALLOWED_EMAILS set, it still backstops the policy", async () => {
    const token = await accessToken({ email: "let-in-by-a-weak-policy@example.com" });
    const res = await verifyAuth(req({ "Cf-Access-Jwt-Assertion": token }), env);
    expect(res).toEqual({ ok: false, status: 403, detail: "email not allowed" });
  });

  it("returns 403 for a service token (no email claim)", async () => {
    const token = await new SignJWT({ common_name: "svc", type: "app" })
      .setProtectedHeader({ alg: "RS256", kid: "team-key" })
      .setIssuer(`https://${TEAM}`)
      .setAudience(AUD)
      .setExpirationTime("1h")
      .sign(teamKey);
    const res = await verifyAuth(req({ "Cf-Access-Jwt-Assertion": token }), env);
    expect(res).toEqual({ ok: false, status: 403, detail: "email not allowed" });
  });

  it("works with ALLOWED_EMAILS unset", async () => {
    const res = await verifyAuth(req({ "Cf-Access-Jwt-Assertion": await accessToken() }), {
      ACCESS_TEAM_DOMAIN: TEAM,
      ACCESS_AUD: AUD,
    });
    expect(res.ok).toBe(true);
  });

  it("still refuses a token with an empty email", async () => {
    const token = await accessToken({ email: "" });
    const res = await verifyAuth(req({ "Cf-Access-Jwt-Assertion": token }), env);
    expect(res).toEqual({ ok: false, status: 403, detail: "email not allowed" });
  });

  it("returns 401 with no Access header (e.g. Access switched off)", async () => {
    const res = await verifyAuth(req(), bothEnv);
    expect(res).toEqual({ ok: false, status: 401, detail: "missing Access token" });
  });

  it("ignores a Supabase bearer token or sb_jwt cookie", async () => {
    const token = await accessToken();
    const res = await verifyAuth(
      req({ Authorization: `Bearer ${token}`, Cookie: `sb_jwt=${token}` }),
      bothEnv,
    );
    expect(res).toEqual({ ok: false, status: 401, detail: "missing Access token" });
  });

  it("ignores the CF_Authorization cookie on its own", async () => {
    const res = await verifyAuth(req({ Cookie: `CF_Authorization=${await accessToken()}` }), env);
    expect(res.ok).toBe(false);
  });

  it("returns 401 for a token issued for another Access app", async () => {
    const token = await accessToken({ aud: "some-other-app" });
    const res = await verifyAuth(req({ "Cf-Access-Jwt-Assertion": token }), env);
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.status).toBe(401);
  });

  it("returns 401 for a token from another team (wrong issuer)", async () => {
    const token = await accessToken({ iss: "https://evil.cloudflareaccess.com" });
    const res = await verifyAuth(req({ "Cf-Access-Jwt-Assertion": token }), env);
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.status).toBe(401);
  });

  it("returns 401 for a token signed with a key that isn't the team's", async () => {
    const token = await accessToken({ key: otherKey });
    const res = await verifyAuth(req({ "Cf-Access-Jwt-Assertion": token }), env);
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.status).toBe(401);
  });

  it("denies every request when the Access config is half set", async () => {
    const token = await accessToken();
    for (const half of [
      { ACCESS_TEAM_DOMAIN: TEAM, ALLOWED_EMAILS: ALLOWED, SUPABASE_URL: "https://x.supabase.co" },
      { ACCESS_AUD: AUD, ALLOWED_EMAILS: ALLOWED },
    ]) {
      const res = await verifyAuth(req({ "Cf-Access-Jwt-Assertion": token }), half);
      expect(res).toEqual({ ok: false, status: 500, detail: "auth misconfigured" });
    }
  });

  it("denies every request with REQUIRE_AUTH and no provider", async () => {
    const res = await verifyAuth(req(), { REQUIRE_AUTH: "true", ALLOWED_EMAILS: ALLOWED });
    expect(res).toEqual({ ok: false, status: 500, detail: "auth misconfigured" });
  });

  it("accepts any AUD from a comma-separated list (e.g. a preview app)", async () => {
    const token = await accessToken({ aud: "aud-previews" });
    const res = await verifyAuth(req({ "Cf-Access-Jwt-Assertion": token }), {
      ...env,
      ACCESS_AUD: `${AUD}, aud-previews`,
    });
    expect(res.ok).toBe(true);
  });

  it("returns 401 for a token without exp", async () => {
    const token = await new SignJWT({ email: "alice@example.com" })
      .setProtectedHeader({ alg: "RS256", kid: "team-key" })
      .setIssuer(`https://${TEAM}`)
      .setAudience(AUD)
      .sign(teamKey);
    const res = await verifyAuth(req({ "Cf-Access-Jwt-Assertion": token }), env);
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.status).toBe(401);
  });

  it("returns 401 for an expired token", async () => {
    const token = await accessToken({ exp: Math.floor(Date.now() / 1000) - 60 });
    const res = await verifyAuth(req({ "Cf-Access-Jwt-Assertion": token }), env);
    expect(res).toEqual({ ok: false, status: 401, detail: "token expired" });
  });
});

describe("rejectCrossSite", () => {
  const url = "https://photo-app.example.workers.dev/photo/abc/hide";
  const post = (headers: Record<string, string>) => new Request(url, { method: "POST", headers });

  it("lets GETs through whatever their origin", () => {
    expect(rejectCrossSite(new Request(url, { headers: { Origin: "https://evil.example" } }))).toBeNull();
  });
  it("allows a same-origin POST", () => {
    expect(rejectCrossSite(post({ Origin: "https://photo-app.example.workers.dev" }))).toBeNull();
  });
  it("refuses a POST from another site", () => {
    expect(rejectCrossSite(post({ Origin: "https://evil.example" }))?.status).toBe(403);
  });
  it("refuses a POST with Origin null", () => {
    expect(rejectCrossSite(post({ Origin: "null" }))?.status).toBe(403);
  });
  it("refuses a POST with no Origin that the browser marks cross-site", () => {
    expect(rejectCrossSite(post({ "Sec-Fetch-Site": "cross-site" }))?.status).toBe(403);
    expect(rejectCrossSite(post({ "Sec-Fetch-Site": "same-site" }))?.status).toBe(403);
  });
  it("allows a POST with no browser headers (curl, cron)", () => {
    expect(rejectCrossSite(post({}))).toBeNull();
  });
});
