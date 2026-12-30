import assert from "node:assert/strict";
import test from "node:test";

const gateway = (await import(new URL("../deploy/linux/full-gateway.worker.mjs", import.meta.url).href)).default;
const origin = "https://site.invalid", path = "/_operator/readback/startup/loaded";
const key = "a".repeat(64), bootId = "b".repeat(64), digest = "c".repeat(64);
const challenge = "d".repeat(64), next = "e".repeat(64);
const auth = "X-Pirate-Readback-Key", nonce = "X-Pirate-Loaded-Challenge";
const headers = { [auth]: key, [nonce]: challenge };
const ready = "http://private/ready", loaded = "http://private/loaded";
const proof = JSON.stringify({ bootId, digest });
const json = { "content-type": "application/json", "cache-control": "no-store" };

function fixture(answer: () => Response = () => new Response(proof, { headers: json }),
  initialized: () => Response = () => Response.json({ initialized: true, bootId, queue: { backlogCount: 1 } })) {
  const calls: Request[] = [];
  const application = new Response("application"), observer = new Response("observer");
  const env = {
    READBACK_KEY: key,
    STARTUP: { fetch(input: RequestInfo | URL, init?: RequestInit) {
      const request = new Request(input, init);
      calls.push(request);
      if (request.url === ready) return initialized();
      if (request.url === loaded) return answer();
      throw Error("unexpected startup request");
    } },
    APPLICATION: { fetch(request: Request) { calls.push(request); return application; } },
    OBSERVER: { fetch(request: Request) { calls.push(request); return observer; } },
  };
  return { calls, application, observer,
    read: (request = new Request(origin + path, { headers })): Promise<Response> => gateway.fetch(request, env) };
}

test("each authenticated challenge gets only its own fresh startup observation", async () => {
  const f = fixture(() => new Response(proof, { headers: { ...json, "x-internal": "private" } }));
  const replies = await Promise.all([challenge, next].map(value =>
    f.read(new Request(origin + path, { headers: { ...headers, [nonce]: value } }))));
  for (const [i, reply] of replies.entries()) {
    assert.equal(reply.status, 200);
    assert.equal(reply.headers.get("cache-control"), "no-store");
    assert.equal(reply.headers.get("content-type"), "application/json");
    assert.equal(reply.headers.get("x-internal"), null);
    assert.equal(await reply.text(), JSON.stringify({ challenge: [challenge, next][i], bootId, digest }));
  }
  assert.deepEqual(f.calls.map(r => r.url), [ready, ready, loaded, loaded]);
  for (const call of f.calls) {
    assert.equal(call.method, "GET");
    assert.equal(call.body, null);
    assert.deepEqual(Array.from(call.headers.keys()), []);
    if (call.url === loaded) assert.equal(call.redirect, "manual");
  }
});

test("readiness, ordinary operator readbacks and public application dispatch stay separate", async () => {
  const closed = fixture(undefined, () => new Response(null, { status: 503 }));
  assert.equal((await closed.read()).status, 503);
  assert.deepEqual(closed.calls.map(r => r.url), [ready]);
  for (const route of ["/_operator/readback/application", "/loaded", "/.well-known/pirate-community.json?nonce=x"]) {
    const f = fixture(), request = new Request(origin + route, { headers });
    assert.equal(await f.read(request), route.startsWith("/_operator/") ? f.observer : f.application);
    assert.equal(f.calls.length, 2);
    assert.equal(f.calls[0]!.url, ready);
    assert.equal(f.calls[1], request);
  }
});

test("only a dedicated bodyless request with the readback key and one challenge can read loaded state", async () => {
  const invalid: Record<string, string>[] = [
    { [nonce]: challenge }, { ...headers, [auth]: next }, { [auth]: key },
    { ...headers, [nonce]: challenge.toUpperCase() }, { ...headers, [nonce]: challenge.slice(1) },
    { ...headers, [nonce]: challenge + ", " + next }, { ...headers, "X-Boot-Id": bootId },
    { ...headers, "X-Pirate-Setup-Peer": "loopback" },
  ];
  for (const request of [
    ...invalid.map(h => new Request(origin + path, { headers: h })),
    new Request(origin + path + "?operation=initialize", { headers }),
    new Request(origin + path + "?", { headers }),
    new Request(origin + path, { headers, method: "HEAD" }),
    new Request(origin + path, { headers, method: "POST", body: "/collector" }),
    new Request("http://site.invalid" + path, { headers }),
  ]) {
    const f = fixture(), response = await f.read(request);
    assert.equal(response.status, 404);
    assert.equal(await response.text(), "");
    assert.deepEqual(f.calls.map(r => r.url), [ready]);
  }
});

test("no startup errors, stale boots, noncanonical or oversized bytes escape", async () => {
  for (const answer of [
    () => { throw Error("private"); },
    () => new Response(null, { status: 404 }),
    () => new Response(proof, { status: 206, headers: json }),
    () => Response.redirect("http://private/initialize"),
    () => new Response(proof),
    ...["", "{}", proof + " ", proof.replace(bootId, next), proof.replace(digest, next.toUpperCase()),
      proof.replace(digest, digest.slice(1)), JSON.stringify({ digest, bootId }),
      proof.replace("{", '{"bootId":"' + next + '",'), proof.slice(0, -1) + ',"raw":true}']
      .map(body => () => new Response(body, { headers: json })),
  ]) {
    const f = fixture(answer), response = await f.read();
    assert.equal(response.status, 503);
    assert.equal(await response.text(), "");
    assert.deepEqual(f.calls.map(r => r.url), [ready, loaded]);
  }
  let cancelled = false;
  const large = fixture(() => new Response(new ReadableStream({
    start(controller) { controller.enqueue(new Uint8Array(4096)); },
    cancel() { cancelled = true; },
  }), { headers: json }));
  assert.equal((await large.read()).status, 503);
  assert.equal(cancelled, true);
  const stale = fixture(undefined, () => Response.json({ bootId, initialized: false }));
  assert.equal((await stale.read()).status, 503);
  assert.deepEqual(stale.calls.map(r => r.url), [ready]);
});
