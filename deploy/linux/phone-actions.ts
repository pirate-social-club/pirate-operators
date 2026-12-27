import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { once } from "node:events";
import type { ClientRequest, IncomingMessage, ServerResponse } from "node:http";
import type { TLSSocket } from "node:tls";
import type { applicationPools } from "./phone-entrance.ts";
import { request } from "node:https";
import { actionPrefix, memberAction, partHeader, partBytes } from "../../packages/community/member-actions.ts";
import type { PublicIngress } from "./public-ingress.ts";

export interface ActionTimes {
  idleMs: number;
  totalMs: number;
  controlMs: number;
}

async function response(upstream: ClientRequest, origin: string) {
  const [reply] = await once(upstream, "response") as [IncomingMessage];
  try {
    const h = reply.headers, status = reply.statusCode!;
    assert(h["access-control-allow-origin"] === origin && !h.location && !h["content-encoding"] &&
      (status < 300 || status >= 400));
    assert(status === 204 || h["content-type"]?.split(";")[0] === "application/json");
    let length = 0;
    const chunks: Buffer[] = [];
    for await (const chunk of reply) {
      length += chunk.length;
      assert(length <= 1024 * 1024);
      chunks.push(chunk);
    }
    return { status, bytes: Buffer.concat(chunks), headers: h };
  } finally { reply.destroy(); }
}

type Reply = Awaited<ReturnType<typeof response>>;
interface Transfer {
  upstream: ClientRequest;
  done: Promise<Reply>;
  received: number;
  partPending: boolean;
  owner: string;
  total: number;
  hashes: Map<number, string>;
  idle: NodeJS.Timeout;
  release: () => void;
}

