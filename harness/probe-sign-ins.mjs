// Throwaway: the live host of the karaoke suite, signed in to again and again.
import { spawn } from "node:child_process";
const flags = process.argv.slice(2), origin = "http://localhost:4180";
const host = spawn(process.execPath, [...flags, "karaoke-e2e/live-host.ts"], {
  cwd: "apps/web", env: { ...process.env, KARAOKE_RESULTS_V2: "1" }, stdio: ["ignore", "inherit", "inherit"] });
let up = false;
for (let i = 0; i < 180 && !up; i++) { up = await fetch(origin + "/__fixture/manifest").then((r) => r.ok, () => false); if (!up) await new Promise((r) => setTimeout(r, 500)); }
if (!up) { host.kill(); throw Error("host not ready"); }
const post = (path, body) => fetch(origin + path, { method: "POST", headers: { "content-type": "application/json", origin }, body: JSON.stringify(body) });
const end = Date.now() + 240_000, seen = {};
let count = 0;
while (Date.now() < end) {
  const learner = String(5 + (count % 6));
  const { address } = await (await post("/__fixture/sign", { learner, kind: "address" })).json();
  const c = await post("/api/auth/challenge", { address }), challenge = await c.json();
  let step = `challenge ${c.status} ${challenge.error ?? ""}`;
  if (c.ok) {
    const { signature } = await (await post("/__fixture/sign", { learner, kind: "message", message: challenge.message })).json();
    const v = await post("/api/auth/verify", { id: challenge.id ?? challenge.challengeId, signature });
    step = `verify ${v.status} ${(await v.json()).error ?? ""}`;
  }
  count++;
  if (!seen[step]) console.log(`first at sign-in ${count}: ${step}`);
  seen[step] = (seen[step] ?? 0) + 1;
  if (Object.values(seen).length > 1 && count > 1 && !step.includes(" 200") && seen[step] >= 5) break;
}
console.log("RESULT", JSON.stringify(flags), count, JSON.stringify(seen));
host.kill();
process.exitCode = Object.keys(seen).every((k) => k.startsWith("verify 200")) ? 0 : 1;
