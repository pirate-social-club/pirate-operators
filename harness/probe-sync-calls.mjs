// Throwaway: how often Miniflare's synchronous and asynchronous D1 calls fail.
import { Miniflare } from "miniflare";
const mf = new Miniflare({ modules: true, script: "export default {fetch(){return new Response('x')}}", compatibilityDate: "2026-07-30", d1Databases: ["DB"] });
let db = await mf.getD1Database("DB");
await db.prepare("CREATE TABLE t(a)").run();
const end = Date.now() + 200_000, errors = {};
let sync = 0, async = 0, shown = 0;
const failed = (kind, error) => {
  const text = `${kind}: ${error?.name} ${error?.code ?? ""} ${String(error?.message).split("\n")[0]}`;
  errors[text] = (errors[text] ?? 0) + 1;
  if (shown++ < 3) console.log("ERROR", kind, error);
};
let broken = 0;
while (Date.now() < end && broken < 3) {
  let bound;
  try { for (let i = 0; i < 20; i++) { bound = db.prepare("SELECT ? AS a").bind(i); sync += 2; } }
  catch (error) { failed(`sync call ${sync}`, error); broken++; continue; }
  try { await Promise.all([bound.first(), db.batch([bound, bound])]); async += 2; }
  catch (error) { failed("async", error); }
}
console.log("RESULT", JSON.stringify({ sync, async, errors }));
await mf.dispose();
