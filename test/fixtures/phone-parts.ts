import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { createServer, request, type ServerResponse } from "node:http";
import { setTimeout as delay } from "node:timers/promises";
import { phoneActions } from "../../deploy/linux/phone-actions.ts";
import { applicationPools, phoneSite } from "../../deploy/linux/phone-entrance.ts";
import type { PublicIngress } from "../../deploy/linux/public-ingress.ts";
import { partBytes, partHeader } from "../../packages/community/member-actions.ts";
import type { ingressFixture } from "./linux-web2-installation.ts";

// In the isolated namespace, drive the same HTTP entrance directly to hold
// latency constant. The real Caddy checks run separately in the same fixture.
export async function phoneParts(f: Awaited<ReturnType<typeof ingressFixture>>, p: PublicIngress, communityId: string, mode?: "replays" | "restart" | "server-restart") {
  const origin = "https://page.example", base = "/api/named/actions/uploads/" + randomUUID();
  const bearer = "Bearer " + "a".repeat(64);
  const total = 25 * 1024 * 1024;
  let size = total, offset = 0, transfer = randomUUID(), auth = 200;
  let stored = 0, posts = 0, puts = 0, received = 0, connections = 0;
  let refusal = 0, abandoned = 0;
  let owner = "fixture", checked: (() => void) | undefined;
  let last: Buffer = Buffer.alloc(0), loseLast: (() => void) | undefined;
  let reservations = 0, readsUntilHold = 0;
  let held = Promise.withResolvers<ServerResponse>(), selected = Promise.withResolvers<ServerResponse>();
  const before = process.memoryUsage.rss();
  let peak = before;
  const sample = () => { peak = Math.max(peak, process.memoryUsage.rss()); };
  f.setApplicationHandler((req, res) => {
    res.setHeader("Access-Control-Allow-Origin", origin);
    res.setHeader("Content-Type", "application/json");
    for (const field of ["save-data", "x-requested-with", "x-future", partHeader]) assert(!req.headers[field]);
    if (req.method === "OPTIONS") return void res.writeHead(204).end();
    if (req.url?.endsWith("/profile/owner")) {
      if (readsUntilHold > 0 && --readsUntilHold === 0) return held.resolve(res);
      res.writeHead(auth).end(JSON.stringify({ communityId, accountId: owner }));
      checked?.();
      checked = undefined;
      return;
    }
    if (req.url === "/api/named/actions/uploads") {
      reservations++;
      return void res.end(JSON.stringify({ submissionId: base.split("/").at(-1) }));
    }
    if (req.url?.endsWith("/seal")) {
      posts++;
      return void res.end("{}");
    }
    assert.equal(req.url, base + "/audio");
    puts++;
    if (mode === "restart") req.once("data", () => selected.resolve(res));
    req.once("aborted", () => { abandoned++; });
    const bytes: Buffer[] = [];
    req.on("data", chunk => { received += chunk.length; bytes.push(chunk); sample(); });
    req.on("end", () => {
      last = Buffer.concat(bytes);
      assert.equal(last.length, size);
      if (refusal) return void res.writeHead(refusal).end('{"error":"temporary"}');
      stored++;
      sample();
      loseLast?.();
      setTimeout(() => res.end('{"uploaded":true}'), 40);
    });
  });
  const pools = await applicationPools(p, () => {});
  const times = { idleMs: 1600, idleBytes: 1, liveMs: 3000, totalMs: mode ? 3000 : 60000, controlMs: 1000 };
  let entrance = phoneActions(p, pools, communityId, times);
  const closing = phoneSite(p.phone!).includes(">Connection close");
  const server = createServer((req, res) => {
    if (closing && req.method === "PUT") res.setHeader("Connection", "close");
    void entrance.serve(req, res, req.method === "PUT").catch(() => res.destroy());
  });
  server.on("connection", () => { connections++; });
  await once(server.listen(0, "127.0.0.1"), "listening");
  const address = server.address();
  assert(address && typeof address !== "string");
  const port = address.port;
  function send(data: Buffer, method = "PUT", extra = {}, lose?: "middle" | "last", replay?: "slow" | "change-owner") {
    const path = "Idempotency-Key" in extra ? "/api/named/actions/uploads" : base + (method === "POST" ? "/seal" : "/audio");
    return new Promise<{ status: number; age: number; restart?: string; body: string }>((resolve, reject) => {
      const client = request({ host: "127.0.0.1", port, method, path,
        signal: AbortSignal.timeout(5000), headers: { Origin: origin, ...(
          method === "OPTIONS" ? { "Access-Control-Request-Method": "PUT",
            "Access-Control-Request-Headers": "authorization,content-type," + partHeader } :
            { Authorization: bearer, "Content-Type": method === "PUT" ? "audio/mpeg" : "application/json",
              ...(method === "PUT" && { [partHeader]: [transfer, offset, size].join(" ") }),
              "Content-Length": data.length }), ...extra },
      }, res => {
        let body = "";
        res.on("data", chunk => { body += chunk; });
        res.once("end", () => resolve({
          body,
          status: res.statusCode!, restart: String(res.headers["x-pirate-upload-restart"]),
          age: Number(res.headers["access-control-max-age"] ?? 0),
        }));
      });
      client.once("error", error => lose ? resolve({ status: 0, age: 0, body: "" }) : reject(error));
      if (lose === "last") loseLast = () => { loseLast = undefined; client.destroy(Error("lost_answer")); };
      if (replay) {
        const admitted = Promise.withResolvers<void>();
        checked = admitted.resolve;
        client.write(data.subarray(0, 1));
        void admitted.promise.then(async () => {
          if (replay === "change-owner") owner = "replacement";
          else await delay(950);
          client.write(data.subarray(1, 2));
          await delay(replay === "slow" ? 950 : 50);
          client.end(data.subarray(2));
        }).catch(reject);
      } else if (lose === "middle") {
        client.write(data.subarray(0, 1));
        setTimeout(() => client.destroy(Error("lost_body")), 80);
      } else client.end(data);
    });
  }
  const piece = async (data: string, extra = {}, lose?: "middle" | "last") =>
    (await send(Buffer.from(data), "PUT", extra, lose)).status;
  const counts = (files: number, sealed: number) => assert.deepEqual([stored, posts], [files, sealed]);
  async function limits() {
    size = 6;
    const start = async (data = "abc") => {
      transfer = randomUUID();
      offset = 0;
      assert.equal(await piece(data), 204);
      return transfer;
    };
    const slow = async (data: string) => (await send(Buffer.from(data), "PUT", {}, undefined, "slow")).status;
    // The refusal is sent in the moment that the upload is cut, so the
    // application can hear of it just after the phone.
    const cut = async (count: number) => {
      for (let i = 0; i < 20 && abandoned < count; i++) await delay(10);
      assert.equal(abandoned, count);
    };
    // A change between the first owner read and the last byte must release
    // the old owner's slot before another request can use the account.
    await start();
    const changed = await send(Buffer.from("abc"), "PUT", {}, undefined, "change-owner");
    assert.equal(changed.status, 409, "owner changed during live repeat");
    owner = "fixture";
    const held = await start();
    await start();
    transfer = randomUUID();
    assert.equal(await piece("abc"), 429);
    // One slot is idle. The other makes progress for two successive
    // repeats, crossing the separate 3000 ms deadline during the second.
    transfer = held;
    assert.equal(await slow("abc"), 204);
    assert.equal(await slow("abc"), 409, "repeats extended the total deadline");
    offset = 3;
    assert.equal(await piece("def"), 409);
    await cut(3);

    // Neither older bytes nor a known length mismatch keep a PUT alive.
    size = 9;
    await start();
    offset = 3;
    assert.equal(await piece("def"), 204);
    offset = 0;
    assert.equal(await slow("abc"), 409);
    await cut(4);
    await start("ab");
    assert.equal(await slow("abc"), 409);
    await cut(5);

    // Both places must be available again. Lose two acknowledgements at
    // a nonzero offset without writing that part to the application twice.
    size = 6;
    const before = puts;
    await start();
    await start("a");
    offset = 1;
    assert.equal(await piece("bcd"), 204);
    assert.equal(await slow("bcd"), 204);
    assert.equal(await piece("bcd"), 204);
    assert.equal(await piece("bcx"), 409);
    offset = 4;
    assert.equal(await piece("ef"), 200);
    assert.equal(puts, before + 2);
    return { stored, bytes: last.toString() };
  }
  async function restart() {
    size = 6;
    const reservation = await send(Buffer.from("{}"), "POST", { "Idempotency-Key": randomUUID() });
    assert.equal(reservation.status, 200);
    assert.equal(base, "/api/named/actions/uploads/" + JSON.parse(reservation.body).submissionId);

    async function repeat(scenario: "reset" | "replacement" | "owner" | "terminal" | "timeout" | "close") {
      transfer = randomUUID();
      offset = 0;
      selected = Promise.withResolvers<ServerResponse>();
      assert.equal(await piece("abc"), 204); // Lose this acknowledgement.
      const put = await selected.promise;
      held = Promise.withResolvers<ServerResponse>();
      readsUntilHold = 2;
      const retry = send(Buffer.from("abc"), "PUT", {}, undefined, scenario === "timeout" ? "slow" : undefined);
      const lookup = await Promise.race([held.promise, retry.then(() => assert.fail("missing second owner check"))]);
      offset = 3;
      if (scenario === "timeout") {
        // After two 950 ms gaps, cross the 3000 ms deadline during the GET.
        await delay(1300);
        assert(put.destroyed);
      } else {
        if (scenario === "terminal") put.writeHead(422).end('{"error":"rejected"}');
        else put.destroy();
        // An outstanding part also returns 503, but without the restart header.
        // Observe the actual outcome on a continuation before releasing the GET.
        let probe = await send(Buffer.from("def"));
        for (let i = 0; i < 10 && probe.status === 503 && probe.restart !== "1"; i++) {
          await delay(10);
          probe = await send(Buffer.from("def"));
        }
        if (scenario === "terminal") assert.equal(probe.status, 422);
        else assert.deepEqual([probe.status, probe.restart], [503, "1"]);
      }
      if (scenario === "replacement") {
        // Same identity, owner and size. Even a new restart is not ours.
        offset = 0;
        refusal = 503;
        const beforeReplacement = puts;
        assert.equal(await piece("abcdef"), 503);
        assert.equal(puts, beforeReplacement + 1);
        refusal = 0;
      }
      if (scenario === "close") {
        pools.closeMembers();
        await assert.rejects(retry, { code: "ECONNRESET" });
        return;
      }
      lookup.end(JSON.stringify({ communityId, accountId: scenario === "owner" ? "changed" : owner }));
      const answer = await retry;
      if (scenario === "reset") {
        assert.equal(answer.status, 503, "lost PUT during the second owner check");
        assert.equal(answer.restart, "1");
      } else if (scenario === "terminal") {
        assert.equal(answer.status, 422);
        assert.equal(answer.body, '{"error":"rejected"}');
        assert.equal(await piece("def"), 422);
      } else {
        assert.equal(answer.status, 409, scenario);
        assert.equal(answer.restart, "undefined");
        if (scenario === "replacement") {
          offset = 3;
          assert.equal((await send(Buffer.from("def"))).restart, "1");
        }
      }
    }
    await repeat("reset");
    offset = 0;
    assert.equal(await piece("abc"), 204);
    offset = 3;
    assert.equal(await piece("def"), 200);
    assert.equal(last.toString(), "abcdef");
    assert.equal(puts, 2);
    assert.equal(received, 9);
    assert.equal((await send(Buffer.from("{}"), "POST")).status, 200);
    await repeat("replacement");
    await repeat("owner");
    await repeat("terminal");
    await repeat("timeout");
    await repeat("close");
    return { reservations, stored, seals: posts };
  }
  async function serverRestart() {
    size = 6;
    const reservation = await send(Buffer.from("{}"), "POST", { "Idempotency-Key": randomUUID() });
    assert.equal(reservation.status, 200);
    transfer = randomUUID();
    offset = 0;
    assert.equal(await piece("abc"), 204);

    // Server restarts during the upload: new phoneActions has empty memory.
    entrance.close();
    entrance = phoneActions(p, pools, communityId, times);

    // An old or new .eth page sends the next part (offset > 0) after restart:
    // server answers 503 with x-pirate-upload-restart: 1 so the page restarts from byte 0.
    offset = 3;
    const afterBoot = await send(Buffer.from("def"));
    assert.deepEqual([afterBoot.status, afterBoot.restart], [503, "1"]);
    const secondRetry = await send(Buffer.from("def"));
    assert.deepEqual([secondRetry.status, secondRetry.restart], [503, "1"]);

    // Page resets offset = 0 and uploads cleanly into the same reservation.
    offset = 0;
    assert.equal(await piece("abc"), 204);
    offset = 3;
    assert.equal(await piece("def"), 200);
    assert.equal(last.toString(), "abcdef");
    assert.equal((await send(Buffer.from("{}"), "POST")).status, 200);

    // A transfer this server already knew and dropped on 401 still refuses 409 without restart.
    transfer = randomUUID();
    offset = 0;
    assert.equal(await piece("ab"), 204);
    offset = 2;
    auth = 401;
    assert.equal(await piece("cd"), 401);
    auth = 200;
    const dropped = await send(Buffer.from("cd"));
    assert.deepEqual([dropped.status, dropped.restart], [409, "undefined"]);

    // Past the post-restart window (idleMs), an unknown offset > 0 refuses 409 without restart.
    await delay(times.idleMs + 100);
    transfer = randomUUID();
    offset = 3;
    const stale = await send(Buffer.from("def"));
    assert.deepEqual([stale.status, stale.restart], [409, "undefined"]);
    return { reservations, stored, seals: posts };
  }
  try {
    if (mode === "server-restart") return await serverRestart();
    if (mode === "restart") return await restart();
    if (mode === "replays") return await limits();
    let preflights = 0, until = 0;
    const body = Buffer.alloc(partBytes, 7);
    const start = performance.now();
    for (; offset < size; offset += partBytes) {
      if (performance.now() >= until) {
        await delay(100);
        const result = await send(Buffer.alloc(0), "OPTIONS");
        assert.equal(result.status, 204);
        preflights++;
        until = performance.now() + result.age * 1000;
      }
      await delay(100);
      const result = await send(body.subarray(0, Math.min(size - offset, partBytes)));
      assert.equal(result.status, offset + partBytes >= size ? 200 : 204);
      sample();
    }
    const metrics = { elapsedMs: Math.round(performance.now() - start), partBytes,
      preflights, connections, rssDelta: peak - before, peak };
    console.error("Phone transfer", JSON.stringify(metrics));
    assert.equal(connections < 4, true);
    assert.equal(received, total);
    assert(last.every(byte => byte === 7));
    counts(1, 0);
    assert.equal(puts, 1);
    assert.equal((await send(Buffer.from("{}"), "POST")).status, 200);
    counts(1, 1);
    size = 6;
    transfer = randomUUID();
    offset = 0;
    assert.equal(await piece("ab", {}, "middle"), 0);
    await delay(80);
    assert.equal(received, total, "no partial bytes sent to application");
    counts(1, 1);
    assert.equal(await piece("ab", { "Save-Data": "on", "X-Requested-With": "test.app", "X-Future": "extra" }), 204);
    assert.equal(await piece("ac"), 409);
    assert.equal(await piece("ab"), 204);
    counts(1, 1);
    offset = 2;
    auth = 503;
    assert.equal(await piece("cd"), 503);
    counts(1, 1);
    auth = 200;
    assert.equal(await piece("cd"), 204);
    offset = 4;
    assert.equal(await piece("ef", {}, "last"), 0);
    assert.equal(await piece("ef"), 200);
    assert.equal(await piece("eg"), 409);
    assert.equal(last.toString(), "abcdef");
    assert.equal(puts, 2);
    counts(2, 1);
    assert.equal((await send(Buffer.from("{}"), "POST")).status, 200);
    counts(2, 2);
    offset = 0;
    transfer = randomUUID();
    assert.equal(await piece("ab"), 204);
    offset = 2;
    auth = 401;
    assert.equal(await piece("cd"), 401);
    auth = 200;
    assert.equal(await piece("cd"), 409);
    counts(2, 2);
    const completed = randomUUID();
    transfer = completed;
    offset = 0;
    const beforeReplay = puts;
    // Discard the first acknowledgement. The phone is still at zero and
    // resends the same piece across the 1600 ms idle deadline.
    assert.equal(await piece("abc"), 204);
    const repeated = await send(Buffer.from("abc"), "PUT", {}, undefined, "slow");
    assert.equal(repeated.status, 204, "lost acknowledgement of a nonfinal part");
    assert.equal(await piece("abd"), 409);
    offset = 3;
    const final = await send(Buffer.from("def"));
    assert.equal(final.status, 200);
    assert.equal(final.body, '{"uploaded":true}');
    assert.equal(last.toString(), "abcdef");
    assert.equal(puts, beforeReplay + 1);
    // A matching final piece starts before expiry and keeps progressing
    // for longer than the 1600 ms receipt lifetime.
    const completedPuts = puts;
    const slow = await send(Buffer.from("def"), "PUT", {}, undefined, "slow");
    assert.equal(slow.status, 200);
    assert.equal(slow.body, '{"uploaded":true}');
    assert.equal(await piece("deg"), 409);
    assert.equal(puts, completedPuts);
    // No further traffic while both an incomplete upload and a receipt expire.
    const beforeIdle = abandoned;
    transfer = randomUUID();
    offset = 0;
    assert.equal(await piece("abc"), 204);
    await delay(2000);
    assert.equal(abandoned, beforeIdle + 1, "abandoned application PUT closed without traffic");
    offset = 3;
    assert.equal(await piece("def"), 409);
    transfer = completed;
    assert.equal(await piece("def"), 409, "receipt expired");
    counts(3, 2);
    let files = 3;
    for (const status of [408, 429, 500, 503, 599]) {
      const previous: number = puts;
      transfer = randomUUID();
      offset = 0;
      refusal = status;
      assert.equal(await piece("abcdef"), status);
      counts(files, 2);
      refusal = 0;
      assert.equal(await piece("abcdef"), 200, "retry reaches the same application reservation");
      assert.equal(await piece("abcdef"), 200);
      assert.equal(puts, previous + 2);
      counts(++files, 2);
    }
    // A new application stream needs all bytes, including previously accepted pieces.
    transfer = randomUUID();
    assert.equal(await piece("abc"), 204);
    offset = 3;
    refusal = 503;
    const failed = await send(Buffer.from("def"));
    assert.equal(failed.status, 503);
    assert.equal(failed.restart, "1");
    refusal = 0;
    offset = 0;
    assert.equal(await piece("abc"), 204);
    offset = 3;
    assert.equal(await piece("def"), 200);
    assert.equal(await piece("def"), 200);
    assert.equal(last.toString(), "abcdef");
    const finished = puts;
    const changed = await send(Buffer.from("def"), "PUT", {}, undefined, "change-owner");
    assert.equal(changed.status, 409, "the old owner receipt survived a change during replay");
    assert.equal(puts, finished);
    counts(files + 1, 2);
    assert.equal(preflights, 1);
    return metrics;
  } finally {
    pools.close();
    entrance.close();
    server.closeAllConnections();
    server.close();
  }
}
