commit cfd96d447c1bcce75b111f121bc5fd23a31cc489
Author: learning_results_coordinator <learning-results-coordinator@localhost>
Date:   Tue Dec 29 01:35:59 2026 +0400

    Keep the song board quick with many members
    
    Three queries could use the index on namespace and network, which are the
    same in every sign-in, and then read all sign-ins or learners once per
    member. A board of 2,000 members took seconds. Each member is now looked up
    by account or by address.
    
    Co-Authored-By: Claude Opus 5.6 <noreply@anthropic.com>

diff --git a/services/launch-days.ts b/services/launch-days.ts
index 2d0b31806..4fc8276a8 100644
--- a/services/launch-days.ts
+++ b/services/launch-days.ts
@@ -79,12 +79,14 @@ export function songBoardAuthority(
 ) {
   const { communityId } = deployment.directoryProfile;
   return launchAuthority(db, deployment, async () => {
+    // CROSS JOIN keeps SQLite on this order: each learner's sign-in by its address.
+    // The other way round it reads all learners once per sign-in.
     const rows = await db.prepare(
       `SELECT b.account_id,b.binding_id,b.subject,a.author_id,
          CASE WHEN NOT ${isHeldProfileText("p.community_id", "p.account_id")} THEN p.display_name END AS name
        FROM (SELECT DISTINCT json_extract(value,'$.learner') AS learner FROM karaoke_state
          WHERE key>=? AND key<? AND json_extract(value,'$.postId')=?) d
-       JOIN credential_bindings b ON b.namespace='moss' AND b.network=6343 AND b.subject=d.learner
+       CROSS JOIN credential_bindings b ON b.namespace='moss' AND b.network=6343 AND b.subject=d.learner
        JOIN community_accounts a ON a.account_id=b.account_id
        LEFT JOIN community_profiles p ON p.account_id=a.account_id AND p.community_id=?`,
     ).bind(...range(launchDayPrefix(songOf(deployment))), postId, communityId)
diff --git a/services/launch-leaderboard-host.ts b/services/launch-leaderboard-host.ts
index 561beae48..dfd58ac3c 100644
--- a/services/launch-leaderboard-host.ts
+++ b/services/launch-leaderboard-host.ts
@@ -47,14 +47,18 @@ const changed = "launch_snapshot_unavailable";
 
 type Bound = Pick<LaunchEntry, "accountId" | "bindingId" | "learner">;
 
+// Every binding has the same namespace and network. The plus keeps SQLite from
+// choosing the index on those two, which reads all bindings once per member.
+const mossBinding = "+b.namespace='moss' AND +b.network=6343";
+
 /** Whether each account is blocked. Refuses unless every one has exactly this binding. */
 async function blocks(db: D1Database, members: readonly Bound[]) {
   const accounts = [...new Set(members.map(member => member.accountId))];
   const rows = await db.prepare(
     `SELECT b.account_id,b.binding_id,b.subject,${isBlocked("b.account_id")} AS blocked
-     FROM json_each(?) e JOIN credential_bindings b ON b.account_id=e.value
+     FROM json_each(?) e CROSS JOIN credential_bindings b ON b.account_id=e.value
      JOIN community_accounts a ON a.account_id=b.account_id
-     WHERE b.namespace='moss' AND b.network=6343`,
+     WHERE ${mossBinding}`,
   ).bind(JSON.stringify(accounts)).all<{ account_id: string; binding_id: string; subject: string; blocked: number }>();
   const found = new Map(rows.results.map(row => [row.account_id, row]));
   insist(rows.success && rows.results.length === accounts.length && found.size === accounts.length &&
@@ -184,7 +188,7 @@ async function stillReadable(
        AND NOT EXISTS (
          SELECT 1 FROM json_each(?) e WHERE NOT EXISTS (
            SELECT 1 FROM credential_bindings b JOIN community_accounts a ON a.account_id=b.account_id
-           WHERE b.account_id=json_extract(e.value,'$.accountId') AND b.namespace='moss' AND b.network=6343
+           WHERE b.account_id=json_extract(e.value,'$.accountId') AND ${mossBinding}
            GROUP BY b.account_id HAVING count(*)=1 AND b.binding_id=json_extract(e.value,'$.bindingId')
              AND b.subject=json_extract(e.value,'$.learner')
              AND ${isBlocked("b.account_id")}=json_extract(e.value,'$.blocked')
diff --git a/test/launch-leaderboard-host.test.ts b/test/launch-leaderboard-host.test.ts
index 2f59a0e95..6b86c74a7 100644
--- a/test/launch-leaderboard-host.test.ts
+++ b/test/launch-leaderboard-host.test.ts
@@ -611,6 +611,33 @@ test("a withdrawn song's Dance takes no other dance's place in the round", async
   assert.deepEqual(warnings, []);
 });
 
+test("a song's board stays quick with thousands of members", async t => {
+  const { count, board, db, sqlite } = await installed(t);
+  // An installed site has this second index on the bindings too.
+  await sqlite.exec(`CREATE INDEX learning_authority_credential_subject
+    ON credential_bindings(namespace,network,subject COLLATE NOCASE)`);
+  await count(launchAt * 1000);
+  await count();
+  let from = 1;
+  for (const members of [300, 2000, 5000]) {
+    const more = "WITH RECURSIVE n(i) AS (SELECT ? UNION ALL SELECT i+1 FROM n WHERE i<?) ";
+    const add = (sql: string) => db.prepare(more + sql).bind(from, members - 1).run();
+    await add("INSERT INTO community_accounts SELECT 'many-'||i,'0x'||printf('%064x',i+1000),0 FROM n");
+    await add("INSERT INTO credential_bindings SELECT 'tie-'||i,'many-'||i,'moss',6343,'0xc'||printf('%039x',i),0 FROM n");
+    await add(`INSERT INTO karaoke_state SELECT substr(d.key,1,length(d.key)-64)||printf('%064x',i),
+      json_set(d.value,'$.learner','0xc'||printf('%039x',i),'$.id','0x'||printf('%064x',i)) FROM n
+      JOIN (SELECT key,value FROM karaoke_state WHERE key LIKE 'launchDay:v1:%' ORDER BY key DESC LIMIT 1) d`);
+    from = members;
+    const started = performance.now();
+    const { rows } = await board();
+    const took = performance.now() - started;
+    t.diagnostic(`board of ${members} members: ${Math.round(took)} ms`);
+    assert.equal(rows.length, 8);
+    // Well above the usual time, far below one that grows with the square of the members.
+    assert.ok(took < members / 2 + 250, `${members} members took ${Math.round(took)} ms`);
+  }
+});
+
 test("many members cost the board no more questions than one", async t => {
   const { count, board, db, sqlite } = await installed(t);
   await count(launchAt * 1000);
