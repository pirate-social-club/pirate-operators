import { insist } from "../packages/community/common.ts";
import { createHostedEnrollmentService, hostedError } from "./hosted-community-enrollment.ts";
import { createHostedFundingService } from "./hosted-community-funding.ts";
import { configuredHostedRuntime, type HostedCommunityEnv } from "./hosted-community-runtime.ts";

/** Readiness needs no proof, so each caller gets a fixed number of answers a
 * minute, counted before any other work. The count is kept in this isolate
 * only. An open page and an operator tool use at most about 80 a minute. */
const READINESS_PER_MINUTE = 240;
const MAX_CALLERS = 4096;
function perCaller(limit: number) {
  const answered = new Map<string, number>();
  let minute = 0;
  return (request: Request) => {
    const now = Math.floor(Date.now() / 60_000);
    if (now !== minute) {
      answered.clear();
      minute = now;
    }
    const caller = request.headers.get("cf-connecting-ip") ?? "";
    const count = answered.get(caller) ?? 0;
    if (count >= limit) return false;
    if (count === 0 && answered.size >= MAX_CALLERS) answered.delete(answered.keys().next().value!);
    answered.set(caller, count + 1);
    return true;
  };
}
const limitReadiness = perCaller(READINESS_PER_MINUTE);
// No enrollment, controller or installation lock can be consumed by a stranger.
const limitRechecks = perCaller(60);

export default {
  async fetch(request: Request, env: HostedCommunityEnv): Promise<Response> {
    try {
      const url = new URL(request.url);
      insist(["/prepare", "/readiness", "/redeem", "/status", "/initial-topup", "/primary-recheck"].includes(url.pathname) && !url.search && !url.hash, "not_found", 404);
      if (url.pathname === "/readiness") insist(limitReadiness(request), "rate_limited", 429);
      if (url.pathname === "/primary-recheck" && !limitRechecks(request))
        return Response.json({ error: "hns_primary_check_unavailable" }, {
          status: 503, headers: { "retry-after": "60", "cache-control": "no-store" },
        });
      const runtime = configuredHostedRuntime(env);
      insist(!request.headers.has("host") || request.headers.get("host") === new URL(runtime.policy.serviceOrigin).host, "wrong_host", 403);
      return await (url.pathname === "/initial-topup" ? createHostedFundingService(runtime) : createHostedEnrollmentService(runtime))(request);
    } catch (error) { return hostedError(error); }
  },
} satisfies ExportedHandler<HostedCommunityEnv>;
