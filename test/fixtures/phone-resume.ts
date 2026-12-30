import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { open, readdir } from "node:fs/promises";
import { request } from "node:https";
import { connect } from "node:net";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { checkServerIdentity } from "node:tls";
import type { ingressFixture } from "./linux-web2-installation.ts";
import type { MemberControls } from "./phone-pool.ts";

export async function phoneResume(f: Awaited<ReturnType<typeof ingressFixture>>, ca: Buffer,
  ip: string, page: string, members: MemberControls) {
  const id = randomUUID(), revision = 7, body = JSON.stringify({ revision });
  const prefix = "/api/named/actions/", host = prefix + "live/broadcast/" + id;
  const resume = host + "/resume", beat = host + "/heartbeat";
  const job = prefix + "jobs/publication%3A" + id + "/resume";
  const engagement = prefix + "posts/0x" + "a".repeat(64) + "/engagement";
  const authorization = "Bearer " + "a".repeat(64);
  const fields = { authorization, "content-type": "application/json", "x-live-capture": randomUUID() };
  function send(path: string, data = body, headers: Record<string, string> = fields, method = "POST",
    signal = AbortSignal.timeout(39000), hold = 0) {
    return new Promise<Response>((resolve, reject) => {
      const client = request({ host: "127.0.0.1", ca, servername: "", agent: false, path, method, signal,
        checkServerIdentity: (_, peer) => checkServerIdentity(ip, peer),
        headers: { Host: ip, Origin: page, ...headers, "Content-Length": Buffer.byteLength(data) },
      }, res => {
        let text = "";
        res.on("data", chunk => { text += chunk; });
        res.once("error", reject);
        res.once("end", () => {
          if (res.statusCode === 200) assert.equal(res.headers["access-control-allow-origin"], page);
          resolve(new Response(text || null, { status: res.statusCode }));
        });
      }).once("error", reject);
      if (!hold) client.end(data);
      else {
        client.write(data.slice(0, 1));
        const timer = setTimeout(() => client.end(data.slice(1)), hold);
        client.once("close", () => clearTimeout(timer));
      }
    });
  }

  const before = f.requests();
  for (const path of [resume + "/", resume + "?extra", resume + "d", resume.replace(id, "bad")])
    assert.equal((await send(path)).status, 403);
  assert.equal((await send(resume, "", fields, "GET")).status, 403);
  assert.equal((await send(resume, body, { ...fields, "x-live-capture": "bad" })).status, 403);
  assert.equal((await send(resume, "x".repeat(65537))).status, 413);

  // Caddy may send a body only after its headers were refused. Take its place
  // on the private socket and fix that order. The refusal must not wait for the
  // body, and the connection must still accept it and the request after it.
  const folder = (await readdir(f.lease.directory)).find(name => name.startsWith(".primary-"));
  assert(folder);
  const dir = await open(join(f.lease.directory, folder), "r");
  const proxy = connect("/proc/self/fd/" + dir.fd + "/phone.sock");
  try {
    let answers = "";
    proxy.on("error", () => {});
    proxy.on("data", chunk => { answers += chunk; });
    const refused = async (count: number) => {
      const seen = () => answers.split("HTTP/1.1 403 ").length - 1;
      for (let i = 0; i < 100 && seen() < count; i++) await delay(20);
      assert.equal(seen(), count, "refusal closed the connection before the body");
    };
    const head = ["POST " + resume + " HTTP/1.1", "Host: " + ip, "Origin: " + page, "X-Phone-Peer: 192.0.2.9",
      "Authorization: " + authorization, "Content-Type: application/json", "X-Live-Capture: bad",
      "Content-Length: " + Buffer.byteLength(body), "", ""].join("\r\n");
    proxy.write(head);
    await refused(1);
    proxy.write(body + head);
    await refused(2);
  } finally {
    proxy.destroy();
    await dir.close();
  }
  assert.equal(f.requests(), before);

  // A partial POST must still hit the proxy's five-second read limit.
  f.setApplicationHandler((req, res) => {
    req.on("error", () => {});
    req.on("end", () => res.end("{}"));
    req.resume();
  });
  const start = performance.now();
  const refusal = (error: NodeJS.ErrnoException) => {
    assert.equal(error.code, "ECONNRESET");
    return 0;
  };
  const status = (response: Response) => response.status;
  assert.notEqual(await send(resume, body, fields, "POST", undefined, 9000).then(status, refusal), 200);
  const slowMs = Math.round(performance.now() - start);
  assert.ok(slowMs >= 4500 && slowMs < 8000, "slow body took " + slowMs);

  for (const cause of ["disconnect", "revocation"]) {
    const accepted = Promise.withResolvers<void>(), closed = Promise.withResolvers<void>();
    f.setApplicationHandler((req, res) => {
      req.resume();
      req.once("end", accepted.resolve);
      res.once("close", closed.resolve);
    });
    const controller = new AbortController();
    const pending = send(resume, body, fields, "POST", controller.signal).then(status, error =>
      controller.signal.aborted ? 0 : refusal(error));
    await accepted.promise;
    if (cause === "disconnect") controller.abort();
    else members.closeMembers();
    assert.notEqual(await pending, 200);
    await closed.promise;
    if (cause === "revocation") {
      assert.equal((await send(resume)).status, 503);
      members.openMembers!();
    }
  }

  const stuck = randomUUID(), closed: Record<string, number> = {};
  const captures = new Set<string>();
  let attempts = 0, admissions = 0, beats = 0;
  f.setApplicationHandler(async (req, res) => {
    const capture = req.headers["x-live-capture"];
    let text = "";
    for await (const chunk of req) text += chunk;
    if (req.url === engagement && req.method === "POST") {
      const parsed = JSON.parse(text);
      if (parsed.verification === "open" || parsed.verification === "poll") {
        await delay(27000);
        res.writeHead(200, { "Content-Type": "application/json", "Access-Control-Allow-Origin": page });
        return void res.end(JSON.stringify({ state: parsed.verification === "open" ? "pending" : "complete" }));
      }
      const at = performance.now();
      res.once("close", () => { closed.engagement = Math.round(performance.now() - at); });
      return;
    }
    const control = req.method === "OPTIONS" ? "preflight" : req.url === job ? "publication" :
      capture === stuck ? "stuck" : capture === fields["x-live-capture"] ?
        (req.url === beat ? "heartbeat" : "malformed") : undefined;
    if (control) {
      const at = performance.now();
      res.once("close", () => { closed[control] = Math.round(performance.now() - at); });
      return;
    }
    assert.equal(req.method, "POST");
    assert.equal(req.headers.authorization, authorization);
    assert.equal(req.headers.origin, page);
    assert.equal(typeof capture, "string");
    res.writeHead(200, { "Content-Type": "application/json", "Access-Control-Allow-Origin": page });
    if (req.url === beat) {
      assert(captures.has(String(capture)));
      assert.deepEqual(JSON.parse(text), { failed: false });
      beats++;
      return void res.end("{}");
    }
    assert.equal(req.url, resume);
    assert.equal(text, body);
    attempts++;
    captures.add(String(capture));
    await delay(26000);
    admissions++;
    res.end(JSON.stringify({ broadcast: { id, state: "live", interrupted: false } }));
  });

  // Use the page's actual deadline, retry policy and capture through a fixture
  // transport that supplies the named session and trusts only the test issuer.
  const { liveClient } = await import(new URL("../../apps/web/src/media/live-client.ts", import.meta.url).href);
  const client = liveClient(() => "fixture", async (path: string, init: RequestInit) => {
    const headers = new Headers(init.headers);
    headers.delete("x-csrf-token");
    headers.set("authorization", authorization);
    return send(prefix + path.slice(5), String(init.body), Object.fromEntries(headers), init.method,
      init.signal!, path.endsWith("/resume") ? 1000 : 0);
  });
  const started = performance.now();
  const late = async () => {
    try {
      const result = await client.resume({ id, revision, title: "Live", interrupted: true });
      const elapsed = Math.round(performance.now() - started);
      assert.equal(result.id, id);
      assert.equal(result.interrupted, false);
      await client.heartbeat(id, false);
      return { state: result.state, elapsed };
    } catch (error) {
      return { state: String(error), elapsed: Math.round(performance.now() - started) };
    }
  };
  const engagementFields = { authorization, "content-type": "application/json" };
  const [answer, palmOpen, palmPoll] = await Promise.all([
    late(),
    send(engagement, JSON.stringify({ kind: "comment", body: "hi", verification: "open" }), engagementFields),
    send(engagement, JSON.stringify({ kind: "comment", body: "hi", verification: "poll" }), engagementFields),
    ...[
      send(resume, body, { ...fields, "x-live-capture": stuck }),
      send(beat, '{"failed":false}'), send(job, "{}", engagementFields),
      send(engagement, JSON.stringify({ kind: "comment", body: "hi" }), engagementFields),
      send(resume, '{"revision":"bad"}'),
      send(resume, "", { "Access-Control-Request-Method": "POST",
        "Access-Control-Request-Headers": "authorization,content-type,x-live-capture" }, "OPTIONS"),
    ].map(async pending => assert.notEqual(await pending.then(status, refusal), 200)),
  ]);
  assert.equal(palmOpen.status, 200);
  assert.deepEqual(await palmOpen.json(), { state: "pending" });
  assert.equal(palmPoll.status, 200);
  assert.deepEqual(await palmPoll.json(), { state: "complete" });
  // Observe upstream release even if the outer proxy lost its socket first.
  for (let i = 0; i < 100 && (Object.keys(closed).length < 6 || !admissions); i++) await delay(50);
  assert.deepEqual(Object.keys(closed).sort(), ["engagement", "heartbeat", "malformed", "preflight", "publication", "stuck"]);
  return { ...answer, attempts, captures: captures.size, admissions, beats, slowMs, closed };
}
