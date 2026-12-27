import assert from "node:assert/strict";
import { cp, mkdir, mkdtemp, readdir, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { TestContext } from "node:test";
import { Miniflare } from "miniflare";
import { placeCommunityReturn } from "../../deploy/linux/community-return-files.ts";
import { settleCommunity } from "../../deploy/linux/community-return-settle.ts";
import { createPublicResults } from "../../services/public-song-feed.ts";
import { web2FirstSongFixture } from "./web2-first-song.ts";

function open(data: string) {
  return new Miniflare({
    modules: true, script: "export default {fetch(){throw Error('unused')}}",
    compatibilityDate: "2026-08-06",
    d1Databases: ["DB"], d1Persist: join(data, "db"),
    r2Buckets: ["MEDIA"], r2Persist: join(data, "objects"),
  });
}

/** Simulate an already opened copy. Only the local chain and simulated services
 * survive. The returned app reads the files that placement actually wrote. */
export async function songSite(t: TestContext) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "withdrawal-")));
  const source = join(root, "source"), opened = join(root, "opened"), state = join(root, "state");
  let runtime = open(source);
  let close: (() => Promise<void>) | undefined;
  t.after(async () => {
    await close?.();
    await runtime.dispose();
    await rm(root, { recursive: true, force: true });
  });
  const f = await web2FirstSongFixture({
    runtime, http: true, authorizationVersion: 2, nativeOriginal: true,
    matchAudio: true, evidenceDirectory: join(root, "trace"),
  });
  close = f.close;
  const app = f.application;
  const reopen = async (data: string) => {
    runtime = open(data);
    await app.rebind(runtime);
    app.env.PUBLIC_RESULTS = createPublicResults();
  };

  async function snapshot() {
    await runtime.dispose();
    await mkdir(opened, { mode: 0o700 });
    await cp(source, join(opened, "state/data"), { recursive: true });
    // Placement takes SQLite files without their WAL sidecars. Flush the
    // copied stores while the source is closed, as an opened archive would be.
    const copied = join(opened, "state/data");
    for (const name of await readdir(copied, { recursive: true })) {
      if (!name.endsWith(".sqlite")) continue;
      const db = new DatabaseSync(join(copied, name));
      try { db.exec("PRAGMA wal_checkpoint(TRUNCATE)"); } finally { db.close(); }
    }
    await reopen(source);
  }

  async function restore() {
    await runtime.dispose();
    for (const folder of ["opened/keys", "opened/setup/public", "opened/state/wizard",
      "keys", "setup/public", "state/maintenance", "state/data", "state/plans", "state/service", "state/wizard"])
      await mkdir(join(root, folder), { recursive: true, mode: 0o700 });
    await writeFile(join(opened, "setup/public/identities.json"), "{}");
    await writeFile(join(opened, "state/wizard/web2-wizard-original.json"), JSON.stringify({
      schema: "pirate.web2-wizard-original/1", revision: 1, phase: "running",
      enrollment: { operations: [{ kind: "registration", state: "consumed" }] },
    }));
    await placeCommunityReturn({
      opened, copySha256: "a".repeat(64), state, keys: join(root, "keys"), setup: join(root, "setup"),
    });
    const data = join(state, "data"), directory = join(data, "db");
    const databases = (await readdir(directory, { recursive: true })).filter(name => {
      if (!name.endsWith(".sqlite")) return false;
      const db = new DatabaseSync(join(directory, name), { readOnly: true });
      try {
        return db.prepare("SELECT 1 FROM sqlite_schema WHERE name='publication_jobs'").get();
      } finally { db.close(); }
    });
    assert.equal(databases.length, 1);
    settleCommunity(join(directory, databases[0]!));
    await reopen(data);
  }
  return { f, snapshot, restore };
}
