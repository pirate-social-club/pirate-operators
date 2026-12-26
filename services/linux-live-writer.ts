import { hashJson, object } from "../packages/community/common.ts";
import { nativeDigest } from "../packages/community/native-business-binding.ts";
import { web2ApplicationRelease } from "./application-native-readback.ts";
import { privatePlaybackOrigin } from "./private-playback-origin.ts";
import { publicationConfiguration } from "./community-live-swarm.ts";
import { invalidPaidWriter } from "./community-live-writer.ts";
import type { LinuxCommunityEnv } from "./linux-community.ts";
import type { PrivateLiveWriter } from "./live-private-writer.ts";

type Release = Awaited<ReturnType<typeof web2ApplicationRelease>>;
export function installedLiveRead(env: LinuxCommunityEnv, request: Request, release?: Release) {
  if (!("NATIVE_LIVE_WRITER_JSON" in env || "COMMUNITY_LIVE_WRITER_SERVICE" in env)) return;
  // A private installation has no ordinary writer URL. Never lend a read
  // handle to checkout, publishing, automatic recovery or a session.
  if ("LIVE_SWARM_NODE_URL" in env || "LIVE_PRIVATE_WRITER" in env) invalidPaidWriter();
  const path = new URL(request.url).pathname;
  if ((path.startsWith("/api/live/") && path !== "/api/live/posts") ||
      path.startsWith("/api/public/live-payment/")) invalidPaidWriter();
  if (path.startsWith("/api/public/live/")) return privateReader(env, request, release);
  // Dance exits to / by replacing history, so its document keeps the policy
  // for the next in-app viewer. Match the same boundaries as withoutActivity.
  const shell = path === "/" || path === "/index.html" || path === "/dance" || path.startsWith("/dance/");
  if (!shell && !/^\/posts\/[a-z0-9][a-z0-9-]{1,80}\/?$/.test(path)) return;
  try {
    const config = publicationConfiguration({ ...env, ...privateReader(env, request, release) });
    if (!config || !("paidOwner" in config) || !config.privateWriter) return;
    const gateway = new URL(config.gatewayUrl);
    if (gateway.protocol === "https:" && !/[*;,]/.test(gateway.hostname))
      return { [privatePlaybackOrigin]: gateway.origin };
  } catch {
    // An incomplete private installation leaves the page available without Live.
  }
}

function privateReader(env: LinuxCommunityEnv, request: Request, release?: Release) {
  const service = env.COMMUNITY_LIVE_WRITER_SERVICE, raw = env.NATIVE_LIVE_WRITER_JSON;
  if (!release || !raw || !service || typeof service.fetch !== "function" ||
      "LIVE_SWARM_NODE_AUTH_TOKEN" in env || !["GET", "HEAD"].includes(request.method)) invalidPaidWriter();
  const { original, generation } = release;
  const { installationId: hostInstallationId, durableScope, draft } = original.record.body;
  const { origin, directoryProfile: { communityId, installationId } } = draft.deployment;
  const identity = (() => {
    try { return object(JSON.parse(raw)); } catch { return invalidPaidWriter(); }
  })();
  const { nodeUrl, paidOwner, hostWallet, feedOwner, originalDigest } = identity;
  if (originalDigest !== nativeDigest(original) || identity.generation !== generation ||
      identity.hostInstallationId !== hostInstallationId || identity.durableScope !== durableScope ||
      origin !== draft.origin || installationId !== draft.enrollment.installationId ||
      communityId !== draft.enrollment.communityId || identity.gatewayUrl !== env.LIVE_SWARM_GATEWAY_URL ||
      typeof paidOwner !== "string" || paidOwner !== env.LIVE_PAID_OWNER ||
      typeof hostWallet !== "string" || hostWallet !== env.LIVE_HOST_WALLET ||
      typeof nodeUrl !== "string" || typeof identity.bootId !== "string" || !/^[a-f0-9]{64}$/.test(identity.bootId) ||
      typeof feedOwner !== "string" || !/^[a-f0-9]{40}$/.test(feedOwner)) invalidPaidWriter();
  const lifetime = hashJson(identity), send = service.fetch;
  let retired = false;
  const site = { installationId, communityId, origin, generation: String(generation) };
  const current = () => !retired && env.COMMUNITY_LIVE_WRITER_SERVICE === service && service.fetch === send &&
    env.NATIVE_LIVE_WRITER_JSON === raw && !request.signal.aborted;
  // The peer must know its own installed lifetime independently. Do not send
  // it a browser assertion or a value it could just echo back to us.
  async function local(read: Request) {
    if (!current()) invalidPaidWriter();
    const reply = await send.call(service, read);
    if (!current() || reply.redirected || reply.headers.get("x-pirate-writer-lifetime") !== lifetime) {
      retired = true;
      void reply.body?.cancel().catch(() => {});
      invalidPaidWriter();
    }
    return reply;
  }
  async function check(signal: AbortSignal) {
    const response = await local(new Request(nodeUrl + "/pirate-writer/identity",
      { method: "HEAD", redirect: "manual", signal }));
    if (response.status !== 204 || signal.aborted) invalidPaidWriter();
  }
  const binding = {
    ...site, nodeUrl, paidOwner, hostWallet, feedOwner,
    async fetch(read: Request) {
      if (read.method !== "GET" || !/^\/(bzz|chunks|feeds)\//.test(new URL(read.url).pathname)) invalidPaidWriter();
      await check(read.signal);
      const response = await local(read);
      if (!response.ok) return response;
      if (response.status !== 200 || !response.body) {
        retired = true;
        void response.body?.cancel().catch(() => {});
        invalidPaidWriter();
      }
      // Withhold EOF until the whole body has arrived and both authorities
      // still agree. The caller buffers it before its final visibility check.
      const reader = response.body.getReader();
      const body = new ReadableStream<Uint8Array>({
        async pull(controller) {
          const chunk = await reader.read();
          if (!chunk.done) return controller.enqueue(chunk.value);
          // A failed release proof retires the selection even if another
          // attempt already passed EOF. Keep cancellation of a losing read separate.
          try {
            const latest = await web2ApplicationRelease(env);
            if (latest.generation !== generation || nativeDigest(latest.original) !== originalDigest) invalidPaidWriter();
          } catch (error) {
            retired = true;
            throw error;
          }
          await check(read.signal);
          controller.close();
        },
        cancel(reason) { return reader.cancel(reason); },
      });
      return new Response(body, { headers: response.headers });
    },
  };
  const selection: PrivateLiveWriter = { ...site, current: () => current() ? binding : undefined };
  return { LIVE_PRIVATE_WRITER: selection, LIVE_SWARM_NODE_URL: nodeUrl };
}
