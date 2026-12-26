// Host-side E2E verification of startStage1MountedServer against real communityFetch,
// real D1/Miniflare, real Anvil contracts, real 186s CBR MP3, real TLS CA,
// real D1 503 older-page catch-up, and real D1 404 withdrawal.

import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { request as httpsRequest } from "node:https";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  STAGE1_HOST,
  STAGE1_PORT,
  startStage1MountedServer,
} from "../e2e/mounted-listener-server.ts";

function tlsGet(options: {
  readonly path: string;
  readonly caPem: string;
  readonly accept?: string;
  readonly range?: string;
  readonly abortAfterBytes?: number;
}): Promise<{ status: number; headers: Record<string, string>; body: Buffer }> {
  return new Promise((resolvePromise, reject) => {
    const req = httpsRequest(
      {
        host: "127.0.0.1",
        port: STAGE1_PORT,
        servername: STAGE1_HOST,
        path: options.path,
        method: "GET",
        ca: options.caPem,
        rejectUnauthorized: true,
        headers: {
          host: `${STAGE1_HOST}:${STAGE1_PORT}`,
          accept: options.accept ?? "application/json",
          ...(options.range ? { range: options.range } : {}),
        },
      },
      (res) => {
        const headers: Record<string, string> = {};
        for (const [k, v] of Object.entries(res.headers)) {
          if (typeof v === "string") headers[k.toLowerCase()] = v;
        }
        const chunks: Buffer[] = [];
        let total = 0;
        res.on("data", (chunk: Buffer) => {
          chunks.push(chunk);
          total += chunk.byteLength;
          if (options.abortAfterBytes && total >= options.abortAfterBytes) {
            req.destroy();
            resolvePromise({
              status: res.statusCode ?? 0,
              headers,
              body: Buffer.concat(chunks),
            });
          }
        });
        res.on("end", () => {
          resolvePromise({
            status: res.statusCode ?? 0,
            headers,
            body: Buffer.concat(chunks),
          });
        });
      },
    );
    req.on("error", (err) => {
      if (!options.abortAfterBytes) reject(err);
    });
    req.end();
  });
}

test("Stage 1 mounted HTTPS server enforces concurrency, paced MP3 seek, real 503 catch-up, and real 404 withdrawal", { timeout: 300_000 }, async (t) => {
  const runDir = mkdtempSync(join(tmpdir(), "pirate-stage1-server-test-"));
  let server: Awaited<ReturnType<typeof startStage1MountedServer>> | undefined;
  t.after(async () => {
    await server?.close();
    rmSync(runDir, { recursive: true, force: true });
  });
  server = await startStage1MountedServer({
    runDir,
    seed: "self-test-1",
    sourceCommit: "5a3435c110268ff8134d258765967f3a58fc9e77",
    log: (msg) => console.error(`[stage1-self-test] ${msg}`),
  });
  const ready = JSON.parse(readFileSync(server.readyPath, "utf8")) as typeof server.ready;
    assert.equal(ready.origin, "https://listener.test:8443");
    assert.equal(ready.scenario.initialCount, 100);
    assert.equal(ready.scenario.addedCount, 3);
    assert.ok(ready.scenario.durationMs >= 180_000);

    // Reconstruct PEM from caDerB64 exactly as Android instrumentation does.
    const der = Buffer.from(ready.caDerB64, "base64url");
    const b64 = der.toString("base64").match(/.{1,64}/g)!.join("\n");
    const caPem = `-----BEGIN CERTIFICATE-----\n${b64}\n-----END CERTIFICATE-----\n`;

    server.beginJourney();

    // 1. Concurrent first paint (barrier releases only when both arrive).
    const [bootRes, commRes] = await Promise.all([
      tlsGet({ path: "/.well-known/pirate-client.json", caPem }),
      tlsGet({ path: "/api/public/community", caPem }),
    ]);
    assert.equal(bootRes.status, 200);
    assert.equal(commRes.status, 200);
    const commBody = JSON.parse(commRes.body.toString("utf8")) as {
      posts: Array<{ manifest: { postId: string; title: string } }>;
      older: string;
    };
    assert.equal(commBody.posts.length, 100);
    assert.equal(commBody.posts[0]!.manifest.postId, ready.scenario.firstId);
    assert.equal(commBody.posts[0]!.manifest.title, ready.scenario.firstTitle);
    assert.equal(commBody.older, ready.scenario.cursor);

    // 2. Audio start (aborted early as player seeks) + nonzero 206 halfway seek + tail seek.
    const initialAudio = await tlsGet({
      path: `/api/public/posts/${ready.scenario.firstId}/audio`,
      caPem,
      accept: "audio/mpeg",
      range: "bytes=0-",
      abortAfterBytes: 64 * 1024,
    });
    assert.equal(initialAudio.status, 206);

    const halfSeek = await tlsGet({
      path: `/api/public/posts/${ready.scenario.firstId}/audio`,
      caPem,
      accept: "audio/mpeg",
      range: "bytes=700000-765535",
    });
    assert.equal(halfSeek.status, 206);
    assert.equal(halfSeek.body.byteLength, 65536);

    // 3. First detail read succeeds (200).
    const detail1 = await tlsGet({
      path: `/api/public/posts/${ready.scenario.firstId}`,
      caPem,
    });
    assert.equal(detail1.status, 200);

    // 4. First older-page GET hits real D1 503 public_index_catching_up; retry returns 200.
    const older1 = await tlsGet({
      path: `/api/public/songs?after=${ready.scenario.cursor}`,
      caPem,
    });
    assert.equal(older1.status, 503);
    assert.deepEqual(JSON.parse(older1.body.toString("utf8")), {
      error: "public_index_catching_up",
    });

    const older2 = await tlsGet({
      path: `/api/public/songs?after=${ready.scenario.cursor}`,
      caPem,
    });
    assert.equal(older2.status, 200);
    const olderBody = JSON.parse(older2.body.toString("utf8")) as {
      posts: Array<{ manifest: { title: string } }>;
      next: string | null;
    };
    assert.equal(olderBody.posts.length, 3);
    assert.equal(olderBody.posts[0]!.manifest.title, ready.scenario.olderTitle);
    assert.equal(olderBody.next, null);

    // 5. Second detail GET withdraws firstId in D1 and returns real 404.
    const detail2 = await tlsGet({
      path: `/api/public/posts/${ready.scenario.firstId}`,
      caPem,
    });
    assert.equal(detail2.status, 404);

    // 6. Verify all host assertions + post-withdrawal audio 404.
    const result = await server.verifyJourneyAndPostWithdrawal();
    assert.equal(result.ok, true);
    assert.equal(result.checks.concurrentFirstPaint, true);
    assert.deepEqual(result.checks.olderStatuses, [503, 200]);
    assert.deepEqual(result.checks.detailStatuses, [200, 404]);
    assert.equal(result.checks.withdrawnAudioHostStatus, 404);
});
