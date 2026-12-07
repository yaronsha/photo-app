import { Container, getContainer } from "@cloudflare/containers";
import { handleApi } from "./api";
import { handleHide, handleThumb } from "./thumb";
import { authMode, isAdmin, rejectCrossSite } from "./auth";
import { withDb } from "./db";
import { thumbOnMiss } from "./thumbgen";

// Secrets to bridge from Worker env into the container sandbox.
// The container only sees Dockerfile ENV + this.envVars — Worker secrets are not
// auto-forwarded. VECTOR_BACKEND/STORAGE_BACKEND are baked into the image.
const CONTAINER_ENV_KEYS = [
  "DATABASE_URL",
  "R2_ACCOUNT_ID",
  "R2_ACCESS_KEY_ID",
  "R2_SECRET_ACCESS_KEY",
  "R2_BUCKET",
  "SUPABASE_URL",
  "ACCESS_TEAM_DOMAIN",
  "ACCESS_AUD",
  "REQUIRE_AUTH",
  "ALLOWED_EMAILS",
  "ADMIN_EMAILS",
  "OPENAI_API_KEY",
] as const;

function pickEnv(env: Env): Record<string, string> {
  const out: Record<string, string> = {};
  for (const key of CONTAINER_ENV_KEYS) {
    const value = (env as Record<string, unknown>)[key];
      // Skip unset/empty so Dockerfile ENV defaults aren't clobbered.
    if (typeof value === "string" && value.length > 0) out[key] = value;
  }
  return out;
}

export class ApiContainer extends Container {
  defaultPort = 8000;
  sleepAfter = "5m";        // scale-to-zero idle tail — keep short (cost lever)

  // `this.env` is populated by the Durable Object base ctor (super) before
  // subclass field initializers run, so reading secrets here is safe.
  envVars = pickEnv(this.env);
}

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname === "/api/auth-mode") {
      // Tells the web app which sign-in to use, so it can switch to Cloudflare
      // Access without a rebuild. Says nothing secret; under Access it is
      // behind the sign-in like everything else.
      return Response.json(
        { mode: authMode(env) },
        { headers: { "Cache-Control": "no-store" } },
      );
    }
    const crossSite = rejectCrossSite(request);
    if (crossSite) return crossSite;
    if (url.pathname.startsWith("/thumb/")) {
      return handleThumb(
        request,
        env,
        ctx,
        (req) => getContainer(env.API_CONTAINER, "api").fetch(req),
        (id, claims) =>
          thumbOnMiss(env, ctx, url.origin, id, isAdmin(claims, env), (fn) => withDb(env, ctx, fn)),
      );
    }

    const forward = (req: Request) => getContainer(env.API_CONTAINER, "api").fetch(req);

    // Endpoints already ported to the Worker (null = not one of them, or the
    // Worker API is off because no HYPERDRIVE binding is configured).
    // Its fallback goes through handleHide too, so a hide that falls back to
    // the container still purges the edge-cached thumbnail.
    const served = await handleApi(request, env, ctx, async (req) =>
      (await handleHide(req, ctx, forward)) ?? forward(req),
    );
    if (served) return served;

    const hidden = await handleHide(request, ctx, forward);
    if (hidden) return hidden;

    return forward(request);
  },
};
