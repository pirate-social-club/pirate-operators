// Runs the digest command on synthetic records. Expected values come from
// hand-written canonical text or from the host's separate digest code.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { symlink } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { canonicalDigest } from "../deploy/linux/installed-records.ts";
import { jpeg } from "./fixtures/community-image.ts";
import { launchFiles, refused, runLaunch } from "./fixtures/launch-cli.ts";
import { renewalFixture } from "./fixtures/web2-publishing-renewal.ts";

const SCRIPT = "launch-digest.ts";

test("a record's canonical digest ignores layout and differs from its file checksum", async (t) => {
  const files = await launchFiles(t);
  const expected = "0x" + createHash("sha256").update('{"a":"é","b":[true,null,1.5],"c":{"x":1,"y":2}}').digest("hex");
  const first = await files.text("first.json", '{ "c": {"y":2, "x":1}, "b": [true, null, 1.50], "a": "é" }\n');
  const second = await files.text("second.json", '{"a":"é","c":{"x":1,"y":2},"b":[true,null,1.5]}');
  assert.notEqual(first.sha256, second.sha256);
  for (const file of [first, second]) {
    const result = await runLaunch(SCRIPT, ["record", "--file", file.path, "--sha256", file.sha256]);
    assert.equal(result.code, 0, result.stderr);
    assert.deepEqual(JSON.parse(result.stdout), { ok: true, fileSha256: file.sha256, canonicalDigest: expected });
  }
});

test("the digest command refuses unreviewed, shared, linked or unreadable input without printing it", async (t) => {
  const files = await launchFiles(t);
  const good = await files.json("good.json", { note: "synthetic-private-text" });
  const open = await files.text("open.json", "{}", 0o644);
  const broken = await files.text("broken.json", "synthetic-private-text");
  const list = await files.json("list.json", ["synthetic-private-text"]);
  const link = join(files.directory, "link.json");
  await symlink(good.path, link);
  const record = (path: string, sha256: string) => ["record", "--file", path, "--sha256", sha256];
  for (const [args, code] of [
    [record(good.path, "0".repeat(64)), "launch_input_digest_mismatch"],
    [record(good.path, good.sha256.slice(0, 8)), "launch_input_digest_not_supplied"],
    [record(open.path, open.sha256), "backend_private_file_required"],
    [record(link, good.sha256), "backend_file_not_canonical"],
    [record(broken.path, broken.sha256), "launch_input_invalid_json"],
    [record(list.path, list.sha256), "launch_input_invalid_json"],
    [record(join(files.directory, "absent.json"), good.sha256), "launch_file_missing"],
    [["record", "--file", good.path], "launch_arguments_invalid"],
    [[...record(good.path, good.sha256), "--file", open.path], "launch_arguments_invalid"],
    [[...record(good.path, good.sha256), "--key", good.path], "launch_arguments_invalid"],
    [["other"], "launch_arguments_invalid"],
  ] as const) assert.deepEqual(await runLaunch(SCRIPT, args), refused(code));
});

test("draftDigest is the host's draft digest, keeps images and is tied to the saved plan", async (t) => {
  const files = await launchFiles(t), f = await renewalFixture();
  const planOf = (draft: object) => ({ schema: "pirate.linux-web2-install-plan/1", planId: "synthetic-plan", draft });
  const run = (file: { path: string; sha256: string }, id: string, digest: string) =>
    runLaunch(SCRIPT, ["draft", "--file", file.path, "--sha256", file.sha256, "--plan-id", id, "--plan-digest", digest]);

  const withImages = { ...f.draft, images: { publish: true, avatar: jpeg, cover: jpeg } };
  const digests = new Set<string>();
  for (const [name, draft] of [["plain", f.draft], ["images", withImages]] as const) {
    const plan = planOf(draft), planDigest = canonicalDigest(plan);
    const saved = await files.json(`${name}.json`, f.host.sign(plan));
    const result = await run(saved, plan.planId, planDigest);
    assert.equal(result.code, 0, result.stderr);
    const printed = JSON.parse(result.stdout) as { draftDigest: string };
    assert.deepEqual(printed, { ok: true, fileSha256: saved.sha256, planId: plan.planId, planDigest,
      draftDigest: "0x" + canonicalDigest(draft) });
    digests.add(printed.draftDigest);
  }
  assert.equal(digests.size, 2);

  const plan = planOf(f.draft), planDigest = canonicalDigest(plan);
  const saved = await files.json("saved.json", f.host.sign(plan));
  assert.deepEqual(await run(saved, "another-plan", planDigest), refused("launch_plan_changed"));
  assert.deepEqual(await run(saved, plan.planId, "a".repeat(64)), refused("launch_plan_changed"));
  assert.deepEqual(await run(saved, plan.planId, "0x" + planDigest), refused("launch_plan_digest_invalid"));
  const changed = { ...f.host.sign(plan), body: planOf({ ...f.draft, name: "Changed" }) };
  assert.deepEqual(await run(await files.json("changed.json", changed), plan.planId, planDigest),
    refused("launch_plan_changed"));
  assert.deepEqual(await run(await files.json("body.json", plan), plan.planId, planDigest), refused("invalid_fields"));
});
