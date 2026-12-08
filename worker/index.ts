// The photo app's Worker: static web app (assets), /thumb/* and the API.
// Everything runs here; there is no backend server.
import { handleApi } from "./api";
import { authMode, isAdmin, rejectCrossSite } from "./auth";
import { withDb } from "./db";
import { handleThumb } from "./thumb";
import { thumbOnMiss } from "./thumbgen";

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
      return handleThumb(request, env, ctx, (id, claims) =>
        thumbOnMiss(env, id, isAdmin(claims, env), (fn) => withDb(env, ctx, fn)),
      );
    }

    const served = await handleApi(request, env, ctx);
    if (served) return served;

    // A worker-first path (wrangler.jsonc run_worker_first) that is no
    // endpoint, or the wrong method: FastAPI's answer.
    return Response.json(
      { detail: "Not Found" },
      { status: 404, headers: { "X-Api-Backend": "worker" } },
    );
  },
};
