import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import https, { type RequestOptions } from "node:https";
import { PassThrough } from "node:stream";
import test, { type TestContext } from "node:test";
import { readWeb2CollectorLoaded } from "../deploy/linux/web2-collector-read.ts";
import { web2TargetDigest } from "../deploy/linux/web2-runtime-binding.ts";

const bootId = "b".repeat(64), digest = "c".repeat(64), other = "d".repeat(64);
const expectedLoaded = JSON.stringify({ bootId, digest });
const nonce = "X-Pirate-Loaded-Challenge", key = "X-Pirate-Readback-Key";
const refused = { message: "collector_snapshot_unavailable" };

function fixture() {
  const installationId = "fixture", origin = "https://site.invalid", nativeRuntimeDirectory = "/run/fixture";
  const ca = Buffer.from("synthetic authority");
  const ingress = {
    schema: "pirate.linux-public-ingress/1" as const, origin, upstream: "https://127.0.0.1:9443",
    upstreamServerName: "upstream.invalid", upstreamCaFile: "/fixture/ca",
    upstreamCaSha256: createHash("sha256").update(ca).digest("hex"),
    executable: "/fixture/proxy", executableSha256: other, configurationFile: "/fixture/config",
    dataDirectory: "/fixture/data", httpPort: 80, httpsPort: 443, tls: { kind: "local-fixture-ca" as const },
  };
  const target = {
    installationId, daemonId: "fixture", docker: "/fixture/docker", dockerSha256: other,
    socket: "/fixture/socket", dockerConfig: "/fixture/client", stateRoot: "/fixture/state",
    maintenanceDirectory: "/fixture/maintenance", resourceDirectory: "/fixture/resources",
    outputDirectory: "/fixture/output", cwd: "/fixture", environment: {}, hostWriters: [],
    allowedReadOnlyRoots: [], allowedWritableRoots: [],
    containers: [{ key: "application", name: "fixture", imageId: "fixture", configurationDigest: other,
      ingress: true, user: "1000", argv: [], roles: [], network: "fixture", mounts: [],
      ports: [{ ip: "127.0.0.1", host: 9443, container: 8443 }] }],
  };
  const policy = { installationId, generation: 2, origin, target, ingress, nativeRuntimeDirectory };
  const plan = { installationId, generation: 2, targetDigest: web2TargetDigest(target, ingress, nativeRuntimeDirectory) };
  return { policy, plan, bootId, expectedLoaded, ca, readbackKey: "a".repeat(64) };
}

// Supply only synthetic HTTP events. No listener, files, TLS material or network.
function transport(t: TestContext) {
  const calls: { options: RequestOptions; request: PassThrough; challenge: string }[] = [];
  t.mock.method(https, "request", (options: RequestOptions) => {
    const request = new PassThrough();
    const challenge = (options.headers as Record<string, string>)[nonce];
    calls.push({ options, request, challenge });
    return request;
  });
  return calls;
}

function reply(request: PassThrough, overrides = {}) {
  const response = Object.assign(new PassThrough(), {
    statusCode: 200, complete: true, rawTrailers: [], socket: { authorized: true },
    headersDistinct: { "content-type": ["application/json"], "cache-control": ["no-store"] },
  }, overrides);
  request.emit("response", response);
  return response;
}

test("two independent snapshots send only the private GET and reject replay", async t => {
  const calls = transport(t), input = fixture(), signal = new AbortController().signal;
  const first = readWeb2CollectorLoaded(input, signal), second = readWeb2CollectorLoaded(input, signal);
  assert.equal(calls.length, 2);
  for (const { options, request, challenge } of calls) {
    assert.match(challenge, /^[a-f0-9]{64}$/);
    assert.equal(options.method, "GET");
    assert.equal(options.path, "/_operator/readback/startup/loaded");
    assert.equal(options.hostname, "127.0.0.1");
    assert.equal(options.port, 9443);
    assert.equal(options.servername, "upstream.invalid");
    assert.equal(options.rejectUnauthorized, true);
    assert.equal(options.agent, false);
    assert.deepEqual(options.ca, input.ca);
    assert.deepEqual(options.headers, { Host: "site.invalid", [key]: input.readbackKey, [nonce]: challenge });
    assert.equal(request.readableLength, 0);
  }
  assert.notEqual(calls[0].challenge, calls[1].challenge);
  const text = JSON.stringify({ challenge: calls[0].challenge, bootId, digest });
  const response = reply(calls[0].request);
  response.write(text.slice(0, 11));
  response.end(text.slice(11));
  reply(calls[1].request).end(text);
  const [snapshot] = await Promise.all([first, assert.rejects(second, refused)]);
  assert.deepEqual(snapshot, { bootId, digest });
  assert.equal(calls.length, 2);
});

