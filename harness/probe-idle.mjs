// Throwaway: database calls on connections that have been idle for some seconds.
import { Miniflare } from "miniflare";
const mf = new Miniflare({ modules: true, script: "export default {fetch(){return new Response('x')}}", compatibilityDate: "2026-07-30", d1Databases: ["DB"] });
const db = await mf.getD1Database("DB");
await db.prepare("CREATE TABLE t(a)").run();
const statement = db.prepare("SELECT 1 AS a");
await statement.first();
const end = Date.now() + 200_000, table = {};
let shown = 0, turn = Number(process.argv[2]);
while (Date.now() < end) {
  const idle = 4000 + 100 * (turn++ % 17);
  await Promise.allSettled(Array.from({ length: 8 }, () => statement.first()));
  await new Promise((r) => setTimeout(r, idle));
  const row = (table[idle] ??= { calls: 0, failed: 0 });
  // One database call that waits in Node, then eight that do not.
  try { row.calls++; db.prepare("SELECT 2 AS a"); } catch (error) { row.failed++; if (shown++ < 2) console.log("ERROR sync", idle, error); }
  for (const answer of await Promise.allSettled(Array.from({ length: 8 }, () => statement.first()))) {
    row.calls++;
    if (answer.status === "rejected") { row.failed++; if (shown++ < 2) console.log("ERROR async", idle, answer.reason); }
  }
}
console.log("RESULT", JSON.stringify(table));
await mf.dispose();
