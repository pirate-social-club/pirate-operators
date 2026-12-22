// How the operator command could go wrong:
//  1. it runs with missing, unknown or unreviewed arguments or another config
//  2. an error prints a path, an answer, a token or a stack instead of a code
//  3. an unconfirmed or foreign database reply is taken as a result
//  4. a readback runs for the wrong action, or without its credential
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { hashJson } from "../packages/community/common.ts";
import { database } from "../harness/managed-install-cloud.ts";
import { recoveryCommand, type OpenInstallation } from "../harness/recognition-recovery-cli.ts";
import { html, minutes, stallFixture, type StallFixture } from "./recognition-stall-fixture.ts";

const wrong = `0x${"1".repeat(64)}`;
/** The command as an operator starts it, in its own process. */
const command = (...args: string[]) => new Promise<{ code: unknown; stdout: string; stderr: string }>(done => {
  const { ACRCLOUD_CATALOG_TOKEN: _, ...env } = process.env;
  execFile(process.execPath, ["harness/recognition-recovery-cli.ts", ...args], { env: { ...env, NODE_NO_WARNINGS: "1" } },
    (error, stdout, stderr) => done({ code: error?.code ?? 0, stdout, stderr }));
});

test("the command refuses incomplete or unreviewed input with one code and nothing else", { timeout: 120_000 }, async t => {
  const root = await mkdtemp(join(tmpdir(), "recognition-cli-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const config = { packageDir: join(root, "private-package"), profileHash: wrong }, path = join(root, "config.json"), open = join(root, "open.json");
  await writeFile(path, JSON.stringify(config), { mode: 0o600 });
  await writeFile(open, JSON.stringify(config), { mode: 0o644 });
  const reviewed = ["--config", path, "--commitment", hashJson(config)];
  for (const [args, code] of [
    [[], "recognition_recovery_arguments_required"],
    [["--action", "recognition-inspect"], "recognition_recovery_arguments_required"],
    [["--action", "recognition-clear", ...reviewed], "recognition_recovery_arguments_required"],
    [["--action", "recognition-resolve", ...reviewed], "recognition_recovery_arguments_required"],
    [["--action", "recognition-adopt", ...reviewed, "--evidence", wrong], "recognition_recovery_arguments_required"],
    [["--action", "recognition-readback", ...reviewed, "--reservation", wrong], "recognition_recovery_arguments_required"],
    [["--action", "recognition-inspect", ...reviewed, "--force"], "recognition_recovery_unconfirmed"],
    [["--action", "recognition-inspect", "--config", path, "--commitment", wrong], "install_intent_changed"],
    [["--action", "recognition-inspect", "--config", open, "--commitment", hashJson(config)], "recognition_recovery_unconfirmed"],
    [["--action", "recognition-inspect", ...reviewed], "recognition_recovery_unconfirmed"],
  ] as Array<[string[], string]>) {
    const result = await command(...args);
    assert.deepEqual(result, { code: 1, stdout: "", stderr: JSON.stringify({ error: code }) + "\n" }, args.join(" "));
  }
});

type Wire = { sql: string; params: string[] } | { batch: { sql: string; params: string[] }[] };
async function session(s: StallFixture, change: (results: Record<string, unknown>[]) => unknown = r => r) {
  const row = (await s.read("installation"))[0]!, opened: string[] = [], pairs: unknown[] = [], listed: string[] = [];
  const db = database(async (wire: Wire) => {
    const entries = "batch" in wire ? wire.batch : [wire];
    const results = await s.f.db.batch(entries.map(x => s.f.db.prepare(x.sql).bind(...x.params)));
    return change(results.map(r => ({ ...r, meta: { ...r.meta, served_by_primary: true } })));
  });
  const open: OpenInstallation = async (_config, action, reviewed) => {
    opened.push(action);
    pairs.push(reviewed);
    return { db, installation: { profile: s.f.profile, binding: s.f.binding,
      journal: { epoch: String(row.journal_epoch), restoreAnchorSha256: String(row.restore_anchor_sha256) } } as never };
  };
  const transport = { async request(request: Request) { listed.push(request.method); return Response.json({ data: [...s.f.files.values()] }); } };
  return { opened, pairs, listed, open, transport };
}

test("the command inspects, reads back and adopts through the remote database adapter", { timeout: 120_000 }, async t => {
  const root = await mkdtemp(join(tmpdir(), "recognition-cli-")), s = await stallFixture();
  t.after(async () => { await s.f.dispose(); await rm(root, { recursive: true, force: true }); });
  const config = { reviewed: true }, path = join(root, "config.json");
  await writeFile(path, JSON.stringify(config), { mode: 0o600 });
  s.upload.push(async request => {
    const form = await request.formData(), title = String(form.get("title"));
    s.f.files.set(title, { id: 9, bucket_id: 123, title, acr_id: "custom-9", state: 1, user_defined: JSON.parse(String(form.get("user_defined"))) });
    return html(409);
  });
  const song = await s.song();
  await s.f.runShared(song.id);
  await s.f.runRecording(String((await s.read("recordings"))[0]!.recording_id));
  s.clock.offset += minutes(11);
  const live = await session(s), token = "explicit-operator-token";
  const run = (action: string, extra: string[] = [], environment: Record<string, string> = { ACRCLOUD_CATALOG_TOKEN: token }, open = live.open) =>
    recoveryCommand(["--action", action, "--config", path, "--commitment", hashJson(config), ...extra],
      { open, transport: live.transport, environment, now: s.now }) as Promise<Record<string, unknown>>;
  const inspected = await run("recognition-inspect", [], {});
  assert.deepEqual([inspected.action, inspected.status, inspected.reason], ["recognition-inspect", "blocked", "catalog_effect_uncertain"]);
  await assert.rejects(run("recognition-readback", [], {}), { code: "recognition_recovery_catalog_token_required" });
  assert.deepEqual(live.listed, []);
  const seen = await run("recognition-readback");
  assert.deepEqual([seen.status, seen.reservationId], ["adoptable", song.id]);
  assert.ok(!JSON.stringify(seen).includes(token));
  const reviewed = ["--reservation", song.id, "--evidence", String(seen.evidenceSha256)];
  await assert.rejects(run("recognition-resolve", reviewed), { code: "recognition_recovery_evidence_changed" });

  const before = await s.saved();
  const reply = (change: Parameters<typeof session>[1]) => session(s, change).then(x => x.open);
  for (const change of [
    (r: Record<string, unknown>[]) => r.map(x => ({ ...x, meta: { ...x.meta as object, served_by_primary: false } })),
    (r: Record<string, unknown>[]) => r.map(x => ({ ...x, success: false })),
    (r: Record<string, unknown>[]) => r.slice(1),
    (r: Record<string, unknown>[]) => r.map(x => ({ ...x, results: null })),
    () => null,
    () => ({ error: "html" }),
  ]) for (const action of ["recognition-inspect", "recognition-adopt"])
    await assert.rejects(run(action, action === "recognition-adopt" ? reviewed : [], undefined, await reply(change)), { code: "install_d1_unconfirmed" });
  const foreign = await reply(r => r.map(x => ({ ...x, results: (x.results as object[]).map(row => "journal_epoch" in row ? { ...row, journal_epoch: wrong } : row) })));
  await assert.rejects(run("recognition-adopt", reviewed, undefined, foreign), { code: "recognition_recovery_installation_changed" });
  assert.deepEqual(await s.saved(), before);

  const adopted = await run("recognition-adopt", reviewed);
  // Only a changing action hands the reviewed pair to the launcher's digest check.
  assert.deepEqual(live.pairs.at(-1), { reservation: song.id, evidence: seen.evidenceSha256 });
  assert.deepEqual(live.opened.map((action, index) => [action, live.pairs[index] !== undefined]),
    live.opened.map(action => [action, /resolve|adopt/.test(action)]));
  assert.deepEqual([adopted.alreadyAdopted, (await s.read("recordings"))[0]!.state], [false, "processing"]);
  assert.equal((await run("recognition-adopt", reviewed)).alreadyAdopted, true);
  assert.deepEqual([...new Set(live.listed)], ["GET"]);
});