test("bad host inputs fail before sending anything, even with a consistent target hash", async t => {
  const calls = transport(t);
  const changes: ((input: ReturnType<typeof fixture>) => void)[] = [
    x => x.ca.fill(0), x => x.readbackKey = other.toUpperCase(), x => x.bootId = other,
    x => x.expectedLoaded += " ", x => x.expectedLoaded = JSON.stringify({ bootId, digest: "short" }),
    x => x.plan.generation++, x => x.plan.installationId = "elsewhere", x => x.plan.targetDigest = other,
    x => x.policy.ingress.upstreamServerName = "other.invalid", x => x.policy.ingress.upstream = "https://127.0.0.1:9444",
    ...["https://outside.invalid:9443", "https://127.0.0.1:0", "https://127.0.0.1:9444"].map(upstream =>
      (x: ReturnType<typeof fixture>) => {
        const { target, ingress, nativeRuntimeDirectory } = x.policy;
        ingress.upstream = upstream;
        x.plan.targetDigest = web2TargetDigest(target, ingress, nativeRuntimeDirectory);
      }),
  ];
  for (const change of changes) {
    const input = fixture();
    change(input);
    await assert.rejects(readWeb2CollectorLoaded(input, new AbortController().signal), refused);
  }
  await assert.rejects(readWeb2CollectorLoaded(fixture(), AbortSignal.abort(Error("private"))), refused);
  assert.equal(calls.length, 0);
});

test("wrong observations, ambiguous framing, redirects and partial responses fail closed", async t => {
  const calls = transport(t);
  const headers = { "content-type": ["application/json"], "cache-control": ["no-store"] };
  async function rejectReply(overrides: object, body = (s: string) => s) {
    const index = calls.length;
    const result = readWeb2CollectorLoaded(fixture(), new AbortController().signal);
    const { request, challenge } = calls[index];
    const response = reply(request, overrides);
    if (!response.destroyed) response.end(body(JSON.stringify({ challenge, bootId, digest })));
    await assert.rejects(result, refused);
    assert.equal(request.destroyed, true);
    assert.equal(calls.length, index + 1);
  }
  for (const overrides of [
    { headersDistinct: {} }, { statusCode: 302 }, { complete: false },
    { socket: { authorized: false } }, { rawTrailers: ["extra", "value"] },
    ...[{ location: ["/elsewhere"] }, { "cache-control": ["public"] }, { "cache-control": ["no-store", "public"] },
      { "content-encoding": ["gzip"] }, { "transfer-encoding": ["gzip, chunked"] }, { age: ["1"] },
      { "content-type": ["application/json", "application/json"] }, { "content-length": ["1"] }]
      .map(change => ({ headersDistinct: { ...headers, ...change } })),
  ]) await rejectReply(overrides);
  for (const change of [(s: string) => s.slice(1), (s: string) => s + " ", (s: string) => s.replace(bootId, other),
    (s: string) => s.replace(digest, other), (s: string) => s.replace("{", '{"digest":"' + digest + '",')])
    await rejectReply({}, change);
});

test("cancellation, total deadline, overflow and transport failure stop the one request", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const calls = transport(t);
  for (const kind of ["cancel", "delay", "overflow", "error", "upgrade", "close"]) {
    const index = calls.length, controller = new AbortController();
    const result = readWeb2CollectorLoaded(fixture(), controller.signal);
    const { request } = calls[index];
    if (kind === "cancel") controller.abort(Error("private"));
    if (kind === "delay") {
      t.mock.timers.tick(4900);
      reply(request).write("{");
      t.mock.timers.tick(101);
    }
    if (kind === "overflow") reply(request).write(Buffer.alloc(4096));
    if (kind === "error") request.emit("error", Error("private"));
    if (kind === "upgrade") {
      const socket = new PassThrough();
      request.emit("upgrade", {}, socket);
      assert.equal(socket.destroyed, true);
    }
    if (kind === "close") reply(request).destroy();
    await assert.rejects(result, refused);
    assert.equal(request.destroyed, true);
    assert.equal(calls.length, index + 1);
  }
});
