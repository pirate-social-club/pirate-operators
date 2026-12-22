// The deploy reply is one JSON line on stdout and nothing on stderr. These tests
// run the library layers in a child process and check that its logs stay out.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { promisify } from "node:util";
import { refusalReason, type ChildResult } from "../harness/launch-deploy.ts";
import { ownedManagedPackageDependencies } from "../harness/managed-install-dependencies.ts";

const { modules } = await ownedManagedPackageDependencies();
const REPLY = '{"action":"deploy"}\n';
const child = `
const [modules, stackUrl, library, mode] = process.argv.slice(1);
const load = (path) => import(modules + path);
const E = await load("/effect/dist/Effect.js");
const Logger = await load("/effect/dist/Logger.js");
const Layer = await load("/effect/dist/Layer.js");
// The stand-in logs while its layer is built, then adds a console logger beside
// the caller's own, as Alchemist/Runtime.js does.
const standIn = () => Layer.unwrap(E.flatMap(E.log("marker-build"), () =>
  E.map(Logger.CurrentLoggers, (current) => Logger.layer([
    ...[...current].filter((logger) => logger !== Logger.defaultLogger),
    Logger.make(({ message }) => { console.log(message); console.error(message); }),
  ]))));
const layer = library === "real" ? (await load("/alchemy/lib/Alchemist/index.js")).layer() : standIn();
const program = E.gen(function* () {
  yield* E.log("marker-apply");
  yield* E.logError("marker-error");
  return "deploy";
});
const action = mode === "quiet"
  ? await (await import(stackUrl)).runQuiet(E, Logger, layer, program)
  : await E.runPromise(program.pipe(E.provide(layer), E.scoped));
process.stdout.write(JSON.stringify({ action }) + "\\n");
`;

async function run(library: "real" | "stand-in", mode: "quiet" | "before") {
  const home = await mkdtemp(join(tmpdir(), "deploy-quiet-"));
  try {
    return await promisify(execFile)(process.execPath, ["--input-type=module", "-e", child,
      modules, new URL("../harness/managed-install-stack.ts", import.meta.url).href, library, mode],
      { cwd: home, timeout: 60_000, env: { PATH: "/usr/bin:/bin", TMPDIR: home, HOME: home, ALCHEMY_HOME: home,
        CI: "true", DO_NOT_TRACK: "1", NO_COLOR: "1" } });
  } finally { await rm(home, { recursive: true, force: true }); }
}

for (const library of ["stand-in", "real"] as const) {
  test(library + " layer: the composition used before the fix leaks its logs", async () => {
    const { stdout, stderr } = await run(library, "before");
    assert.match(stdout + stderr, /marker-apply/);
    assert.ok(stdout !== REPLY || stderr !== "");
  });
  test(library + " layer: runQuiet leaves only the reply", async () => {
    const { stdout, stderr } = await run(library, "quiet");
    assert.equal(stdout, REPLY);
    assert.equal(stderr, "");
  });
}

const commitment = ("0x" + "ab".repeat(32)) as `0x${string}`;
const receipt = JSON.stringify({ action: "deploy", commitment }) + "\n";
const accepted: ChildResult = { ok: true, exited: true, stdout: receipt, stderr: "" };

test("an exact receipt is accepted", () => assert.equal(refusalReason(accepted, commitment), null));

const raw = "PRIVATE-TEXT";
const refused: [string, Partial<ChildResult>, string][] = [
  ["killed", { ok: false, exited: false, stdout: "", stderr: raw }, "child_killed"],
  ["nonzero exit", { ok: false, stdout: "", stderr: '{"error":"install_unconfirmed"}\n' }, "nonzero_exit"],
  ["text on stderr", { stderr: raw }, "stderr_not_empty"],
  ["log line before the receipt", { stdout: raw + "\n" + receipt }, "stdout_not_single_json_line"],
  ["two JSON lines", { stdout: receipt + receipt }, "stdout_not_single_json_line"],
  ["no output", { stdout: "" }, "stdout_not_single_json_line"],
  ["not an object", { stdout: "null\n" }, "receipt_mismatch"],
  ["extra field", { stdout: JSON.stringify({ action: "deploy", commitment, note: raw }) }, "receipt_mismatch"],
  ["other action", { stdout: JSON.stringify({ action: "health", commitment }) }, "receipt_mismatch"],
  ["other commitment", { stdout: JSON.stringify({ action: "deploy", commitment: "0x" + "cd".repeat(32) }) }, "receipt_mismatch"],
];
for (const [name, change, reason] of refused)
  // Exact equality with a fixed code also proves that no child text is returned.
  test("refusal: " + name, () => assert.equal(refusalReason({ ...accepted, ...change }, commitment), reason));
