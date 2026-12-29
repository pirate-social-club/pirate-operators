import { actionPrefix, memberAction } from "../packages/community/member-actions.ts";
import { hashJson, object } from "../packages/community/common.ts";
import { nativeDigest } from "../packages/community/native-business-binding.ts";
import { web2ApplicationRelease } from "./application-native-readback.ts";
import { privatePlaybackOrigin } from "./private-playback-origin.ts";
import { publicationConfiguration } from "./community-live-swarm.ts";
import { LIVE_GRACE_MS, LIVE_SILENCE_MS } from "./community-live-health.ts";
import { invalidPaidWriter } from "./community-live-writer.ts";
import { sharePieceRead } from "./community-live-playlist-share.ts";
import { heldAfterReturn } from "./return-hold.ts";
import { upgradeHeld } from "./upgrade-hold.ts";
import type { PrivateFileRelease } from "./community-live.ts";
import type { LinuxCommunityEnv } from "./linux-community.ts";
import type { PrivateLiveWriter } from "./live-private-writer.ts";

type Release = Awaited<ReturnType<typeof web2ApplicationRelease>>;
export function installedLiveRead(env: LinuxCommunityEnv, request: Request, release?: Release) {
  if (!privateInstallation(env)) return;
  // A private installation has no ordinary writer URL. Never lend a read
  // handle to checkout, publishing, automatic recovery or a session.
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

function pairedIdentity(env: LinuxCommunityEnv, release?: Release) {
  const raw = env.NATIVE_LIVE_WRITER_JSON;
  if (!release || !raw || "LIVE_SWARM_NODE_AUTH_TOKEN" in env ||
      "LIVE_SWARM_NODE_URL" in env || "LIVE_PRIVATE_WRITER" in env) invalidPaidWriter();
  const { original, generation } = release;
  const { installationId: hostInstallationId, durableScope, draft } = original.record.body;
  const { origin, directoryProfile: { communityId, installationId } } = draft.deployment;
  const identity = (() => {
    try { return object(JSON.parse(raw)); } catch { return invalidPaidWriter(); }
  })();
  // Only the native renderer selects supervision. Keep the complete raw
  // binding for replacement checks, but neither peer hashes the selector.
  const supervised = Object.hasOwn(identity, "bootLocal");
  if (supervised && identity.bootLocal !== true) invalidPaidWriter();
  delete identity.bootLocal;
  const { nodeUrl, paidOwner, hostWallet, feedOwner, originalDigest } = identity;
  if ("role" in identity || originalDigest !== nativeDigest(original) || identity.generation !== generation ||
      identity.hostInstallationId !== hostInstallationId || identity.durableScope !== durableScope ||
      origin !== draft.origin || installationId !== draft.enrollment.installationId ||
      communityId !== draft.enrollment.communityId || identity.gatewayUrl !== env.LIVE_SWARM_GATEWAY_URL ||
      typeof paidOwner !== "string" || paidOwner !== env.LIVE_PAID_OWNER ||
      typeof hostWallet !== "string" || hostWallet !== env.LIVE_HOST_WALLET ||
      typeof nodeUrl !== "string" || typeof identity.bootId !== "string" || !/^[a-f0-9]{64}$/.test(identity.bootId) ||
      typeof feedOwner !== "string" || !/^[a-f0-9]{40}$/.test(feedOwner)) invalidPaidWriter();
  const site = { installationId, communityId, origin, generation: String(generation) };
  return { raw, identity, supervised, site, nodeUrl, paidOwner, hostWallet, feedOwner, originalDigest, generation };
}

function privateReader(env: LinuxCommunityEnv, request: Request, release?: Release) {
  const service = env.COMMUNITY_LIVE_WRITER_SERVICE;
  if (!service || typeof service.fetch !== "function" || !["GET", "HEAD"].includes(request.method)) invalidPaidWriter();
  const { raw, identity, supervised, site, nodeUrl, paidOwner, hostWallet, feedOwner, originalDigest, generation } =
    pairedIdentity(env, release);
  const lifetime = hashJson(identity), send = service.fetch;
  // A supervised reader can restart without changing the application
  // boot. All attempts and referenced objects in this request share a pin.
  let retired = false, readFile = false, readerLifetime: string | undefined;
  const checks = new Set<Promise<void>>();
  const current = () => {
    if (env.COMMUNITY_LIVE_WRITER_SERVICE !== service || service.fetch !== send ||
        env.NATIVE_LIVE_WRITER_JSON !== raw || request.signal.aborted) retired = true;
    return !retired;
  };
  function sameReader(reply: Response) {
    if (!supervised) return true;
    const proof = reply.headers.get("x-pirate-reader-lifetime");
    if (!proof || !/^0x[0-9a-f]{64}$/.test(proof)) return false;
    readerLifetime ??= proof;
    return readerLifetime === proof;
  }
  function lost(read: Request, error: unknown): never {
    // Cancelling a losing attempt must not invalidate the winner.
    if (supervised && !read.signal.aborted) retired = true;
    throw error;
  }
  // The peer must know its own installed lifetime independently. Do not send
  // it a browser assertion or a value it could just echo back to us.
  async function local(read: Request) {
    if (!current()) invalidPaidWriter();
    let reply: Response;
    try { reply = await send.call(service, read); }
    catch (error) { return lost(read, error); }
    // Validate even a refusal before the transport can consider a retry.
    if (!current() || reply.redirected || reply.headers.get("x-pirate-writer-lifetime") !== lifetime ||
        !sameReader(reply)) {
      retired = true;
      void reply.body?.cancel().catch(() => {});
      invalidPaidWriter();
    }
    return reply;
  }
  async function check(signal: AbortSignal) {
    if (signal.aborted) invalidPaidWriter();
    const proof = local(new Request(nodeUrl + "/pirate-writer/identity",
      { method: "HEAD", redirect: "manual", signal })).then(response => {
      // A direct peer can refuse with its original boot hash even after
      // cancellation. Only a cancelled transport is neutral.
      if (response.status !== 204) {
        retired = true;
        invalidPaidWriter();
      }
      if (signal.aborted) invalidPaidWriter();
    });
    checks.add(proof);
    try { await proof; }
    catch (error) {
      if (!signal.aborted) retired = true;
      throw error;
    } finally { checks.delete(proof); }
  }
  async function verifyRelease() {
    const latest = await web2ApplicationRelease(env);
    if (latest.generation !== generation || nativeDigest(latest.original) !== originalDigest) invalidPaidWriter();
  }
  // Both kinds of private file need a visibility decision after the last
  // proof. Metadata and already refused responses keep their own status.
  const fileRelease: PrivateFileRelease = {
    share: (database, waitUntil) => async (reference, read) => {
      const bytes = await sharePieceRead({ database, waitUntil, reference, version: lifetime, budgetMs: 5_000, read });
      // Another viewer's proof is not this one's. Require the whole release
      // check below, as for a read of its own.
      readFile = true;
      return bytes;
    },
  };
  async function finishRead(answer: Response) {
    if (!answer.ok || !readFile) return answer;
    const stop = new AbortController();
    const deadline = AbortSignal.any([request.signal, stop.signal, AbortSignal.timeout(2000)]);
    let closeWatch: (() => void) | undefined;
    async function watchReader() {
      // Only the private supervisor can observe a reader restart within
      // this application boot. Require both original proofs on its stream.
      const reply = await local(new Request(nodeUrl + "/pirate-writer/lifetime",
        { method: "GET", redirect: "manual", signal: deadline }));
      if (deadline.aborted || reply.status !== 200 || !reply.body || reply.headers.has("content-length")) {
        void reply.body?.cancel().catch(() => {});
        invalidPaidWriter();
      }
      const watch = reply.body.getReader();
      closeWatch = () => { void watch.cancel().catch(() => {}); };
      const ready = await watch.read();
      if (ready.done || ready.value.length !== 1 || ready.value[0] !== 1) invalidPaidWriter();
      // After the ready byte, data, EOF and errors all mean loss. Keep this
      // read outstanding until the synchronous public decision is complete.
      const lostReader = () => { retired = true; };
      void watch.read().then(lostReader, lostReader);
    }
    async function verify() {
      await verifyRelease();
      if (deadline.aborted) invalidPaidWriter();
      await check(deadline);
      // The playlist race has cancelled its losing attempt. Settle any
      // identity reply it already started before releasing the winner.
      await Promise.allSettled(checks);
      if (!current() || deadline.aborted || !fileRelease.refresh) invalidPaidWriter();
      if (supervised) await watchReader();
      if (deadline.aborted) invalidPaidWriter();
      return fileRelease.refresh();
    }
    let expired!: () => void;
    try {
      const decide = await Promise.race([verify(), new Promise<never>((_, reject) => {
        expired = () => reject(new Error("live_reader_unavailable"));
        deadline.addEventListener("abort", expired, { once: true });
        if (deadline.aborted) expired();
      })]).catch(invalidPaidWriter);
      // No more waits. Preserve the route's refusal and check expiry now.
      decide();
      if (!current() || deadline.aborted) invalidPaidWriter();
      return answer;
    } catch (error) {
      retired = true;
      void answer.body?.cancel().catch(() => {});
      throw error;
    } finally {
      deadline.removeEventListener("abort", expired);
      closeWatch?.();
      stop.abort();
    }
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
      readFile = true;
      const reader = response.body.getReader();
      const body = new ReadableStream<Uint8Array>({
        async pull(controller) {
          const chunk = await reader.read().catch(error => lost(read, error));
          if (!chunk.done) return controller.enqueue(chunk.value);
          // A failed release proof retires the selection even if another
          // attempt already passed EOF. Keep cancellation of a losing read separate.
          try {
            await verifyRelease();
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
  return { LIVE_PRIVATE_WRITER: selection, LIVE_SWARM_NODE_URL: nodeUrl, fileRelease, finishRead };
}

// The native graph has no author by default. Do not pass either service,
// the signed selection or a fallback route to unrelated application work.
export function withoutLiveHandles(env: LinuxCommunityEnv) {
  if (!privateInstallation(env)) return env;
  const clean = { ...env };
  delete clean.COMMUNITY_LIVE_AUTHOR_SERVICE;
  delete clean.COMMUNITY_LIVE_WRITER_SERVICE;
  delete clean.NATIVE_LIVE_WRITER_JSON;
  delete clean.LIVE_SWARM_NODE_URL;
  delete clean.LIVE_SWARM_NODE_AUTH_TOKEN;
  delete clean.LIVE_SWARM_FEED_PRIVATE_KEY;
  if ("LIVE_PRIVATE_WRITER" in clean) delete clean.LIVE_PRIVATE_WRITER;
  return clean;
}

function privateInstallation(env: LinuxCommunityEnv) {
  return "COMMUNITY_LIVE_AUTHOR_SERVICE" in env || "COMMUNITY_LIVE_WRITER_SERVICE" in env ||
    "NATIVE_LIVE_WRITER_JSON" in env || "LIVE_PRIVATE_WRITER" in env;
}

export function hasInstalledLiveAuthor(env: LinuxCommunityEnv) {
  return "COMMUNITY_LIVE_AUTHOR_SERVICE" in env;
}

export const SCHEDULED_LIVE_RECOVERY_MS = 15_000;

export type InstalledLiveScope = {
  LIVE_PRIVATE_WRITER: PrivateLiveWriter;
  LIVE_SWARM_NODE_URL: string;
  LIVE_SWARM_FEED_PRIVATE_KEY?: string;
};

export type InstalledLiveRecoveryOptions = {
  deadlineMs: number;
  signal: AbortSignal;
};

/** Scoped author access for scheduled Live recovery alone. Never passed to
 * other scheduled jobs, warm-up fetches or queues, and retired on return. */
export async function installedLiveRecovery(
  env: LinuxCommunityEnv,
  release: Release | undefined,
  work: (scope: InstalledLiveScope, options: InstalledLiveRecoveryOptions) => Promise<void>,
) {
  if (!hasInstalledLiveAuthor(env)) return;
  const deadlineMs = Date.now() + SCHEDULED_LIVE_RECOVERY_MS;
  const controller = new AbortController();
  const expired = new Promise<never>((_, reject) => {
    const abort = () => reject(controller.signal.reason ?? new Error("live_recovery_deadline"));
    if (controller.signal.aborted) abort();
    else controller.signal.addEventListener("abort", abort, { once: true });
  });
  expired.catch(() => undefined);
  const timer = setTimeout(() => controller.abort(new Error("live_recovery_deadline")), SCHEDULED_LIVE_RECOVERY_MS);
  const bounded = <T>(call: Promise<T>): Promise<T> =>
    controller.signal.aborted
      ? Promise.reject(controller.signal.reason ?? new Error("live_recovery_deadline"))
      : Promise.race([call, expired]);
  try {
    const held = async () => await bounded(upgradeHeld(env)) || await bounded(heldAfterReturn(env, "broadcasts"));
    if (await held()) return;
    const table = await bounded(env.DB.prepare(
      "SELECT name FROM sqlite_master WHERE type='table' AND name='live_broadcasts'",
    ).first());
    if (!table) return;
    const now = Date.now();
    const pending = await bounded(env.DB.prepare(
      `SELECT 1 FROM live_broadcasts
       WHERE (admission_state IN ('preparing','live')
           AND json_valid(broadcast_json) AND (
             (json_type(broadcast_json,'$.hostCapture.lastAtMs') IN ('integer','real')
               AND json_extract(broadcast_json,'$.hostCapture.lastAtMs') + ${LIVE_SILENCE_MS + LIVE_GRACE_MS} <= ?)
             OR (json_type(broadcast_json,'$.hostCapture.failedAtMs') IN ('integer','real')
               AND json_extract(broadcast_json,'$.hostCapture.failedAtMs') + ${LIVE_GRACE_MS} <= ?)))
          OR (admission_state='ended' AND json_valid(broadcast_json) AND json_extract(broadcast_json,'$.replayPending')=1)
       LIMIT 1`,
    ).bind(now, now).first());
    if (!pending || controller.signal.aborted) return;
    const feedKey = env.LIVE_SWARM_FEED_PRIVATE_KEY;
    const author = privateAuthor(env, controller.signal, release, false, held);
    await bounded(author.verify());
    await bounded(work({ ...author.scope, LIVE_SWARM_FEED_PRIVATE_KEY: feedKey }, { deadlineMs, signal: controller.signal }));
  } finally {
    clearTimeout(timer);
    controller.abort();
  }
}

function authorAction(request: Request, path: string) {
  const method = request.method;
  if (path.startsWith(actionPrefix))
    return /^(payer\/)?live\//.test(path.slice(actionPrefix.length)) && method !== "OPTIONS" &&
      !!memberAction(path, method, request.headers);
  if (method === "GET" && /^\/api\/public\/live-payment\/[a-f0-9]{64}$/.test(path)) return true;
  if (!path.startsWith("/api/live/")) return false;
  const action = path.slice("/api/live/".length);
  if (method === "GET") return /^(active|reserved-setup|setup\/[a-f0-9-]{36}(\/payment-link)?|broadcast\/[a-f0-9-]{36}(\/journal)?|payment-review\/[a-f0-9]{64}|payer\/live-(invite|payment)\/[a-f0-9]{64})$/.test(action);
  if (method === "POST") return /^(setup|setup\/reserve\/[a-f0-9]{64}|setup\/[a-f0-9-]{36}\/(go-live|payment-link)|broadcast\/[a-f0-9-]{36}\/(resume|heartbeat|end)|payment-confirmation\/[a-f0-9]{64}|payment-progress\/[a-f0-9]{64}\/(opened|sent)|payer\/live-(invite|payment)\/[a-f0-9]{64}\/(challenge|verify|sign-out|continue))$/.test(action);
  return method === "PUT" && /^broadcast\/[a-f0-9-]{36}\/file\/[A-Za-z0-9._-]{1,128}$/.test(action);
}

export async function installedLiveAuthor(env: LinuxCommunityEnv, request: Request, release?: Release) {
  if (!privateInstallation(env)) return;
  const { pathname, search } = new URL(request.url);
  const session = (pathname === "/api/session" && request.method === "GET") ||
    (pathname === "/api/named/session" && request.method === "POST");
  if (!session && (search || !authorAction(request, pathname))) return;
  try {
    const author = privateAuthor(env, request.signal, release, session);
    await author.verify();
    return {
      scope: author.scope,
      async finish(answer: Response) {
        if (!answer.ok) return answer;
        try {
          await author.verify();
          return answer;
        } catch {
          if (!session) {
            void answer.body?.cancel().catch(() => {});
            return invalidPaidWriter();
          }
          // Preserve the authenticated answer without repeating a lease renewal.
          const body = await answer.json() as Record<string, unknown>;
          delete body.livePaid;
          delete body.liveRemainingMs;
          if (pathname === "/api/session") body.liveHost = false;
          else delete body.liveHost;
          const headers = new Headers(answer.headers);
          headers.delete("content-length");
          return Response.json(body, { headers });
        }
      },
    };
  } catch {
    if (!session) invalidPaidWriter();
  }
}

function privateAuthor(
  env: LinuxCommunityEnv,
  callerSignal: AbortSignal,
  release: Release | undefined,
  session: boolean,
  guard?: () => Promise<boolean>,
) {
  const service = env.COMMUNITY_LIVE_AUTHOR_SERVICE, reader = env.COMMUNITY_LIVE_WRITER_SERVICE;
  if (!service || typeof service.fetch !== "function" || !reader || typeof reader.fetch !== "function" ||
      service === reader || "LIVE_PRIVATE_WRITER" in env || "LIVE_SWARM_NODE_URL" in env ||
      "LIVE_PAYMENT_STATUS" in env || !env.LIVE_PAID_RPC_A || !env.LIVE_PAID_RPC_B) invalidPaidWriter();
  const { raw, identity, site, nodeUrl, paidOwner, hostWallet, feedOwner, originalDigest, generation } =
    pairedIdentity(env, release);
  for (const rpc of [env.LIVE_PAID_RPC_A, env.LIVE_PAID_RPC_B]) {
    const url = new URL(rpc);
    if (url.origin !== rpc || url.protocol !== "https:" || url.hostname === new URL(nodeUrl).hostname ||
        url.hostname.endsWith(".")) invalidPaidWriter();
  }
  if (new URL(env.LIVE_PAID_RPC_A).hostname === new URL(env.LIVE_PAID_RPC_B).hostname) invalidPaidWriter();
  const lifetime = hashJson({ ...identity, role: "author" }), send = service.fetch;
  const upgrade = env.NATIVE_APPLICATION_UPGRADE_JSON, original = env.NATIVE_APPLICATION_ORIGINAL_JSON;
  const feed = env.LIVE_SWARM_FEED_PRIVATE_KEY, deployment = env.COMMUNITY_DEPLOYMENT_PROFILE_JSON;
  const stop = new AbortController();
  const retire = (): never => { stop.abort(); return invalidPaidWriter(); };
  function current() {
    if (callerSignal.aborted || env.COMMUNITY_LIVE_AUTHOR_SERVICE !== service || service?.fetch !== send ||
        env.COMMUNITY_LIVE_WRITER_SERVICE !== reader || env.NATIVE_LIVE_WRITER_JSON !== raw ||
        env.NATIVE_APPLICATION_ORIGINAL_JSON !== original || env.NATIVE_APPLICATION_UPGRADE_JSON !== upgrade ||
        env.LIVE_SWARM_FEED_PRIVATE_KEY !== feed || env.COMMUNITY_DEPLOYMENT_PROFILE_JSON !== deployment ||
        env.LIVE_HOST_WALLET !== hostWallet || env.LIVE_PAID_OWNER !== paidOwner ||
        env.LIVE_SWARM_GATEWAY_URL !== identity.gatewayUrl) stop.abort();
    return !stop.signal.aborted;
  }
  async function local(operation: Request) {
    if (!current() || operation.signal.aborted) retire();
    let response: Response;
    try { response = await send.call(service, operation); } catch { return retire(); }
    if (!current() || operation.signal.aborted || response.redirected ||
        response.status >= 300 && response.status < 400 ||
        response.headers.get("x-pirate-writer-lifetime") !== lifetime) {
      void response.body?.cancel().catch(() => {});
      return retire();
    }
    return response;
  }
  // Bound discovery even when the peer ignores cancellation. The peer
  // computes its own role and boot proof, never from a caller's header.
  async function verify(signal = callerSignal) {
    const deadline = AbortSignal.any([signal, stop.signal, AbortSignal.timeout(session ? 350 : 2000)]);
    const check = async () => {
      if (guard && await guard()) retire();
      const response = await local(new Request(nodeUrl + "/pirate-writer/identity",
        { method: "HEAD", redirect: "manual", signal: deadline }));
      if (response.status !== 204) retire();
      const latest = await web2ApplicationRelease(env);
      if (latest.generation !== generation || nativeDigest(latest.original) !== originalDigest ||
          (guard && await guard()) || deadline.aborted || !current()) retire();
    };
    let expired!: () => void;
    try {
      await Promise.race([check(), new Promise<never>((_, reject) => {
        expired = () => reject(new Error("live_writer_unavailable"));
        deadline.addEventListener("abort", expired, { once: true });
        if (deadline.aborted) expired();
      })]);
    } catch { retire(); }
    finally { deadline.removeEventListener("abort", expired); }
  }
  const binding = {
    ...site, nodeUrl, paidOwner, hostWallet, feedOwner,
    async fetch(operation: Request) {
      if (session || operation.headers.has("authorization")) return retire();
      await verify(operation.signal);
      const signal = AbortSignal.any([operation.signal, callerSignal, stop.signal]);
      const response = await local(new Request(operation, { signal }));
      if (!response.ok || !response.body) {
        await verify(signal);
        return response;
      }
      // Never retry a POST here. A lost reply leaves reconciliation to
      // the journal. Withhold EOF until the peer and release still agree.
      const stream = response.body.getReader();
      return new Response(new ReadableStream<Uint8Array>({
        async pull(controller) {
          try {
            const next = await stream.read();
            if (!current() || signal.aborted) retire();
            if (!next.done) return controller.enqueue(next.value);
            await verify(signal);
            controller.close();
          } catch { retire(); }
        },
        cancel(reason) { return stream.cancel(reason); },
      }), { status: response.status, headers: response.headers });
    },
  };
  const selection: PrivateLiveWriter = { ...site, current: () => current() ? binding : undefined };
  const scope = { LIVE_PRIVATE_WRITER: selection, LIVE_SWARM_NODE_URL: nodeUrl };
  const config = publicationConfiguration({ ...env, ...scope });
  if (!config || !("paidOwner" in config) || !config.privateWriter) invalidPaidWriter();
  return { scope, verify };
}