export function phoneActions(p: PublicIngress, pools: Awaited<ReturnType<typeof applicationPools>>, communityId: string,
  times: ActionTimes = { idleMs: 90000, totalMs: 3600000, controlMs: 25000 }) {
  const accounts = new Map<string, number>(), transfers = new Map<string, Transfer>();
  // A lost final response can be read again for one idle period. Never
  // retain file bytes, a live request or the bearer in this cache.
  const receipts = new Map<string, {
    owner: string; total: number; offset: number; hash: string; reply: Reply; until: number;
  }>();
  // The 25 MiB fixture added 64 MiB RSS. Budget 256 MiB per slot
  // including the larger video handler and allocator headroom. Eight
  // simultaneous uploads can use two of the site's eight GiB.
  const siteLimit = 8;
  let active = 0;
  async function serve(req: IncomingMessage, res: ServerResponse, fileSocket: boolean) {
    const path = req.url!, method = req.method!, headers = new Headers();
    for (let i = 0; i < req.rawHeaders.length; i += 2) headers.append(req.rawHeaders[i], req.rawHeaders[i + 1]);
    const origin = headers.get("origin"), route = memberAction(path, method, headers, true);
    function refuse(status: number, error = "member_request_refused") {
      res.writeHead(status, { "Content-Type": "application/json", "Cache-Control": "no-store", Connection: "close" });
      res.end(JSON.stringify({ error }));
    }
    if (!route || !origin || !p.phone!.origins.includes(origin) ||
        (headers.has("sec-fetch-mode") && headers.get("sec-fetch-mode") !== "cors") ||
        (headers.has("sec-fetch-dest") && headers.get("sec-fetch-dest") !== "empty")) return refuse(403);
    const preflight = method === "OPTIONS", upload = !preflight && route.upload;
    if (upload !== fileSocket) return refuse(403);
    const limit = preflight ? 0 : route.limit;
    if ((!limit && headers.has("transfer-encoding")) || Number(headers.get("content-length")) > limit) return refuse(413);
    res.setTimeout(upload ? times.idleMs : times.controlMs, () => res.destroy());
    res.setHeader("Access-Control-Allow-Origin", origin);
    res.setHeader("Access-Control-Expose-Headers", "Date, Retry-After");
    res.setHeader("Vary", "Origin, Access-Control-Request-Method, Access-Control-Request-Headers");
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("X-Content-Type-Options", "nosniff");
    const pool = await pools.get();
    if (res.destroyed) return;
    if (!pool || pool.signal.aborted) return refuse(503);
    // Waiting for a phone body (including a receipt replay) may have no
    // upstream request left to abort. End that wait and return its peer slot.
    const { signal } = pool;
    const cancel = () => res.destroy();
    signal.addEventListener("abort", cancel, { once: true });
    res.once("close", () => signal.removeEventListener("abort", cancel));
    const connect = (target: string, verb: string, fields: string[]) => {
      pool.signal.throwIfAborted();
      const upstream = request(p.upstream, {
        path: target, method: verb, agent: pool.agent, signal: pool.signal,
        headers: {
          Host: new URL(p.origin).host, "X-Pirate-Setup-Peer": "external", "Accept-Encoding": "identity",
          Origin: origin, ...Object.fromEntries(fields.map(key => [key, headers.get(key)!])),
        },
      });
      upstream.on("error", () => {
        if (!pool.signal.aborted && (upstream.socket as TLSSocket | null)?.authorizationError) pool.invalidate();
      });
      const done = response(upstream, origin);
      void done.catch(() => {});
      return { upstream, done };
    };
    function send(reply: Reply) {
      if (signal.aborted || res.destroyed) return;
      if (reply.headers.date) res.setHeader("Date", reply.headers.date);
      if (reply.headers["retry-after"]) res.setHeader("Retry-After", reply.headers["retry-after"]);
      res.writeHead(reply.status, { "Content-Type": "application/json" });
      res.end(reply.bytes);
    }
    if (!upload) {
      const check = ["access-control-request-method", "access-control-request-headers"];
      // Part boundaries are consumed here. The application sees one ordinary PUT.
      if (preflight) headers.set(check[1], route.fields.join(", "));
      const { upstream, done } = connect(path, method, preflight ? check : route.fields);
      res.once("close", () => upstream.destroy());
      if (limit) {
        let size = 0;
        for await (const chunk of req) {
          size += chunk.length;
          if (size > limit) return refuse(413);
          if (!upstream.write(chunk)) await once(upstream, "drain");
        }
      }
      upstream.end();
      const reply = await done;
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
    const check = connect(actionPrefix + "profile/owner", "GET", ["authorization"]);
    res.once("close", () => check.upstream.destroy());
    check.upstream.end();
    const owner = await check.done;
    if (signal.aborted) return;
    if (owner.status !== 200) {
      if ([401, 403, 409].includes(owner.status)) {
        transfers.get(identity)?.release();
        receipts.delete(identity);
      }
      return refuse(owner.status);
    }
    if (res.destroyed) return;
    const account = JSON.parse(owner.bytes.toString());
    assert(account.communityId === communityId && typeof account.accountId === "string" && account.accountId);
    const key: string = account.accountId;
    for (const [id, entry] of receipts) if (entry.until <= Date.now()) receipts.delete(id);
    let flow = part && transfers.get(identity);
    // A retry can overtake the original final response. Wait until it has
    // been recorded, then compare the retry just like any other replay.
    if (flow && flow.owner === key && flow.received === flow.total) {
      await flow.done;
      if (signal.aborted) return;
      if (!receipts.has(identity)) return refuse(409);
      flow = undefined;
    }
    const receipt = part && receipts.get(identity);
    if ((receipt && receipt.owner !== key) || (flow && flow.owner !== key)) {
      flow?.release();
      receipts.delete(identity);
      return refuse(409);
    }
    if ((receipt && (receipt.total !== total || receipt.offset !== offset)) ||
        (flow && (flow.total !== total || flow.received < offset)) ||
        (!receipt && !flow && offset)) return refuse(409);
    if (flow?.partPending) return refuse(503);
    if (!flow && !receipt) {
      const count = accounts.get(key) ?? 0;
      if (count >= 2 || active >= siteLimit) {
        res.setHeader("Retry-After", "2");
        return refuse(429, "member_upload_busy");
      }
      const { upstream, done } = connect(path, method, route.fields);
      accounts.set(key, count + 1);
      active++;
      const deadline = setTimeout(release, times.totalMs);
      const idle = setTimeout(release, times.idleMs);
      let closed = false;
      function release() {
        if (closed) return;
        closed = true;
        signal.removeEventListener("abort", release);
        clearTimeout(deadline);
        clearTimeout(idle);
        if (part) transfers.delete(identity);
        upstream.destroy();
        active--;
        const remaining = accounts.get(key)! - 1;
        if (remaining) accounts.set(key, remaining);
        else accounts.delete(key);
      }
      flow = { upstream, done, received: 0, owner: key, total, hashes: new Map(), partPending: false, idle, release };
      if (part) transfers.set(identity, flow);
      // Between parts no incoming request owns this transfer. Release
      // account and site capacity synchronously before a pool can reopen.
      signal.addEventListener("abort", release, { once: true });
      void done.then(release, release);
    }

    // Older callers send a single stream, without the part protocol.
    if (!part) {
      const transfer = flow!;
      res.once("close", transfer.release);
      const stream = async () => {
        for await (const chunk of req) {
          transfer.received += chunk.length;
          if (transfer.received > limit) return refuse(413);
          transfer.idle.refresh();
          if (!transfer.upstream.write(chunk)) await once(transfer.upstream, "drain");
        }
        transfer.upstream.end();
        return transfer.done;
      };
      const reply = await Promise.race([stream(), transfer.done]);
      if (reply) send(reply);
      return;
    }
    // A dropped request discards just its unfinished part. The upstream PUT
    // stays open until the original deadline or a period without progress.
    if (flow) flow.partPending = true;
    try {
      const buffer = Buffer.allocUnsafe(length || Math.min(partBytes, total - offset));
      let size = 0;
      for await (const chunk of req) {
        if (size + chunk.length > buffer.length) return refuse(413);
        chunk.copy(buffer, size);
        size += chunk.length;
        if (flow && offset === flow.received && transfers.get(identity) === flow) flow.idle.refresh();
      }
      if (signal.aborted) return;
      if (!size || (length && size !== length)) return refuse(400);
      const bytes = buffer.subarray(0, size);
      const hash = createHash("sha256").update(bytes).digest("hex");
      if (receipt) return hash === receipt.hash ? send(receipt.reply) : refuse(409);
      if (!flow || transfers.get(identity) !== flow) return refuse(409);
      if (offset < flow.received) {
        if (flow.hashes.get(offset) !== hash) return refuse(409);
        res.writeHead(204).end();
        return;
      }
      if (flow.hashes.size >= 256) return refuse(413);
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
      flow.upstream.end(bytes);
      const reply = await flow.done;
      if (receipts.size >= 128) receipts.delete(receipts.keys().next().value!);
      receipts.set(identity, { owner: key, total, offset, hash, reply, until: Date.now() + times.idleMs });
      if (!res.destroyed) send(reply);
    } finally {
      if (flow) flow.partPending = false;
    }
  }
  return { serve, close() {
    for (const flow of transfers.values()) flow.release();
    receipts.clear();
  } };
}
