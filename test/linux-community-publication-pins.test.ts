import assert from "node:assert/strict";
import test from "node:test";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { communityStorageHost } from "./fixtures/community-storage-host.ts";
import { randomBytes } from "node:crypto";
import { largeBucket } from "./fixtures/large-bucket.ts";

// VPS-local pin execution for community-owned publication, end to end on the
// real key agent, the real encrypted vault, the real SQLite journal and the
// real funded-pin state machine. The Filebase/gateway transport is the one
// injected boundary; it records every request so the test can prove journal
// ordering, exact pin/add multiplicity, independent retrieval verification
// and the absence of secret echo. The accepted contract: journal before
// submit, a lost provider reply reconciles the same operation without any
// duplicate non-idempotent add, and confirmation requires independently
// retrieved bytes matching both digest and root CID.
test(
  "community pin execution journals, recovers a lost reply and verifies retrieval",
  { timeout: 60000 },
  async (t) => {
    const installationId = "fixture-community-pin-installation";
    const host = await communityStorageHost(installationId);
    const { root, channel, lease } = host;
    t.after(host.close);
    const { preparePin } = await import("../packages/community/ipfs.ts");
    const { openCommunityMediaVault } = await import(
      "../deploy/linux/community-media-bootstrap.ts"
    );

    // The fixture provider: truthful CID computation, per-token acceptance,
    // and byte serving at both public gateway origins. dropNextAdd simulates
    // a reply lost after the provider has committed the pin.
    const token = "fixture-bucket-token-" + randomBytes(8).toString("hex");
    const pins = new Map<string, Uint8Array>();
    const adds: { cid: string; bytes: number }[] = [];
    const requests: string[] = [];
    let dropNextAdd = false, outage = false;
    // How the provider answers once the bucket holds 20,000 other files.
    let large: "asked file only" | "always the whole list" | undefined;
    const transport = async (request: Request): Promise<Response> => {
      const url = new URL(request.url);
      requests.push(request.method + " " + url.origin + url.pathname + url.search);
      const authorization = request.headers.get("authorization") ?? "";
      const bearer = authorization.startsWith("Bearer ") ? authorization.slice(7) : "";
      if (url.origin === "https://rpc.filebase.io") {
        assert.equal(bearer, token, "provider saw an unexpected credential");
        if (url.pathname === "/api/v0/pin/ls") {
          if (outage) return new Response(null, {status:503});
          const wanted = url.searchParams.get("arg");
          if (large && (!wanted || large === "always the whole list"))
            return largeBucket([...pins.keys()]);
          const keys: Record<string, { Type: string }> = {};
          for (const [cid] of pins)
            if (!wanted || wanted === cid) keys[cid] = { Type: "recursive" };
          return Response.json({ Keys: keys });
        }
        if (url.pathname === "/api/v0/add") {
          const form = await request.formData();
          const file = form.get("file");
          assert(file instanceof File, "multipart file part missing");
          const bytes = new Uint8Array(await file.arrayBuffer());
          const computed = await preparePin(bytes, "audio/mpeg");
          const cid = computed.uri.slice(7);
          pins.set(cid, bytes);
          adds.push({ cid, bytes: bytes.length });
          if (dropNextAdd) {
            dropNextAdd = false;
            throw new Error("fixture_reply_lost_after_provider_commit");
          }
          return new Response(JSON.stringify({ Hash: cid }) + "\n", {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        }
      }
      if (
        url.origin === "https://gateway.pinata.cloud" ||
        url.origin === "https://ipfs.filebase.io"
      ) {
        const cid = url.pathname.replace(/^\/ipfs\//, "");
        const bytes = pins.get(cid);
        if (!bytes) return new Response("not found", { status: 404 });
        return new Response(Buffer.from(bytes), { status: 200 });
      }
      return new Response("unexpected fixture target", { status: 502 });
    };

    const vault = await openCommunityMediaVault({
      stateRoot: join(root, "vault"),
      lease,
      channel,
      keyRef: "community-media",
      keyGeneration: 1,
      installationId,
      send: transport,
    });
    // Commit generation 1 through the real save path.
    const saved = await vault.checkAndSave({
      requestId: randomBytes(16).toString("hex"),
      token,
      baseGeneration: null,
    });
    assert.deepEqual(saved, { state: "saved", generation: 1, recovered: false });

    const { openCommunityPinExecutor } = await import(
      "../deploy/linux/community-publication-pins.ts"
    );
    const executor = await openCommunityPinExecutor({
      stateRoot: join(root, "pins"),
      vault,
      lease,
      installationId,
      send: transport,
    });
    const grant = {
      sha256: "0x" + randomBytes(32).toString("hex"),
      period: "2026-11",
      maximumAdds: 4,
    };

    // Genesis Again: the approved bytes and the intent computed from them.
    const audio = new Uint8Array(1600 * 417);
    for (let i = 0; i < 1600; i++) audio.set([0xff, 0xfb, 0x90, 0], i * 417);
    const intent = await preparePin(audio, "audio/mpeg");
    const operationId = "0x" + randomBytes(32).toString("hex");

    outage = true;
    await assert.rejects(executor.pin(operationId, grant, intent, audio, "execute"), /community_storage_access_unconfirmed/);
    assert.equal(adds.length, 0);
    outage = false;
    await assert.rejects(executor.pin(operationId, grant, intent, audio, "execute", async () => {
      throw Error("fixture_grant_withdrawn_before_dispatch");
    }), /fixture_grant_withdrawn_before_dispatch/);
    assert.equal(adds.length, 0);
    const first = await executor.pin(operationId, grant, intent, audio, "execute");
    assert.equal(first.state, "confirmed");
    if (first.state === "confirmed") {
      assert.equal(first.pin.uri, intent.uri);
      assert.equal(first.pin.retained, true);
      assert.equal(first.pin.sha256, intent.sha256);
    }
    const journalAfterFirst = await executor.journal(operationId);
    assert.equal(journalAfterFirst?.state, "confirmed");
    assert.equal(adds.length, 1, "exactly one pin add for the first content");
    // Confirmation required independent retrieval: a gateway fetch happened.
    assert(
      requests.some((r) => r.startsWith("GET https://gateway.pinata.cloud/ipfs/") || r.startsWith("GET https://ipfs.filebase.io/ipfs/")),
      "no independent public retrieval observed",
    );

    // The lost reply: the provider commits the pin but the response never
    // arrives. The operation must go uncertain and reconcile the same pin
    // without any second non-idempotent add.
    const audio2 = new Uint8Array(audio.length);
    audio2.set(audio);
    audio2[audio2.length - 1] = 1;
    const intent2 = await preparePin(audio2, "audio/mpeg");
    const operationId2 = "0x" + randomBytes(32).toString("hex");
    dropNextAdd = true;
    const addsBeforeLoss = adds.length;
    const lost = await executor.pin(operationId2, grant, intent2, audio2, "execute");
    assert.equal(lost.state, "uncertain", "a lost provider reply must not confirm");
    assert.equal(adds.length, addsBeforeLoss + 1, "exactly one add attempt reached the provider");
    assert.equal((await executor.journal(operationId2))?.state, "uncertain");

    const reconciled = await executor.pin(operationId2, grant, intent2, audio2, "reconcile");
    assert.equal(reconciled.state, "confirmed", "the original operation must reconcile to confirmed");
    assert.equal(
      adds.filter((a) => a.cid === intent2.uri.slice(7)).length,
      1,
      "reconciliation repeated the non-idempotent add",
    );

    // An unknown operation in reconcile mode is absent, never a fabrication.
    const unknown = await executor.pin(
      "0x" + randomBytes(32).toString("hex"),
      grant,
      intent2,
      audio2,
      "reconcile",
    );
    assert.equal(unknown.state, "absent");

    // A bucket whose list is longer than 1 MiB stops nothing, however the
    // provider answers the question about one file.
    for (const [index, shape] of (["asked file only", "always the whole list"] as const).entries()) {
      large = shape;
      const next = new Uint8Array(audio);
      next[next.length - 1] = 2 + index;
      const nextIntent = await preparePin(next, "audio/mpeg");
      const stored = await executor.pin("0x" + randomBytes(32).toString("hex"), grant, nextIntent, next, "execute");
      assert.equal(stored.state, "confirmed", shape);
      assert.equal(adds.filter((a) => a.cid === nextIntent.uri.slice(7)).length, 1);
      assert.deepEqual(await vault.recheckActive(), { state: "ok" });
    }
    const checked = (await vault.status())!.observation;
    assert.equal(checked.outcome, "ok");
    assert.equal(checked.pinCount, undefined, "a list that was not read to its end has no count");
    large = undefined;

    // The credential plaintext never reaches the journal bytes.
    const journalBytes = await readFile(join(root, "pins", "community-pin-journal", "pin-journal.sqlite"));
    assert.equal(
      journalBytes.includes(Buffer.from(token)),
      false,
      "credential plaintext found in the journal database",
    );

    await executor.close();

  },
);
