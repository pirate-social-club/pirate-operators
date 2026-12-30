// A lost upload reply, host status read or scheduled recovery could publish a
// preparing Live after both files disappear. A cached refusal could also keep
// the same confirmed playlist private once the original evidence is restored.
import assert from "node:assert/strict";
import test from "node:test";
import { keccak256, toHex } from "viem";
import { hashText } from "../packages/community/common.ts";
import { communityLiveApi, liveFeedPosts } from "../services/community-live.ts";
import { createSwarmLiveTransport, publicationConfiguration } from "../services/community-live-swarm.ts";
import { CURRENT_RETURN, permitDigest } from "../services/return-marker.ts";
import { communityRuntime } from "./community-runtime.ts";
import { plansFolder, returnFiles, returnPermit } from "./fixtures/return-files.ts";

test("a released Live still needs the return files at first public admission", async t => {
  const { db, media, dispose } = await communityRuntime();
  t.after(dispose);
  const hex = (digit: string, size = 32) => `0x${digit.repeat(size * 2)}` as const;
  const communityId = hex("1"), origin = "https://community.invalid", hostWallet = hex("2", 20);
  const owner = hex("3", 20), payer = hex("4", 20), order = hex("5"), token = "a".repeat(64);
  const hold = { schema: "pirate.community-return-hold/1" as const, returnId: "b".repeat(64), copySha256: "c".repeat(64) };
  const files = returnFiles(hold);
  let present = true;
  const env = {
    DB: db, MEDIA: media, UPGRADE_HOLD: plansFolder(name => present ? files(name) : undefined),
    LIVE_HOST_WALLET: hostWallet, LIVE_PAID_OWNER: owner, LIVE_SWARM_NODE_URL: "https://writer.invalid",
    LIVE_SWARM_GATEWAY_URL: "https://gateway.invalid", LIVE_SWARM_FEED_PRIVATE_KEY: hashText("offline Live fixture").slice(2),
  };
  await db.batch([
    db.prepare("INSERT INTO community_accounts VALUES('host',?,1)").bind(hex("6")),
    db.prepare("INSERT INTO credential_bindings VALUES('binding','host','moss',6343,?,1)").bind(hostWallet),
    db.prepare("INSERT INTO community_sessions VALUES(?,?,?,'host','binding','csrf',?)")
      .bind(hashText(token), communityId, origin, Date.now() + 172_800_000),
    db.prepare("INSERT INTO karaoke_state VALUES(?,?)").bind(CURRENT_RETURN,
      JSON.stringify({ ...hold, permitSha256: permitDigest(returnPermit(hold)) })),
    db.prepare("INSERT INTO karaoke_state VALUES(?,'{}')").bind(`communityReturn:${hold.returnId}:broadcasts`),
  ]);
  const config = publicationConfiguration(env);
  assert.ok(config && "paidOwner" in config);
  const pending: Promise<unknown>[] = [];
  let interrupt = true;
  const liveTransport = createSwarmLiveTransport(db, media, config, {
    recoverOnStart: false,
    waitUntil(job) {
      if (interrupt) throw new Error("fixture interrupted after journal commit");
      pending.push(job);
    },
  });
  t.after(() => liveTransport.close());
  const headers = { origin, cookie: "__Host-community_session=" + token, "x-csrf-token": "csrf",
    "x-live-capture": crypto.randomUUID() };
  const call = async (path: string, method = "GET", body?: string) => {
    const response = await communityLiveApi(new Request(origin + "/api/live/" + path, { method, body,
      headers: { ...headers, ...(body && { "content-type": method === "PUT" ? "application/octet-stream" : "application/json",
        "content-length": String(body.length) }) } }), env, { origin, communityId },
    (value, status = 200) => Response.json(value, { status }), async () => ({ ports: { liveTransport } }), Date.now, {
      owner,
      // Synthetic finalized purchase. No provider or wallet.
      async read({ accountId, setupId }) {
        const now = Date.now();
        return { accountId, hostWallet, owner, payer, order, tx: hex("7"), total: "2097152", chainId: 100, finalized: true,
          community: communityId, setup: keccak256(toHex(JSON.stringify([communityId, setupId]))),
          batch: keccak256(`0x${payer.slice(2).padStart(64, "0")}${order.slice(2)}`),
          verifiedAt: now, observedAt: now, fundedUntilMs: now + 604_800_000 };
      },
    });
    assert.ok(response?.ok);
    return response.json();
  };
  const { setup } = await call("setup", "POST", JSON.stringify({ requestId: crypto.randomUUID(), title: "Live" })) as { setup: { id: string } };
  const { broadcast } = await call("setup/" + setup.id + "/go-live", "POST") as { broadcast: { id: string; postId: string } };
  const path = "broadcast/" + broadcast.id;
  const feed = async () => (await liveFeedPosts(db, media, communityId)).map(post => post.postId);
  async function stillPrivate() {
    assert.equal(await db.prepare("SELECT admission_state FROM live_broadcasts WHERE broadcast_id=?")
      .bind(broadcast.id).first("admission_state"), "preparing");
    assert.deepEqual(await feed(), []);
  }
  await stillPrivate();
  present = false;
  const playlist = '#EXTM3U\n#EXT-X-TARGETDURATION:1\n#EXT-X-MAP:URI="init.m4s"\n#EXTINF:1,\nsegment-1.m4s\n';
  for (const [file, bytes] of [["init.m4s", "init"], ["segment-1.m4s", "media"], ["live.m3u8", playlist]] as const)
    await assert.rejects(call(path + "/file/" + file, "PUT", bytes), /fixture interrupted after journal commit/);
  // Simulate the other publisher's durable confirmations before the retry.
  const confirmed = await db.prepare(`UPDATE live_swarm_publication_events SET status='confirmed',reference=?,confirmed_at_ms=?
    WHERE broadcast_id=? AND status='pending'`).bind("d".repeat(64), Date.now(), broadcast.id).run();
  assert.equal(confirmed.meta.changes, 3);
  interrupt = false;
  await call(path + "/file/live.m3u8", "PUT", playlist);
  await Promise.all(pending);
  await stillPrivate();
  await call(path);
  await stillPrivate();
  await db.prepare("UPDATE live_broadcasts SET broadcast_json=json_set(broadcast_json,'$.hostCapture.lastAtMs',0) WHERE broadcast_id=?")
    .bind(broadcast.id).run();
  const scheduled = createSwarmLiveTransport(db, media, config, {
    recoverOnStart: false, scheduledPrivate: { deadlineMs: Date.now() + 15_000 },
  });
  t.after(() => scheduled.close());
  await scheduled.recover();
  await stillPrivate();
  present = true;
  await scheduled.recover();
  assert.deepEqual(await feed(), [broadcast.postId]);
  present = false;
  await call(path);
  assert.deepEqual(await feed(), [broadcast.postId]);
});
