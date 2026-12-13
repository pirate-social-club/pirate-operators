import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { listenerDocuments } from "../scripts/build-listener.ts";
import { packDirectory } from "../scripts/lib/car.ts";
import { verifyListenerArchive } from "../scripts/lib/listener-archive.ts";
import { sha256Hex } from "../scripts/lib/release.ts";

const pins = {
  canonicalOrigin: "https://community.example",
  expectedCommunityId: "0x" + "2".repeat(64),
  sourceCommit: "b".repeat(40),
};
const config = {
  schema: "pirate.listener-entrance-config/1" as const,
  canonicalOrigin: pins.canonicalOrigin,
  expectedCommunityId: pins.expectedCommunityId,
};

test("inherited Git selectors and site titles refuse publication before building", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "listener-env-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const cli = fileURLToPath(
    new URL("../scripts/check-listener-publication.ts", import.meta.url),
  );
  for (const key of [
    "GIT_DIR",
    "GIT_WORK_TREE",
    "GIT_INDEX_FILE",
    "LISTENER_SITE_TITLE",
  ]) {
    const result = spawnSync(
      process.execPath,
      [
        cli,
        "--source-commit",
        pins.sourceCommit,
        "--canonical-origin",
        pins.canonicalOrigin,
        "--expected-community-id",
        pins.expectedCommunityId,
        "--out-dir",
        join(root, "release"),
      ],
      {
        cwd: root,
        encoding: "utf8",
        env: {
          PATH: process.env.PATH,
          TMPDIR: process.env.TMPDIR,
          [key]: "unexpected",
        },
      },
    );
    assert.equal(result.status, 1);
    assert.equal(result.stdout, "");
    assert.match(
      result.stderr,
      new RegExp("publication_environment_refused:" + key),
    );
  }
});

test("repacked listener documents must still match the independently pinned identity and policy", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "listener-car-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const site = join(dir, "site");
  const car = join(dir, "car");
  await mkdir(join(site, "app"), { recursive: true });
  await mkdir(join(site, "not-found"));
  await mkdir(car);
  const identity = { mode: "listener", ...pins };
  const release = JSON.stringify({
    schema: "pirate.web-release/1",
    ...identity,
    version: "test",
    sourceTreeDirty: false,
  });
  await writeFile(join(site, "app/release.json"), release);
  const { index, notFound } = listenerDocuments(config);
  assert.ok(index.includes("<title>community.example</title>"));
  assert.ok(index.includes('property="og:title" content="community.example"'));
  const repack = async (html: string, fallback = notFound) => {
    await writeFile(join(site, "index.html"), html);
    await writeFile(join(site, "not-found/index.html"), fallback);
    const packed = await packDirectory(site);
    await writeFile(join(car, "site.car"), packed.car);
    await writeFile(
      join(car, "car.json"),
      JSON.stringify({
        schema: "pirate.web-car/1",
        ...identity,
        release: "test",
        releaseManifestSha256: sha256Hex(release),
        carBytes: packed.car.byteLength,
        carSha256: packed.carSha256,
        rootCid: packed.rootCid,
      }),
    );
    return packed.rootCid;
  };
  const root = await repack(index);
  assert.equal((await verifyListenerArchive(dir, pins)).rootCid, root);
  await writeFile(join(car, "site.car"), "changed");
  await assert.rejects(
    verifyListenerArchive(dir, pins),
    /listener_archive_mismatch/,
  );
  for (const html of [
    index.replace(pins.expectedCommunityId, "0x" + "9".repeat(64)),
    index.replace(
      '"canonicalOrigin":"https://community.example"',
      '"canonicalOrigin":"https://other.example"',
    ),
    index.replace(
      "connect-src 'self' https://community.example",
      "connect-src *",
    ),
    index.replace("media-src 'self' https://community.example", "media-src *"),
    index.replace(
      "<head>",
      '<head><script id="pirate-listener-config" type="application/json">{}</script>',
    ),
    index.replace("<title>community.example", "<title>Injected"),
  ]) {
    assert.notEqual(await repack(html), root);
    await assert.rejects(
      verifyListenerArchive(dir, pins),
      /listener_document_mismatch/,
    );
  }
  assert.notEqual(
    await repack(
      index,
      notFound.replace(pins.expectedCommunityId, "0x" + "8".repeat(64)),
    ),
    root,
  );
  await assert.rejects(
    verifyListenerArchive(dir, pins),
    /listener_document_mismatch/,
  );
});
