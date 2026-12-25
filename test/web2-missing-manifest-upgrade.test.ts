import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { createDisposableInstallationFixture, runOperatorCli } from "./fixtures/web2-upgrade-installation.ts";

test("only the old manifest failure with independent community proof permits an upgrade", { timeout: 300_000 }, async t => {
  const f = await createDisposableInstallationFixture(t, { seedPost: false });
  const stops = (await f.docker.readState()).counts.stop, file = join(f.root, "old-feed-error");
  for (const failure of ["public_post_block_changed", "wrong-site", "public_ipfs_unavailable"]) {
    await writeFile(file, failure);
    const expectedPostId = failure === "public_ipfs_unavailable" ? `0x${"21".repeat(32)}` as const : undefined;
    await f.writeCliConfig({ readback: { timeoutMs: 5000, expectedPostId } });
    const refused = await runOperatorCli(f.cliConfigPath, "upgrade");
    assert.notEqual(refused.exitCode, 0, failure);
    assert.match(refused.stderr, failure === "wrong-site"
      ? /web2_upgrade_baseline_community_mismatch/ : /web2_upgrade_baseline_community_unavailable/);
    assert.equal((await f.docker.readState()).counts.stop, stops);
  }
  await writeFile(file, "public_ipfs_unavailable");
  await f.writeCliConfig();
  const result = await runOperatorCli(f.cliConfigPath, "upgrade");
  assert.equal(result.exitCode, 0, result.stderr);
  const receipt = JSON.parse(await readFile(join(f.dirs.plan, "web2-upgrade-completed.json"), "utf8"));
  assert.equal(receipt.predecessorBaseline.emptyFeed, "public_ipfs_unavailable");
});
