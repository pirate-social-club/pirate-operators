// Whether the authors of a page of clips are active is asked once for the whole
// page, on every request. Guarded here: a blocked author who stays visible on a
// warm page, an answer that differs from the one per account, and one query per
// clip coming back.
import assert from "node:assert/strict";
import test from "node:test";
import {
  activeCommunityAccount,
  activeCommunityAccounts,
} from "../services/dance-private-catalogue.ts";
import { chainUnreachable } from "../services/public-chain-watch.ts";
import { PublicResultStore } from "../services/public-result-store.ts";
import { publishedClips } from "./fixtures/published-clips.ts";

test("a warm page asks once about its authors and hides a blocked one at once", { timeout: 240_000 }, async (t) => {
  const { f, ids, owner } = await publishedClips(4);
  t.after(f.close);
  const { env, db } = f.application,
    accountOf = async (role: string) => {
      const known = (await db.prepare("SELECT account_id FROM community_accounts").all<{ account_id: string }>()).results;
      await f.login(role);
      const { results } = await db.prepare("SELECT account_id FROM community_accounts").all<{ account_id: string }>(),
        added = results.filter((row) => !known.some((old) => old.account_id === row.account_id));
      assert.equal(added.length, 1, "a new account signed in");
      return added[0]!.account_id;
    },
    other = await accountOf("other"),
    third = await accountOf("controller"),
    theirs = [ids[1]!, ids[3]!],
    ours = [ids[0]!, ids[2]!];
  for (const id of theirs)
    await db
      .prepare("UPDATE community_media SET account_id=?1,body=json_set(body,'$.accountId',?1) WHERE id=?2")
      .bind(other, id)
      .run();

  const now = Date.now(),
    refreshes: Promise<unknown>[] = [];
  env.PUBLIC_RESULTS = new PublicResultStore({
    now: () => now,
    unreachable: chainUnreachable,
    places: { playback: 8, clips: 2 },
  });
  env.LIVE_WAIT_UNTIL = (work) => { refreshes.push(work); };
  const feed = async () => {
    const chain = f.chain.rpcMethods.length,
      response = await f.application.fetch("/api/media/feed"),
      text = await response.text();
    assert.equal(response.status, 200, text);
    return {
      ids: (JSON.parse(text) as { items: { id: string }[] }).items.map((item) => item.id),
      chainReads: f.chain.rpcMethods.length - chain,
    };
  };
  await feed(); // Brings the song index up to the chain.
  assert.deepEqual((await feed()).ids, ids);
  await Promise.all(refreshes);
  assert.deepEqual(await feed(), { ids, chainReads: 0 });

  // The clips' rows (one) and the state of the songs (three, in one batch) are read
  // before and after the kept page is taken, and the authors once. None of these
  // depends on how many clips or authors there are.
  await t.test("with at most 9 queries, one of them about the authors", async () => {
    const queries: string[] = [];
    const counted = <T extends object>(target: T): T =>
      new Proxy(target, {
        get(from, name) {
          const value: unknown = Reflect.get(from, name);
          if (typeof value !== "function") return value;
          return (...args: unknown[]) => {
            if (name === "prepare") queries.push(String(args[0]));
            const result: unknown = Reflect.apply(value, from, args);
            return name === "withSession" ? counted(result as object) : result;
          };
        },
      });
    env.DB = counted(db);
    try {
      assert.deepEqual(await feed(), { ids, chainReads: 0 });
    } finally {
      env.DB = db;
    }
    assert.equal(queries.filter((sql) => sql.includes("credential_bindings")).length, 1);
    assert.ok(queries.length <= 9, queries.join("\n"));
  });

  await t.test("a blocked author is gone at the very next request, and only that one", async () => {
    const giveTo = (account: string) =>
      db.prepare("UPDATE credential_bindings SET account_id=? WHERE binding_id=?").bind(account, binding_id).run();
    // The author's wallet binding is taken away; the third account has two now.
    const { binding_id } = (await db
      .prepare("SELECT binding_id FROM credential_bindings WHERE account_id=?")
      .bind(other)
      .first<{ binding_id: string }>())!;
    await giveTo(third);
    assert.deepEqual(await feed(), { ids: ours, chainReads: 0 });
    const clip = await f.application.fetch(`/api/media/${theirs[0]}/playback`, { headers: { cookie: owner.cookie } });
    assert.deepEqual([clip.status, await clip.json()], [410, { error: "media_unavailable" }]);
    await giveTo(other);
    assert.deepEqual(await feed(), { ids, chainReads: 0 });
  });

  await t.test("the owner's block hides all videos of the account, and its end brings them back", async () => {
    const controller = await f.login("controller"),
      author = (await db.prepare("SELECT author_id FROM community_accounts WHERE account_id=?")
        .bind(other).first<string>("author_id"))!,
      block = async (blocked: boolean) => {
        const answer = await controller.write("/api/profile/operator/block/" + author, "POST",
          JSON.stringify({ blocked }), { "content-type": "application/json" });
        assert.deepEqual([answer.status, await answer.json()], [200, { blocked }]);
      },
      play = () => f.application.fetch(`/api/media/${theirs[0]}/playback`);
    // A hundred newer videos of that account, as many as Home reads in one go.
    await db.prepare(`WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<100)
      INSERT INTO community_media(id,community_id,account_id,request_id,revision,state,purpose,expires_at,ready_at,body)
      SELECT 'many-'||i,community_id,account_id,'many_'||i,revision,state,purpose,expires_at,ready_at+60000+i,
        json_set(body,'$.id','many-'||i,'$.requestId','many_'||i,'$.readyAt',ready_at+60000+i)
      FROM n,community_media WHERE id=?`).bind(theirs[0]).run();
    await block(true);
    assert.deepEqual(await feed(), { ids: ours, chainReads: 0 });
    await db.prepare("DELETE FROM community_media WHERE id LIKE 'many-%'").run();
    const clip = await play();
    assert.deepEqual([clip.status, await clip.json()], [410, { error: "media_unavailable" }]);

    // Ways blocked-viewer playback can fail:
    // 1. A signed-in blocked member gets 403 for another active member's public clip on GET or HEAD.
    // 2. Treating them as anonymous exposes a blocked author's hidden clip, a private recording, or /api/media.
    const blockedViewer = await f.login("other");
    for (const warm of [true, false]) {
      const savedStore = env.PUBLIC_RESULTS;
      if (!warm) env.PUBLIC_RESULTS = undefined;
      try {
        for (const method of ["GET", "HEAD"] as const) {
          const watched = await f.application.fetch(`/api/media/${ours[0]}/playback`, {
            method,
            headers: { cookie: blockedViewer.cookie },
          });
          assert.equal(watched.status, 200, `blocked viewer ${method} warm=${warm}`);
        }
        const ownHidden = await f.application.fetch(`/api/media/${theirs[0]}/playback`, {
          headers: { cookie: blockedViewer.cookie },
        });
        assert.deepEqual(
          [ownHidden.status, await ownHidden.json()],
          [410, { error: "media_unavailable" }],
        );
      } finally {
        env.PUBLIC_RESULTS = savedStore;
      }
    }
    const privateId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
    await db
      .prepare(
        `INSERT INTO community_media(id,community_id,account_id,request_id,revision,state,purpose,expires_at,ready_at,body)
        SELECT ?1,community_id,?2,'private_clip',revision,'ready','private-review',expires_at,ready_at,
          json_set(json_remove(body,'$.publicationConsent','$.publicSong','$.videoPost'),'$.id',?1,'$.accountId',?2,'$.requestId','private_clip','$.purpose','private-review')
        FROM community_media WHERE id=?3`,
      )
      .bind(privateId, other, ours[0])
      .run();
    try {
      for (const path of [`/api/media/${privateId}/playback`, "/api/media"]) {
        const refused = await f.application.fetch(path, {
          headers: { cookie: blockedViewer.cookie },
        });
        assert.deepEqual(
          [refused.status, await refused.json()],
          [403, { error: "account_blocked" }],
          path,
        );
      }
    } finally {
      await db.prepare("DELETE FROM community_media WHERE id=?").bind(privateId).run();
    }

    await block(false);
    assert.deepEqual(await feed(), { ids, chainReads: 0 });
    assert.equal((await play()).status, 200);
  });

  await t.test("the answer for many accounts is the one each of them gets alone", async () => {
    // The real table refuses another namespace or network; a copy without its
    // checks shows that both questions follow the same rule.
    await db.batch([
      db.prepare("CREATE TABLE test_accounts(account_id TEXT)"),
      db.prepare("CREATE TABLE test_bindings(account_id TEXT,namespace TEXT,network INTEGER)"),
      db.prepare("INSERT INTO test_accounts VALUES('good'),('twice'),('unbound'),('namespace'),('network'),('Case')"),
      db.prepare(`INSERT INTO test_bindings VALUES('good','moss',6343),('twice','moss',6343),('twice','moss',6343),
        ('namespace','other',6343),('network','moss',1),('Case','moss',6343),('no-account','moss',6343)`),
    ]);
    const copy = {
      prepare: (sql: string) =>
        db.prepare(sql.replace("community_accounts", "test_accounts").replace("credential_bindings", "test_bindings")),
    } as D1Database;
    const asked = ["good", "good", "twice", "unbound", "namespace", "network", "Case", "case", "no-account", "unknown", ""],
      active = await activeCommunityAccounts(copy, asked);
    for (const accountId of asked)
      assert.equal(active.has(accountId), await activeCommunityAccount(copy, { accountId }), accountId);
    assert.deepEqual([...active].sort(), ["Case", "good", "twice"]);
    assert.equal((await activeCommunityAccounts(copy, [])).size, 0);
  });
});
