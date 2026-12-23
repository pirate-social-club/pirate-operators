import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtemp, rename, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { initializeWeb2Socket } from "../deploy/linux/web2-initialize.ts";

async function endpoint(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), "init-"));
  const path = join(root, "i.sock");
  const server = createServer();
  const requests: string[] = [];
  server.on("request", (req) => requests.push(`${req.method} ${req.url}`));
  t.after(async () => {
    server.closeAllConnections();
    if (server.listening) await new Promise<void>((resolve) => server.close(() => resolve()));
    await rm(root, { force: true, recursive: true });
  });
  return { path, server, requests };
}

for (const state of ["absent", "bound"]) {
  test(`private startup waits for the listener when the socket is ${state}`, async (t) => {
    const { path, server, requests } = await endpoint(t);
    if (state === "bound") {
      // Leave a Unix socket inode without a listener to exercise ECONNREFUSED.
      const temporary = createServer();
      temporary.listen(path + ".tmp");
      await once(temporary, "listening");
      await rename(path + ".tmp", path);
      temporary.close();
      await once(temporary, "close");
    }
    server.on("request", (_, reply) => reply.end('{"initialized":true}'));
    const start = initializeWeb2Socket(path);
    const listen = async () => {
      await sleep(150);
      if (state === "bound") await rm(path);
      server.listen(path);
      await once(server, "listening");
    };
    const [result, listener] = await Promise.allSettled([start, listen()]);
    if (listener.status === "rejected") throw listener.reason;
    if (result.status === "rejected") throw result.reason;
    assert.deepEqual(result.value, { initialized: true });
    assert.deepEqual(requests, ["POST /initialize"]);
  });
}

for (const failure of ["disconnect", "refusal", "malformed"]) {
  test(`private startup never repeats a delivered POST after ${failure}`, async (t) => {
    const { path, server, requests } = await endpoint(t);
    server.on("request", (_, reply) => {
      if (failure === "disconnect") reply.destroy();
      else if (failure === "refusal") reply.writeHead(503).end("{}");
      else reply.end("{");
    });
    server.listen(path);
    await once(server, "listening");
    await assert.rejects(initializeWeb2Socket(path), failure === "disconnect"
      ? { code: "ECONNRESET" }
      : failure === "refusal" ? /web2_initialize_http_non_200/ : SyntaxError);
    assert.deepEqual(requests, ["POST /initialize"]);
  });
}

// Opening the database can take minutes on a slow disk or with a migration.
// Ways this can go wrong: a late good answer is given up, the request is sent
// twice, or the wait goes on although the process that should answer has ended.
test("private startup waits for one slow answer beyond the time to reach the socket", { timeout: 60_000 }, async (t) => {
  const { path, server, requests } = await endpoint(t);
  server.on("request", (_, reply) => { setTimeout(() => reply.end('{"initialized":true}'), 21_000); });
  server.listen(path);
  await once(server, "listening");
  assert.deepEqual(await initializeWeb2Socket(path, new Promise(() => {})), { initialized: true });
  assert.deepEqual(requests, ["POST /initialize"]);
});

for (const state of ["before the socket exists", "while it owes an answer"]) {
  test(`private startup ends at once when the native process exits ${state}`, { timeout: 60_000 }, async (t) => {
    const { path, server, requests } = await endpoint(t);
    if (state !== "before the socket exists") {
      server.listen(path); // Accepts the request and never answers.
      await once(server, "listening");
    }
    const began = performance.now();
    await assert.rejects(initializeWeb2Socket(path, sleep(300)), /unexpected_web2_native_exit/);
    assert(performance.now() - began < 5_000);
    assert(requests.length <= 1);
  });
}
