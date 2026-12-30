import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { pipeline } from "node:stream/promises";
import { once } from "node:events";
import type { ClientRequest, IncomingMessage, ServerResponse } from "node:http";
import type { TLSSocket } from "node:tls";
import type { applicationPools } from "./phone-entrance.ts";
import { request } from "node:https";
import {
  actionPrefix, liveEndPattern, liveResumePattern, memberAction, partHeader, partBytes, restartHeader, songEngagementPattern, temporaryUploadStatus,
} from "../../packages/community/member-actions.ts";
import type { PublicIngress } from "./public-ingress.ts";

const liveEnd = new RegExp(liveEndPattern), liveResume = new RegExp(liveResumePattern),
  songEngagement = new RegExp(songEngagementPattern);

// Match the service's Resume body for timing only. The service still owns
// validation and the decision whether this capture can take over.
function resumeBody(chunks: Buffer[]) {
  try {
    const value = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks)));
    return Number.isSafeInteger(value?.revision) && Object.hasOwn(value, "revision") && Object.keys(value).length === 1;
  } catch { return false; }
}

// Match the palm-check body for timing only. The service still owns
// validation and verification decisions.
function songVerificationBody(chunks: Buffer[]) {
  try {
    const value = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks)));
    return value !== null && typeof value === "object" && (value.verification === "open" || value.verification === "poll");
  } catch { return false; }
}

export interface ActionTimes {
  idleMs: number;
  /** What a transfer must bring in each idle period to keep its place. */
  idleBytes: number;
  /** The host page gives up on one attempt at a Live file after 9 s. */
  liveMs: number;
  totalMs: number;
  controlMs: number;
  /** How long an owner confirmation holds before the next action rechecks it. */
  ownerConfirmMs?: number;
}
// A phone at 0.3 Mbit/s brings 512 KiB in 14 s, so it may still pause for 76 s.
export const actionTimes: ActionTimes = {
  idleMs: 90000, idleBytes: 512 * 1024, liveMs: 10000, totalMs: 3600000, controlMs: 25000,
};

type Answer = NonNullable<ReturnType<typeof memberAction>>["answer"];
async function response(upstream: ClientRequest, origin: string, answer: Answer, media?: ServerResponse) {
  const [reply] = await once(upstream, "response") as [IncomingMessage];
  try {
    const h = reply.headers, status = reply.statusCode!;
    assert(h["access-control-allow-origin"] === origin && !h.location && !h["content-encoding"] &&
      (status < 300 || status >= 400));
    assert(status === 204 || h["content-type"]?.split(";")[0] === (status >= 400 ? "application/json" : answer.type));
    let length = 0;
    if (media && status === 200 && answer.type !== "application/json") {
      media.writeHead(status, { "Content-Type": answer.type });
      await pipeline(reply, async function* (source) {
        for await (const chunk of source) {
          length += chunk.length;
          assert(length <= answer.limit);
          yield chunk;
        }
      }, media);
      return { status, bytes: Buffer.alloc(0), headers: h };
    }
    const chunks: Buffer[] = [];
    for await (const chunk of reply) {
      length += chunk.length;
      assert(length <= (status >= 400 ? 1024 * 1024 : answer.limit));
      chunks.push(chunk);
    }
    return { status, bytes: Buffer.concat(chunks), headers: h };
  } finally { reply.destroy(); }
}

type Reply = Awaited<ReturnType<typeof response>>;
type Outcome = {
  owner: string; total: number;
  receipt?: { offset: number; hash: string; received: number; reply: Reply };
};
interface Transfer {
  outcome?: Outcome;
  upstream: ClientRequest;
  done: Promise<Reply>;
  received: number;
  lastOffset: number;
  partPending: boolean;
  owner: string;
  liveKey?: string;
  total: number;
  hashes: Map<number, string>;
  idle: NodeJS.Timeout;
  fresh: number;
  release: (status?: number) => void;
  /** Ends the request whose part is still arriving. */
  stop?: (status: number) => void;
}

