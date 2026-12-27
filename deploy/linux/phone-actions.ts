import assert from "node:assert/strict";
import { once } from "node:events";
import type { ClientRequest, IncomingMessage, ServerResponse } from "node:http";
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
  receiving: boolean;
  idle: NodeJS.Timeout;
  release: () => void;
}

export function phoneActions(p: PublicIngress, ca: Buffer, communityId: string,
  times: ActionTimes = { idleMs: 90000, totalMs: 3600000, controlMs: 25000 }) {
  const accounts = new Map<string, number>(), transfers = new Map<string, Transfer>();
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
    const connect = (target: string, verb: string, fields: string[]) => {
      const upstream = request(p.upstream, {
        ca, servername: p.upstreamServerName, path: target, method: verb, agent: false,
        headers: {
          Host: new URL(p.origin).host, "X-Pirate-Setup-Peer": "external", "Accept-Encoding": "identity",
          Origin: origin, ...Object.fromEntries(fields.map(key => [key, headers.get(key)!])),
        },
      });
      upstream.on("error", () => {});
      const done = response(upstream, origin);
      void done.catch(() => {});
      return { upstream, done };
    };
    function send(reply: Reply) {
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
        res.setHeader("Access-Control-Allow-Methods", route.method);
        res.setHeader("Access-Control-Allow-Headers", req.headers["access-control-request-headers"]!);
      }
      return send(reply);
    }

    // Check the exact session before touching bytes, including each continuation.
    const check = connect(actionPrefix + "profile/owner", "GET", ["authorization"]);
    res.once("close", () => check.upstream.destroy());
    check.upstream.end();
    const owner = await check.done;
    if (owner.status !== 200) return refuse(owner.status);
    if (res.destroyed) return;
    const account = JSON.parse(owner.bytes.toString());
    assert(account.communityId === communityId && typeof account.accountId === "string" && account.accountId);
    const key = account.accountId;
    const part = headers.get(partHeader)?.split(" ");
    const offset = part ? Number(part[1]) : 0, total = part ? Number(part[2]) : limit;
    if (total > limit || offset >= total) return refuse(413);
    const identity = JSON.stringify([origin, path, key, ...route.fields.map(k => headers.get(k)), part?.[0], total]);
    let flow = part && transfers.get(identity);
    if (!offset) {
      if (flow) return refuse(409);
      const count = accounts.get(key) ?? 0;
      if (count >= 2 || active >= 4) {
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
        clearTimeout(deadline);
        clearTimeout(idle);
        if (part) transfers.delete(identity);
        upstream.destroy();
        active--;
        const remaining = accounts.get(key)! - 1;
        if (remaining) accounts.set(key, remaining);
        else accounts.delete(key);
      }
      flow = { upstream, done, received: 0, receiving: false, idle, release };
      if (part) transfers.set(identity, flow);
      void done.then(release, release);
    }
    if (!flow || flow.receiving || flow.received !== offset) return refuse(409);
    const transfer = flow;
    transfer.receiving = true;
    const disconnect = () => transfer.release();
    res.once("close", disconnect);
    const write = async () => {
      for await (const chunk of req) {
        transfer.received += chunk.length;
        if (transfer.received > total || (part && transfer.received - offset > partBytes)) {
          refuse(413);
          return;
        }
        transfer.idle.refresh();
        if (!transfer.upstream.write(chunk)) await once(transfer.upstream, "drain");
      }
      if (part && transfer.received < total) {
        if (transfer.received === offset) return refuse(400);
        transfer.receiving = false;
        res.off("close", disconnect);
        res.writeHead(204).end();
        return;
      }
      transfer.upstream.end();
      return transfer.done;
    };
    const reply = await Promise.race([write(), transfer.done]);
    if (reply) send(reply);
  }
  return { serve, close() { for (const flow of transfers.values()) flow.release(); } };
}
