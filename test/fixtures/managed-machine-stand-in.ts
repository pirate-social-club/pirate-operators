// Lab only. Stands in for harness/managed-machine.ts in the test's temporary
// tree. Like the real launcher it has a child in its own process group. The
// config file selects what it does. It proves nothing about the real launcher.
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { lstat, readFile, rename, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { parseArgs } from "node:util";

const { values } = parseArgs({ options: {
  action: { type: "string" }, config: { type: "string" }, commitment: { type: "string" },
  project: { type: "string" }, signer: { type: "string" },
  "infisical-url": { type: "string" }, "infisical-environment": { type: "string" },
} });
const { mode, log } = JSON.parse(await readFile(values.config!, "utf8")) as { mode: string; log: string };
const key = await readFile(values.signer!);
const dumps = [/^Max core file size +(\S+) +(\S+)/m.exec(await readFile("/proc/self/limits", "utf8"))!.slice(1),
  (await readFile("/proc/self/coredump_filter", "utf8")).trim()].flat();

const ignore = "for (const s of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(s, () => {});";
if (mode === "stubborn") for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const) process.on(signal, () => {});
const child = spawn(process.execPath,
  ["-e", (mode === "stubborn" ? ignore : "") + "console.log('ready'); setInterval(() => {}, 1000);"],
  { stdio: ["ignore", "pipe", "ignore"] });
await once(child.stdout, "data");

// This one leaves the process group and keeps the output pipe open. It ends
// itself after a minute in case the test cannot stop it.
const escaped = mode !== "escaped" ? undefined : spawn(process.execPath, ["-e", "setTimeout(() => {}, 60000);"],
  { detached: true, stdio: ["ignore", "inherit", "ignore"] }).pid;
if (mode === "extra") await writeFile(join(dirname(values.signer!), "unexpected"), "synthetic");

await writeFile(log + ".partial", JSON.stringify({
  pids: [process.pid, child.pid], escaped, dumps, action: values.action, commitment: values.commitment, project: values.project,
  site: values["infisical-url"], environment: values["infisical-environment"],
  signer: values.signer, env: Object.keys(process.env).sort(), keySha256: createHash("sha256").update(key).digest("hex"),
  fileMode: (await lstat(values.signer!)).mode & 0o777, folderMode: (await lstat(dirname(values.signer!))).mode & 0o777,
}));
await rename(log + ".partial", log);

// Each ending leaves the child running and tries to leak the key.
const secret = key.toString("base64");
const sealed = JSON.stringify({ action: "seal", commitment: values.commitment, targetDigest: "0x" + "3".repeat(64),
  sealDigest: "0x" + "4".repeat(64), note: secret });
function end(stream: NodeJS.WriteStream, text: string, code: number) {
  stream.write(text + "\n", () => process.exit(code));
}
if (mode === "signed") process.stdout.write(sealed + "\n"); // It reports a result but never ends.
else if (["success", "escaped", "extra"].includes(mode)) end(process.stdout, sealed, 0);
else if (mode === "refuse") end(process.stderr, JSON.stringify({ error: "machine_approval_required" }), 1);
else if (mode === "noisy") end(process.stderr, "failed with " + secret, 1);
else if (mode === "unclear") end(process.stdout, secret, 0);