export function phoneActions(p: PublicIngress, pools: Awaited<ReturnType<typeof applicationPools>>, communityId: string,
  times: ActionTimes = actionTimes) {
  const accounts = new Map<string, number>(), clipAccounts = new Map<string, number>(),
    profileAccounts = new Map<string, number>(), profilePeers = new Map<string, number>(),
    transfers = new Map<string, Transfer>();
  // Hashed (origin, bearer) tokens confirmed by the server as owner-moderation.
  // Raw bearer tokens are never retained; entries clear on logout, 401/403, or pool abort.
  const confirmedOwners = new Map<string, number>();
  const watchedPools = new WeakSet<AbortSignal>();
  const isOperatorPath = (target: string) =>
    target.startsWith(actionPrefix + "operator/") || target.startsWith(actionPrefix + "profile/operator/");
  function ownerTokenKey(origin: string | undefined, authorization: string | undefined) {
    if (!origin || !p.phone!.origins.includes(origin) ||
        !authorization || !/^Bearer [a-f0-9]{64}$/.test(authorization)) return;
    return createHash("sha256").update(JSON.stringify([origin, authorization])).digest("hex");
  }
  function isConfirmedOwner(origin: string | undefined, authorization: string | undefined) {
    const key = ownerTokenKey(origin, authorization);
    if (!key) return false;
    const until = confirmedOwners.get(key);
    if (!until) return false;
    if (until <= Date.now()) {
      confirmedOwners.delete(key);
      return false;
    }
    return true;
  }
  const ownerConfirmMs = times.ownerConfirmMs ?? 60_000;
  function noteConfirmedOwner(origin: string, authorization: string | null, ttlMs: number) {
    const key = ownerTokenKey(origin, authorization ?? undefined);
    if (!key) return;
    const capped = Math.max(0, Math.min(ttlMs, ownerConfirmMs));
    if (!capped) return;
    confirmedOwners.delete(key);
    if (confirmedOwners.size >= 64) confirmedOwners.delete(confirmedOwners.keys().next().value!);
    confirmedOwners.set(key, Date.now() + capped);
  }
  function forgetConfirmedOwner(origin: string | null | undefined, authorization: string | null | undefined, all = false) {
    const key = ownerTokenKey(origin ?? undefined, authorization ?? undefined);
    if (!key) return;
    if (all && confirmedOwners.has(key)) confirmedOwners.clear();
    else confirmedOwners.delete(key);
  }
  const startedAt = Date.now(), seen = new Set<string>();
  function markSeen(id: string) {
    seen.delete(id);
    if (seen.size >= 512) seen.delete(seen.keys().next().value!);
    seen.add(id);
  }
  // A failed stream leaves only a restart instruction. Never retain
  // temporary responses, file bytes, the upstream request or the bearer.
  const outcomes = new Map<string, Outcome & { expiry: NodeJS.Timeout }>();
  function forget(id: string) {
    clearTimeout(outcomes.get(id)?.expiry);
    outcomes.delete(id);
  }
  function remember(id: string, outcome: Outcome) {
    forget(id);
    if (outcomes.size >= 128) forget(outcomes.keys().next().value!);
    const expiry = setTimeout(forget, times.idleMs, id).unref();
    const saved = { ...outcome, expiry };
    outcomes.set(id, saved);
    return saved;
  }
  // The 25 MiB fixture added 64 MiB RSS (~2.6x). Budget 256 MiB per ordinary
  // slot (up to 32 MiB video) -> 6 ordinary slots = 1.5 GiB.
  // A Live file is capped at 16 MiB on the wire (~41 MiB RSS, ~48 MiB with
  // headroom; real 2 s segments at 1.2 Mbit/s are ~300 KiB and playlists < 16 KiB).
  // Six host places cover the page's full concurrent window (up to four segments,
  // live.m3u8 and master.m3u8, or four waiting followers plus a playlist and the
  // missing piece) at ~288 MiB worst-case, keeping total upload RSS under 2 GiB
  // of the site's 8 GiB.
  // Study voice clips are at most 512 KiB in memory; they take their own
  // per-account bucket (2 per account, bounded globally by limits.short) so
  // clips never compete with the 6 ordinary media slots or an account's 2.
  // Profile saves (PUT profile/owner, up to 7 MiB; name saves < 1 KiB) get
  // 6 places of their own (1 per account, at most half = 3 per address) so
  // videos never block new members and one address cannot take all places.
  const ordinaryLimit = 6, hostLimit = 6, profileLimit = 6, profilePerPeer = 3, hostPlace = "live";
  let ordinary = 0, profile = 0;
  function takePlace(place: string, kind: "ordinary" | "host" | "clip" | "profile" = "ordinary", peer?: string) {
    const map = kind === "clip" ? clipAccounts : kind === "profile" ? profileAccounts : accounts;
    const count = map.get(place) ?? 0;
    const peerCount = kind === "profile" && peer ? (profilePeers.get(peer) ?? 0) : 0;
    if (kind === "host" ? count >= hostLimit : kind === "clip" ? count >= 2 :
      kind === "profile" ? count >= 1 || profile >= profileLimit || peerCount >= profilePerPeer :
      count >= 2 || ordinary >= ordinaryLimit) return;
    map.set(place, count + 1);
    if (kind === "ordinary") ordinary++;
    else if (kind === "profile") {
      profile++;
      if (peer) profilePeers.set(peer, peerCount + 1);
    }
    let held = true;
    return () => {
      if (!held) return;
      held = false;
      if (kind === "ordinary") ordinary--;
      else if (kind === "profile") {
        profile--;
        if (peer) {
          const left = profilePeers.get(peer)! - 1;
          if (left) profilePeers.set(peer, left);
          else profilePeers.delete(peer);
        }
      }
      const remaining = map.get(place)! - 1;
      if (remaining) map.set(place, remaining);
      else map.delete(place);
    };
  }
  // The one request of each finished upload that waits for its answer or
  // sends a piece again.
  const repeats = new Map<string, (status: number) => void>();
  function progress(flow: Transfer, bytes: number) {
    flow.fresh += bytes;
    if (flow.fresh < times.idleBytes) return;
    flow.fresh = 0;
    flow.idle.refresh();
  }
  async function serve(req: IncomingMessage, res: ServerResponse, fileSocket: boolean) {
    const path = req.url!, method = req.method!, headers = new Headers();
    for (let i = 0; i < req.rawHeaders.length; i += 2) headers.append(req.rawHeaders[i], req.rawHeaders[i + 1]);
    const origin = headers.get("origin"), route = memberAction(path, method, headers, true);
    function refuse(status: number, error = "member_request_refused") {
      // Caddy sends the headers before the body. If this socket closes in
      // between, its write fails and the phone gets 502 instead of this answer.
      // Node discards the rest of a control request. Only uploads close.
      res.writeHead(status, { "Content-Type": "application/json", "Cache-Control": "no-store",
        ...(fileSocket && { Connection: "close" }) });
      res.end(JSON.stringify({ error }));
    }
    function busy() {
      res.setHeader("Retry-After", "2");
      refuse(429, "member_upload_busy");
    }
    if (!route || !origin || !p.phone!.origins.includes(origin) ||
        (headers.has("sec-fetch-mode") && headers.get("sec-fetch-mode") !== "cors") ||
        (headers.has("sec-fetch-dest") && headers.get("sec-fetch-dest") !== "empty")) {
      forgetConfirmedOwner(origin ?? undefined, headers.get("authorization"));
      return refuse(403);
    }
    const preflight = method === "OPTIONS", upload = !preflight && route.upload;
    if (upload !== fileSocket) return refuse(403);
    const limit = preflight ? 0 : route.limit;
    if ((!limit && headers.has("transfer-encoding")) || Number(headers.get("content-length")) > limit) return refuse(413);
    // Let idle/pace send a 409/503 refusal at idleMs before the raw socket
    // timeout destroys upload.sock without a response (which leaves Caddy's
    // reverse_proxy waiting on the stalled client body).
    res.setTimeout(upload ? times.idleMs * 2 : times.controlMs, () => res.destroy());
    res.setHeader("Access-Control-Allow-Origin", origin);
    const { answer } = route;
    res.setHeader("Access-Control-Expose-Headers", [...answer.fields, ...(upload ? [restartHeader] : [])].join(", "));
    res.setHeader("Vary", "Origin, Access-Control-Request-Method, Access-Control-Request-Headers");
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("X-Content-Type-Options", "nosniff");
    const pool = await pools.get();
    if (res.destroyed) return;
    if (!pool || pool.signal.aborted) return refuse(503);
    // Waiting for a phone body (including a receipt replay) may have no
    // upstream request left to abort. End that wait and return its peer slot.
    const { signal } = pool;
    if (!watchedPools.has(signal)) {
      watchedPools.add(signal);
      signal.addEventListener("abort", () => confirmedOwners.clear(), { once: true });
    }
    const cancel = () => res.destroy();
    signal.addEventListener("abort", cancel, { once: true });
    res.once("close", () => signal.removeEventListener("abort", cancel));
    const hostRoute = path.startsWith(actionPrefix + "live/broadcast/");
    const confirmedOperator = !upload && !preflight && isOperatorPath(path) &&
      isConfirmedOwner(origin, headers.get("authorization") ?? undefined);
    const connect = (target: string, verb: string, fields: string[], expected = answer) => {
      pool.signal.throwIfAborted();
      const upstream = request(p.upstream, {
        path: target, method: verb,
        agent: (hostRoute || confirmedOperator) && pool.hostAgent ? pool.hostAgent : pool.agent,
        signal: pool.signal,
        headers: {
          Host: new URL(p.origin).host, "X-Pirate-Setup-Peer": "external", "Accept-Encoding": "identity",
          Origin: origin, ...Object.fromEntries(fields.map(key => [key, headers.get(key)!])),
        },
      });
      upstream.on("error", () => {
        if (!pool.signal.aborted && (upstream.socket as TLSSocket | null)?.authorizationError) pool.invalidate();
      });
      const done = response(upstream, origin, expected, verb === "GET" && !upload ? res : undefined);
      void done.catch(() => {});
      return { upstream, done };
    };
    function send(reply: Reply) {
      if (reply.status === 401 || reply.status === 403) forgetConfirmedOwner(origin, headers.get("authorization"));
      if (signal.aborted || res.destroyed || res.headersSent) return;
      for (const field of answer.fields) {
        const value = reply.headers[field];
        if (value) res.setHeader(field, value);
      }
      if (upload && temporaryUploadStatus(reply.status)) res.setHeader(restartHeader, "1");
      res.writeHead(reply.status, { "Content-Type": reply.status >= 400 ? "application/json" : answer.type });
      res.end(reply.bytes);
    }
    if (!upload) {
      const check = ["access-control-request-method", "access-control-request-headers"];
      // Part boundaries are consumed here. The application sees one ordinary PUT.
      if (preflight) headers.set(check[1], route.fields.join(", "));
      const { upstream, done } = connect(path, method, preflight ? check : route.fields);
      res.once("close", () => upstream.destroy());
      const resume: Buffer[] | undefined = method === "POST" && liveResume.test(path) ? [] : undefined;
      const palmCheck: Buffer[] | undefined = method === "POST" && songEngagement.test(path) ? [] : undefined;
      if (limit) {
        let size = 0;
        for await (const chunk of req) {
          size += chunk.length;
          if (size > limit) return refuse(413);
          resume?.push(chunk);
          palmCheck?.push(chunk);
          if (!upstream.write(chunk)) await once(upstream, "drain");
        }
      }
      // Settling the previous capture may take 26 s. Leave the control
      // timer in place until the bounded request has gone upstream.
      if (resume && resumeBody(resume)) upstream.once("finish", () => {
        if (!res.destroyed && !res.writableEnded) res.setTimeout(30_000);
      });
      // A palm check may wait up to 15 s for the bridge and 15 s for the
      // verifier (30 s total), matching the page's 35 s answerLimit.
      if (palmCheck && songVerificationBody(palmCheck)) upstream.once("finish", () => {
        if (!res.destroyed && !res.writableEnded) res.setTimeout(35_000);
      });
      upstream.end();
      // Finalizing a progressing playlist can take 60 s. Only the accepted
      // End may wait this long, and only once its whole body is through.
      if (method === "POST" && liveEnd.test(path)) res.setTimeout(75_000);
      const reply = await done;
      if (!preflight) {
        const auth = headers.get("authorization");
        if (reply.status === 401 || reply.status === 403) {
          forgetConfirmedOwner(origin, auth);
        } else if (path === "/api/named/session" && method === "POST") {
          if (reply.status === 200) {
            try {
              const body = JSON.parse(reply.bytes.toString()) as {
                authenticated?: boolean; communityId?: string; sessionActions?: unknown; expiresInMs?: unknown;
              };
              if (body?.authenticated === true && body.communityId === communityId &&
                  Array.isArray(body.sessionActions) && body.sessionActions.includes("owner-moderation")) {
                const ttl = Number(body.expiresInMs);
                noteConfirmedOwner(origin, auth, Number.isFinite(ttl) && ttl > 0 ? ttl : ownerConfirmMs);
              } else {
                forgetConfirmedOwner(origin, auth);
              }
            } catch {
              forgetConfirmedOwner(origin, auth);
            }
          }
        } else if ((path === "/api/named/logout" || path === "/api/named/logout-all") && method === "POST") {
          forgetConfirmedOwner(origin, auth, path === "/api/named/logout-all");
        } else if (isOperatorPath(path) && reply.status === 200) {
          noteConfirmedOwner(origin, auth, ownerConfirmMs);
        }
      }
      if (preflight && reply.status === 204) {
        res.setHeader("Access-Control-Max-Age", "600");
        res.setHeader("Access-Control-Allow-Methods", route.method);
        res.setHeader("Access-Control-Allow-Headers", req.headers["access-control-request-headers"]!);
      }
      return send(reply);
    }

    const part = headers.get(partHeader)?.split(" ");
    const offset = part ? Number(part[1]) : 0, total = part ? Number(part[2]) : limit;
    const length = Number(headers.get("content-length"));
    if (total > limit || offset >= total || (part && (length > partBytes || offset + length > total)))
      return refuse(413);
    const identity = createHash("sha256").update(JSON.stringify([
      origin, path, ...route.fields.map(k => headers.get(k)), part?.[0],
    ])).digest("hex");

    // Check even an exact replay before reading its bytes or serving its receipt.
    const ask = (name: string) => {
      const target = actionPrefix + name;
      const { fields, answer } = memberAction(target, "GET", new Headers({ authorization: headers.get("authorization")! }))!;
      const check = connect(target, "GET", fields, answer);
      res.once("close", () => check.upstream.destroy());
      check.upstream.end();
      return check.done;
    };
    const askLiveOwner = (broadcast: string) => {
      const check = connect(actionPrefix + broadcast + "/owner", "GET", ["authorization"],
        { type: "application/json", fields: ["date", "retry-after"], limit: 1024 * 1024 });
      res.once("close", () => check.upstream.destroy());
      check.upstream.end();
      return check.done;
    };
    // The application answers this only for the wallet that may go live. Any
    // other sender of a Live file competes for the ordinary places.
    const live = headers.has("x-live-capture"), clip = headers.has("x-study-duration-ms"),
      profileSave = path === actionPrefix + "profile/owner",
      peer = headers.get("x-phone-peer") ?? req.socket.remoteAddress ?? "peer";
    const liveBroadcast = live && path.startsWith(actionPrefix)
      ? /^(live\/broadcast\/[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})\/file\/[^/]+$/.exec(path.slice(actionPrefix.length))?.[1]
      : undefined;
    const checkOwner = () => liveBroadcast ? askLiveOwner(liveBroadcast) : ask("profile/owner");
    function ownerInfo(reply: Reply): { accountId: string; running: boolean } {
      const account = JSON.parse(reply.bytes.toString());
      assert(account?.communityId === communityId && typeof account.accountId === "string" && account.accountId);
      return { accountId: account.accountId, running: account.running === true };
    }
    const owner = await checkOwner();
    if (signal.aborted) return;
    if (owner.status !== 200) {
      if (owner.status === 401 || owner.status === 403) forgetConfirmedOwner(origin, headers.get("authorization"));
      if ([401, 403, 409].includes(owner.status)) {
        transfers.get(identity)?.release();
        forget(identity);
      }
      return refuse(owner.status);
    }
    if (res.destroyed) return;
    const { accountId: key, running: host } = ownerInfo(owner);
    let flow = part && transfers.get(identity);
    let free: (() => void) | undefined;
    const end = (status: number) => {
      free?.();
      const socket = req.socket;
      if (!res.headersSent && !res.destroyed) {
        res.once("finish", () => setImmediate(() => socket?.destroy()));
        refuse(status);
      } else {
        socket?.destroy();
      }
    };
    res.once("close", () => {
      free?.();
      if (repeats.get(identity) === end) repeats.delete(identity);
    });
    // A phone that comes again has given up its earlier request.
    function newest() {
      const earlier = repeats.get(identity);
      repeats.set(identity, end);
      if (earlier !== end) earlier?.(503);
    }
    // The first caller may still be waiting for the application.
    if (flow && flow.owner === key && flow.received === flow.total) {
      newest();
      await flow.done.catch(() => {});
      if (signal.aborted || res.headersSent || res.destroyed) return;
      flow = transfers.get(identity);
    }
    const outcome = part && outcomes.get(identity);
    if ((outcome && outcome.owner !== key) || (flow && flow.owner !== key)) {
      flow?.release();
      forget(identity);
      return refuse(409);
    }
    if ((outcome && outcome.total !== total) || (flow && (flow.total !== total || flow.received < offset)))
      return refuse(409);
    const receipt = outcome?.receipt;
    if (outcome && !receipt && offset) {
      // The page lost the temporary refusal as well. It still has the file.
      res.setHeader(restartHeader, "1");
      return refuse(503);
    }
    if (!receipt && !flow && offset) {
      if (!seen.has(identity) && Date.now() - startedAt < times.idleMs) {
        // The server restarted during a multi-part upload. Tell old and new pages
        // to restart this PUT from byte 0 into the same reservation.
        res.setHeader(restartHeader, "1");
        return refuse(503);
      }
      return refuse(409);
    }
    if (flow?.partPending) return refuse(503);
    if (!flow && !receipt) {
      if (live && (!part || !total)) return refuse(400);
      // A Study voice clip is at most 512 KiB (< partBytes) and always fits in
      // one request; never leave a partial clip open after its HTTP request ends.
      if (clip && part && (offset !== 0 || (length && length !== total))) return refuse(400);
      // A new attempt for the same Live file by the same owner supersedes any
      // earlier lingering transfer of that path and frees its place at once.
      const liveKey = live ? JSON.stringify([origin, path, key]) : undefined;
      if (liveKey) {
        for (const earlier of transfers.values()) {
          if (earlier.liveKey === liveKey) earlier.release(503);
        }
      }
      const leave = takePlace(host ? hostPlace : key,
        host ? "host" : clip ? "clip" : profileSave ? "profile" : "ordinary", peer);
      if (!leave) return busy();
      const { upstream, done } = connect(path, method, route.fields);
      // Live checks the whole file size before accepting its media stream.
      if (live) upstream.setHeader("Content-Length", total);
      const expire = () => release(live ? 503 : 409);
      const abort = () => release();
      const deadline = setTimeout(expire, live ? times.liveMs : times.totalMs);
      const idle = setTimeout(expire, times.idleMs);
      let closed = false;
      function release(status = 503) {
        if (closed) return;
        closed = true;
        signal.removeEventListener("abort", abort);
        clearTimeout(deadline);
        clearTimeout(idle);
        if (part) transfers.delete(identity);
        upstream.destroy();
        leave!();
        // A part that still trickles in would keep its buffer without a place.
        // After 503 the page sends it again and gets the kept answer.
        current.stop?.(status);
      }
      flow = { upstream, done, received: 0, lastOffset: 0, owner: key, liveKey, total, hashes: new Map(), partPending: false, idle, fresh: 0, release };
      if (part) {
        forget(identity);
        markSeen(identity);
        transfers.set(identity, flow);
      }
      // Between parts no incoming request owns this transfer. Release
      // account and site capacity synchronously before a pool can reopen.
      signal.addEventListener("abort", abort, { once: true });
      // Some handlers reconcile an already committed reservation before
      // consuming the whole PUT. Save that answer even between parts.
      const current = flow;
      function finish(reply?: Reply) {
        if (reply && (reply.status === 401 || reply.status === 403)) forgetConfirmedOwner(origin, headers.get("authorization"));
        if (!part && reply) current.stop = undefined;
        if (part && !closed && current.received) {
          const { lastOffset, received } = current;
          const receipt = reply && !temporaryUploadStatus(reply.status)
            ? { offset: lastOffset, hash: current.hashes.get(lastOffset)!, received, reply } : undefined;
          current.outcome = remember(identity, { owner: key, total, receipt });
        }
        release();
      }
      void done.then(finish, () => finish());
    }

    // Older callers send a single stream, without the part protocol.
    if (!part) {
      const transfer = flow!;
      transfer.stop = end;
      res.once("close", () => transfer.release());
      const stream = async () => {
        for await (const chunk of req) {
          transfer.received += chunk.length;
          if (transfer.received > limit) return refuse(413);
          progress(transfer, chunk.length);
          if (!transfer.upstream.write(chunk)) await once(transfer.upstream, "drain");
        }
        transfer.stop = undefined;
        transfer.idle.refresh();
        transfer.upstream.end();
        return transfer.done;
      };
      try {
        const reply = await Promise.race([stream(), transfer.done]);
        if (reply) send(reply);
      } finally {
        transfer.stop = undefined;
      }
      return;
    }
    // A dropped request discards just its unfinished part. The upstream PUT
    // stays open until the original deadline or a period without progress.
    // A lost 204 can leave the phone one piece behind the open PUT.
    // Only its last piece can extend idle time, never the total deadline.
    const duplicate = flow && offset < flow.received;
    const repeatBytes = flow && offset === flow.lastOffset ? flow.received - offset : 0;
    const replay = receipt && (offset === receipt.offset || offset === receipt.received) ? outcome : undefined;
    replay?.expiry.refresh();
    // A replay can outlive its owner. After the lookup, only the exact
    // transfer or receipt that supplied the hash may answer or be removed.
    async function confirmReplay(source: Transfer | Outcome) {
      const current = await checkOwner();
      if (signal.aborted || res.destroyed || res.headersSent) return false;
      // The PUT can finish during the lookup. Follow only its own outcome,
      // which must still be current even if the same upload has restarted.
      const selected = "release" in source && source.outcome ? source.outcome : source;
      const live = "release" in selected;
      if ((live ? transfers : outcomes).get(identity) !== selected) {
        refuse(409);
        return false;
      }
      const status = current.status === 200 && ownerInfo(current).accountId !== key ? 409 : current.status;
      if (status === 200) return true;
      if (status === 401 || status === 403) forgetConfirmedOwner(origin, headers.get("authorization"));
      if ([401, 403, 409].includes(status)) {
        if (live) selected.release();
        else forget(identity);
      }
      refuse(status);
      return false;
    }
    if (flow) {
      flow.partPending = true;
      flow.stop = end;
    } else {
      // A piece of a finished upload is read into memory as well. It counts
      // as an ordinary upload, except for the host of a Live.
      newest();
      free = host ? undefined : takePlace(key, clip ? "clip" : profileSave ? "profile" : "ordinary", peer);
      if (!host && !free) return busy();
    }
    // Any piece must keep the pace, whether or not its transfer goes on.
    let fresh = 0;
    const pace = setTimeout(end, times.idleMs, 503);
    const keep = () => { if (replay && outcomes.get(identity) === replay) replay.expiry.refresh(); };
    // An aborted first-part Live upload has acknowledged nothing yet; free its
    // place immediately instead of waiting for liveMs.
    const onLiveAbort = () => {
      if (live && flow && !flow.hashes.size && flow.received < flow.total) flow.release();
    };
    // An interrupted Study clip must not outlive its HTTP request, so the
    // entrance's per-address and site limits keep bounding active clips.
    const onClipAbort = () => {
      if (clip && flow && !res.writableEnded) flow.release();
    };
    if (live && flow) res.once("close", onLiveAbort);
    if (clip && flow) res.once("close", onClipAbort);
    try {
      const buffer = Buffer.allocUnsafe(length || Math.min(partBytes, total - offset));
      let size = 0;
      for await (const chunk of req) {
        if (size + chunk.length > buffer.length) return refuse(413);
        chunk.copy(buffer, size);
        size += chunk.length;
        const repeating = size <= repeatBytes && (!length || length === repeatBytes);
        if (flow && (offset === flow.received || repeating) && transfers.get(identity) === flow) progress(flow, chunk.length);
        fresh += chunk.length;
        if (fresh >= times.idleBytes) {
          fresh = 0;
          pace.refresh();
          keep();
        }
      }
      clearTimeout(pace);
      if (signal.aborted || res.headersSent) return;
      keep();
      if (flow) flow.stop = undefined;
      if (!size || (length && size !== length) || (clip && size !== total)) return refuse(400);
      const bytes = buffer.subarray(0, size);
      const hash = createHash("sha256").update(bytes).digest("hex");
      if (flow && duplicate) {
        if (flow.hashes.get(offset) !== hash) return refuse(409);
        if (!await confirmReplay(flow)) return;
      }
      const latest = outcomes.get(identity);
      if (flow && latest && latest !== flow.outcome) return refuse(409);
      if (latest && (latest.owner !== key || latest.total !== total)) return refuse(409);
      const saved = latest?.receipt;
      if (receipt && saved !== receipt) return refuse(409);
      if (latest && saved) {
        // An early reply can arrive after the last acknowledgement.
        if (!(offset === saved.offset && hash === saved.hash) && !(offset === saved.received && offset < total))
          return refuse(409);
        if (receipt && !await confirmReplay(latest)) return;
        return send(saved.reply);
      }
      if (flow && latest) {
        res.setHeader(restartHeader, "1");
        return refuse(503);
      }
      if (!flow || transfers.get(identity) !== flow) return refuse(409);
      if (duplicate) {
        res.writeHead(204).end();
        return;
      }
      if (flow.hashes.size >= 256) return refuse(413);
      flow.lastOffset = offset;
      flow.hashes.set(offset, hash);
      flow.received += size;
      if (flow.received < total) {
        if (!flow.upstream.write(bytes)) {
          const early = await Promise.race([once(flow.upstream, "drain").then(() => undefined), flow.done]);
          if (signal.aborted) return;
          if (early) return send(early);
        }
        res.writeHead(204).end();
        return;
      }
      // All bytes are here. The application has the whole period to answer.
      flow.idle.refresh();
      flow.upstream.end(bytes);
      const reply = await flow.done;
      if (!res.destroyed) send(reply);
    } finally {
      clearTimeout(pace);
      res.off("close", onLiveAbort);
      res.off("close", onClipAbort);
      if (clip && flow) flow.release();
      if (flow) {
        flow.partPending = false;
        flow.stop = undefined;
      }
    }
  }
  return { serve, isConfirmedOwner, forgetConfirmedOwner, close() {
    for (const flow of transfers.values()) flow.release();
    for (const id of outcomes.keys()) forget(id);
    seen.clear();
    confirmedOwners.clear();
  } };
}
