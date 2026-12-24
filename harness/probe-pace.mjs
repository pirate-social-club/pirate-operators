// Never merge. Gives the stand-ins of the setup test the durations recorded on 24 December, ten times faster.
import { readFileSync, writeFileSync } from "node:fs";
const file = "test/launch-break.test.ts", mark = "  const run = () => setup ? runSetup(";
let text = readFileSync(file, "utf8");
if (text.split(mark).length !== 2) throw Error("mark");
text = text.replace(mark, `  const PACE = 10, pause = (ms: number) => new Promise<void>(done => setTimeout(done, ms / PACE));
  const cost: Record<string, number> = { disarm: 30000, observe: 9900, "observe-inclusion": 11600, "arm-service": 26000, plan: 11000,
    "launch-registration-export": 3900, "launch-key-custody": 2050, "launch-digest": 315, "launch-terms": 270, "managed-registration-cli": 430,
    "launch-recognition-check": 465, package: 1780, intent: 810, catalog: 2450, inventory: 9450, names: 2340, "launch-journal-values": 525,
    "launch-deploy": 42800, "init-seal": 25800, "attach-health": 19800 };
  losses = 0;
  const plain = { ...ports }, marks: Record<string, number> = {}; let sentAt = 0;
  const at = (name: string) => { marks[name] ??= Date.now(); };
  ports.wait = pause;
  ports.command = async (name, args, capture) => {
    const action = args.includes("--action") ? args[args.indexOf("--action") + 1]! : name === "launch-managed-login" ? args[2]! : args[0]!;
    await pause(cost[name] ?? cost[action] ?? 0);
    if (action === "observe") return { phase: "dispatched", review };
    return plain.command(name, args, capture);
  };
  ports.approvals = async plan => { await pause(500); const s = await plain.approvals(plan);
    return { ...s, has: async a => { await pause(250); return s.has(a); }, read: async a => { await pause(250); return s.read(a); } }; };
  ports.host = async (p, action, data) => {
    await pause(action === "stage" ? 3500 : 300);
    if (action !== "registration") { const row = await plain.host(p, action, data); if (action === "stage") at("staged"); return row; }
    if (!sentAt) { sentAt = Date.now(); }
    if (Date.now() - sentAt < 8000 / PACE) return { state: "waiting", sent: true };
    at("consumed");
    for (;;) { const row = await plain.host(p, action, data); if (row.state === "consumed") return row; }
  };
  t.after(() => console.log("PACED registration on the server to packet staged, seconds: " + ((marks.staged! - sentAt) * PACE / 1000 - 8).toFixed(1)));
` + mark);
text = text.replace('const kept = scenario === "close-slow"', 'const kept = true || scenario === "close-slow"');
writeFileSync(file, text);
