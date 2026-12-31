// The packaged application in the server's own workerd, with the configuration
// that the launcher writes. Three services of that configuration lead into this
// test instead: the database, the files and the network behind the egress
// Worker. So the song's other half works on the same rows, without internet.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { createReadStream } from "node:fs";
import { cp, mkdir, readFile, realpath, stat, symlink, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { Readable } from "node:stream";
import { build, type BuildOptions } from "esbuild";
import { Miniflare } from "miniflare";
import type { NativeGraph } from "../../deploy/linux/full-native-config.ts";
import { initializeWeb2Socket } from "../../deploy/linux/web2-initialize.ts";
import { checkCollectorLoaded, expectedCollectorLoaded, renderWeb2Boot } from "../../deploy/linux/web2-launch.ts";
import type { collectorSongService, Song } from "./web2-collector-song-service.ts";

type Application = NonNullable<NonNullable<Parameters<typeof collectorSongService>[1]>["application"]>;
const pins = JSON.parse(await readFile("deploy/linux/backend-pins.json", "utf8")) as {
  nativeWorkerd: { version: string; sha256: string; bytes: number };
  modules: Record<string, { path: string; sha256: string }>;
};

const fromMiniflare = createRequire(createRequire(import.meta.url).resolve("miniflare/package.json"));

/** The file that a release carries, where `PIRATE_RELEASE_WORKERD` names it.
 * Elsewhere the tests' own workerd, and its version says so. */
export async function releaseWorkerd() {
  const path = process.env.PIRATE_RELEASE_WORKERD, { version, bytes, sha256 } = pins.nativeWorkerd;
  if (!path) return { version: (fromMiniflare("workerd/package.json") as { version: string }).version + ", not the release's " + version,
    path: await realpath(fromMiniflare.resolve("@cloudflare/workerd-linux-64/bin/workerd")),
    schema: await realpath(fromMiniflare.resolve("workerd/workerd.capnp")) };
  assert.equal((await stat(path)).size, bytes, "release_workerd_required");
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  assert.equal(hash.digest("hex"), sha256, "release_workerd_required");
  // Its own schema lies beside it, as in the release.
  return { path, version, schema: join(dirname(path), "workerd.capnp") };
}

// Speaks what workerd's own database and file bindings send, on the bindings of
// this community. The collector reads files and never writes one.
const storage = `
const json = (value, headers) => new Response(JSON.stringify(value), { headers });
async function database(request, db) {
  const asked = await request.json(), list = Array.isArray(asked) ? asked : [asked];
  const rows = new URL(request.url).searchParams.get("resultsFormat") === "ROWS_AND_COLUMNS";
  try {
    const done = await db.batch(list.map(({ sql, params = [] }) =>
      db.prepare(sql).bind(...params.map(p => Array.isArray(p) ? new Uint8Array(p) : p))));
    const answers = done.map(({ results = [], meta }) => ({ success: true, meta, results: rows
      ? { columns: Object.keys(results[0] ?? {}), rows: results.map(row => Object.values(row)) } : results }));
    return json(Array.isArray(asked) ? answers : answers[0]);
  } catch (error) {
    return json({ success: false, error: String(error.message).replace(/^D1_ERROR: /, "") });
  }
}
async function files(request, media) {
  const { method, object: key } = JSON.parse(request.headers.get("cf-r2-request") ?? "{}");
  if (request.method !== "GET" || !["get", "head"].includes(method)) return new Response(null, { status: 501 });
  const object = await media[method](key);
  if (!object) return new Response(null, { status: 404, headers: { "cf-r2-error":
    JSON.stringify({ version: 1, v4code: 10007, message: "The specified key does not exist." }) } });
  const sums = object.checksums.toJSON();
  const about = new TextEncoder().encode(JSON.stringify({ name: object.key, version: object.version, size: object.size,
    etag: object.etag, uploaded: object.uploaded.getTime(), httpFields: {},
    customFields: Object.entries(object.customMetadata ?? {}).map(([k, v]) => ({ k, v })),
    range: { offset: 0, length: object.size }, checksums: { 0: sums.md5, 2: sums.sha256 } }));
  return new Response(new Blob([about, ...(method === "get" ? [await object.arrayBuffer()] : [])]),
    { headers: { "cf-r2-metadata-size": String(about.length) } });
}
export default { fetch(request, env) {
  return request.headers.get("x-fixture-service") === "database" ? database(request, env.DB) : files(request, env.MEDIA);
} };`;

/** The community's database and files, for this process and for workerd. */
export const packagedStorage = () => new Miniflare({ cf: false, modules: true, script: storage, compatibilityDate: "2026-08-06",
  d1Databases: ["DB"], r2Buckets: ["MEDIA"] });

type Workerd = Awaited<ReturnType<typeof releaseWorkerd>>;
async function release(root: string, workerd: Workerd) {
  await mkdir(join(root, "assets"), { recursive: true, mode: 0o700 });
  // As the release build makes them.
  const options = { bundle: true, platform: "browser", format: "esm", target: "es2024", logLevel: "silent",
    external: ["cloudflare:workers", "node:*"] } satisfies BuildOptions;
  await Promise.all([
    build({ ...options, entryPoints: ["services/linux-community.ts"], external: ["node:*"], minify: true, legalComments: "none",
      outfile: join(root, "application.mjs") }),
    ...Object.entries({ "queue.mjs": "durable-queue-worker.ts", "maintenance.mjs": "durable-maintenance-worker.ts",
      "full-startup.worker.mjs": "full-startup.worker.ts",
      "selected-handler-observer.worker.mjs": "selected-handler-observer.worker.ts",
      "web2-fixture-egress.worker.mjs": "web2-fixture-egress.worker.ts" }).map(([output, source]) =>
      build({ ...options, entryPoints: ["deploy/linux/" + source], outfile: join(root, output) })),
    ...["full-gateway.worker.mjs", "deny.worker.mjs", "assets.worker.mjs"].map(name => cp("deploy/linux/" + name, join(root, name))),
  ]);
  const from = join(dirname(fromMiniflare.resolve("./package.json")), "dist/src/workers");
  for (const [name, { path, sha256 }] of Object.entries(pins.modules)) {
    const bytes = await readFile(join(from, path));
    assert.equal(createHash("sha256").update(bytes).digest("hex"), sha256, name);
    await writeFile(join(root, name), bytes);
  }
  await writeFile(join(root, "asset-index.json"), "{}");
  await cp(workerd.schema, join(root, "workerd.capnp"));
  await symlink(workerd.path, join(root, "workerd"));
}

/** For `collectorSongService`. `storage` is the runtime that it was given. */
export const packagedApplication = (workerd: Workerd, storage: Miniflare): Application => async (song: Song, managed) => {
  const { at, save, child, bootId, socketPath, site, selected, practiceDigest } = song;
  const root = at("release"), config = dirname(socketPath) + "/serve.capnp";
  await release(root, workerd);
  // All that leaves the egress Worker, by the names of its routes.
  const chain = new URL(site.application.deployment.rpcUrl).origin, service = selected.serviceOrigin;
  const paths: Record<string, string> = { "/fixture/chain": chain, "/fixture/recognition": service };
  const network = createServer((req, res) => {
    const loss = new AbortController(), { pathname, search } = new URL(req.url!, "http://10.0.0.1");
    res.once("close", () => loss.abort());
    const route = Object.keys(paths).find(path => pathname.startsWith(path + "/"));
    void (async () => {
      assert(route, "unexpected address " + req.url);
      const { host: _, connection: __, "transfer-encoding": ___, ...headers } = req.headers;
      const request = new Request(paths[route] + pathname.slice(route.length) + search, { method: req.method, signal: loss.signal,
        headers: headers as Record<string, string>, redirect: "manual", duplex: "half",
        ...(req.method !== "GET" && { body: Readable.toWeb(req) as ReadableStream<Uint8Array> }) } as RequestInit);
      const reply = paths[route] === service ? await managed.collect(request) : await fetch(request);
      const sent = Object.fromEntries(reply.headers);
      // fetch has already undone these.
      for (const name of ["content-encoding", "content-length", "transfer-encoding", "connection"]) delete sent[name];
      res.writeHead(reply.status, sent);
      res.flushHeaders();
      for await (const part of reply.body ?? []) res.write(part);
      res.end();
    })().catch(error => {
      if (!loss.signal.aborted) managed.log("network: " + error);
      res.destroy();
    });
  });
  network.listen(0, "127.0.0.1").unref();
  await once(network, "listening");

  for (const name of ["db", "objects", "jobs", "scheduler", "ready"]) await mkdir(at(name), { mode: 0o700 });
  await save("inputs/publisher.key", child.COMMUNITY_PUBLISHER_PRIVATE_KEY!);
  await save("inputs/probe-plan.json", { schema: "pirate.handler-readback-probe/1", paths: [] });
  const signed = song.release.body.graph as NativeGraph, scope = signed.durableScope;
  const text = (name: "COMMUNITY_NAME" | "PLAN_ID" | "APPLICATION_PROFILE_HASH" | "MANAGED_PROFILE_HASH" | "COMMUNITY_PRIVATE_PRACTICE_PROFILE_JSON") =>
    ({ name, text: child[name] as string });
  const graph: NativeGraph = { ...signed, releaseRoot: root, schemaPath: root + "/workerd.capnp",
    stateRoots: { configuration: at("plans"), database: at("db"), objects: at("objects"), jobs: at("jobs"),
      scheduler: at("scheduler"), readiness: at("ready") },
    applicationBindings: [...signed.applicationBindings, text("COMMUNITY_NAME"), text("PLAN_ID"), text("APPLICATION_PROFILE_HASH"),
      text("MANAGED_PROFILE_HASH"), text("COMMUNITY_PRIVATE_PRACTICE_PROFILE_JSON")],
    secretBindings: [{ name: "COMMUNITY_PUBLISHER_PRIVATE_KEY", path: at("inputs/publisher.key") }],
    queueConfiguration: { version: 1, scope, name: "community-jobs", batchSize: 10, maxAttempts: 5, leaseMs: 30_000,
      retryDelaySeconds: 1, defaultDelaySeconds: 0, maxEntries: 1000, maxBytes: 16 * 1024 * 1024 },
    // One tick at the start. The song's own half does the later ones.
    maintenanceConfiguration: { version: 1, scope, name: "community-maintenance", intervalSeconds: 86_400,
      retryDelaySeconds: 86_400, leaseMs: 30_000 },
    allowedOrigins: [...signed.allowedOrigins, chain, service],
    fixtureTransport: { schema: "pirate.linux-local-fixture-transport/1", peer: "10.0.0.1",
      routes: [{ origin: chain, upstream: "http://10.0.0.1:1/fixture/chain" },
        { origin: service, upstream: "http://10.0.0.1:1/fixture/recognition" }] } };
  const nativeOriginalFile = dirname(socketPath) + "/web2-original.json";
  const nativeUpgradeFile = song.started.upgrade === null ? undefined : dirname(socketPath) + "/web2-upgrade.json";
  const expected = await expectedCollectorLoaded(graph, "serve", bootId, song.started, practiceDigest, at("admission/web2-host-admission.json"));
  assert(expected);
  let rendered = renderWeb2Boot(graph, { mode: "serve", bootId, socket: socketPath, nativeOriginalFile, nativeUpgradeFile, practiceDigest });
  const { port } = network.address() as { port: number }, kept = (await storage.ready).host;
  const elsewhere = (name: string, address: string, options: string) => {
    const lines = rendered.split("\n"), first = lines.findIndex(line => line.includes(`(name="${name}",`) && /worker=|network=/.test(line));
    assert(first >= 0, name);
    const last = lines.findIndex((line, i) => i >= first && line.endsWith("),"));
    const [before] = lines[first]!.split(`(name="${name}",`);
    lines.splice(first, last - first + 1, `${before}(name="${name}",external=(address="${address}",http=(${options}))),`);
    rendered = lines.join("\n");
  };
  for (const [name, value] of [["d1-entry", "database"], ["media-entry", "files"]] as const)
    elsewhere(name, kept, `injectRequestHeaders=[(name="x-fixture-service",value="${value}")]`);
  elsewhere("fixture-peer", "127.0.0.1:" + port, "");
  await writeFile(config, rendered, { mode: 0o600 });

  await song.entranceClosed();
  const process_ = spawn(join(root, "workerd"), ["serve", "--experimental", "--import-path", "/", config],
    { cwd: root, env: { PATH: "/usr/bin:/bin", TZ: "UTC" }, stdio: ["ignore", "pipe", "pipe"] });
  for (const stream of [process_.stdout, process_.stderr]) stream.setEncoding("utf8").on("data", (said: string) => {
    for (const line of said.split("\n")) if (line.trim()) managed.log("workerd: " + line.slice(0, 400));
  });
  const exited = once(process_, "exit").then(([code, signal]) => ({ code, signal }));
  let stopping: Promise<void> | undefined;
  const close = () => stopping ??= (async () => {
    process_.kill("SIGTERM");
    const slow = setTimeout(() => process_.kill("SIGKILL"), 10_000);
    const { code } = await exited;
    clearTimeout(slow);
    network.close();
    network.closeAllConnections();
    assert.equal(code, 0, "workerd did not end by itself");
  })();
  try {
    const reply = await initializeWeb2Socket(socketPath, exited);
    assert.equal(reply.bootId, bootId);
    await checkCollectorLoaded(socketPath, expected, exited);
  } catch (error) {
    await close().catch(() => {});
    throw error;
  }
  managed.log("workerd " + workerd.version + " serves the packaged application");
  return { cut: () => network.closeAllConnections(), close };
};
