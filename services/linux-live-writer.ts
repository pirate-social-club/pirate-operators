import { hashJson, object } from "../packages/community/common.ts";
import { nativeDigest } from "../packages/community/native-business-binding.ts";
import { web2ApplicationOriginal } from "./application-native-readback.ts";
import { invalidPaidWriter } from "./community-live-writer.ts";
import type { LinuxCommunityEnv } from "./linux-community.ts";
import type { PrivateLiveWriter } from "./live-private-writer.ts";

/** The caller checks the feed identity and writer settings again when it
 * builds the transport. Only this request can use the resulting handle. */
export function installedLiveRead(
  env: LinuxCommunityEnv, request: Request, original: Awaited<ReturnType<typeof web2ApplicationOriginal>> | undefined,
) {
  if (!("NATIVE_LIVE_WRITER_JSON" in env || "COMMUNITY_LIVE_WRITER_SERVICE" in env)) return;
  // A private installation has no ordinary writer URL. Never lend a read
  // handle to checkout, publishing, automatic recovery or a session.
  if ("LIVE_SWARM_NODE_URL" in env || "LIVE_PRIVATE_WRITER" in env) invalidPaidWriter();
  const path = new URL(request.url).pathname;
  if ((path.startsWith("/api/live/") && path !== "/api/live/posts") ||
      path.startsWith("/api/public/live-payment/")) invalidPaidWriter();
  if (!path.startsWith("/api/public/live/")) return;
  const service = env.COMMUNITY_LIVE_WRITER_SERVICE, raw = env.NATIVE_LIVE_WRITER_JSON;
  if (!original || env.NATIVE_APPLICATION_UPGRADE_JSON || !raw || !service || typeof service.fetch !== "function" ||
      "LIVE_SWARM_NODE_AUTH_TOKEN" in env || !["GET", "HEAD"].includes(request.method)) invalidPaidWriter();
  const { installationId: hostInstallationId, durableScope, generation, draft } = original.record.body;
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
      if (response.status !== 200 || !response.body) return response;
      // Withhold EOF until the whole body has arrived and both authorities
      // still agree. The caller buffers it before its final visibility check.
      const reader = response.body.getReader();
      const body = new ReadableStream<Uint8Array>({
        async pull(controller) {
          const chunk = await reader.read();
          if (!chunk.done) return controller.enqueue(chunk.value);
          if (nativeDigest(await web2ApplicationOriginal(env)) !== originalDigest) invalidPaidWriter();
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
