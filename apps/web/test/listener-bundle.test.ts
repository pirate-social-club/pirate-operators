import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  appendFile,
  chmod,
  cp,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rename,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { buildListenerBundle } from "../scripts/build-listener-bundle.ts";
import { verifyListenerArchive } from "../scripts/lib/listener-archive.ts";
import {
  listenerInventory,
  type ListenerInventory,
} from "../scripts/lib/listener-bundle.ts";
import { packListenerSite } from "../scripts/lib/listener-site.ts";
import { sha256Hex } from "../scripts/lib/release.ts";

// Ways the host-side .eth packer can fail a community:
// 1. It needs something a host lacks: Git, package.json, node_modules or Vite.
// 2. Two builds or two packs of one release give different bytes, so nobody
//    can check the archive.
// 3. A changed, extra or linked bundle file is packed, or the bundle vouches
//    for itself with a rewritten inventory or release.json.
// 4. The page names another site or community, or a title the host chose.
// 5. It overwrites an earlier archive, leaves half of one behind, or lets
//    other accounts read or change one.
// 6. The page grows past the initial JavaScript limit unnoticed.

const sourceCommit = "b".repeat(40);
const canonicalOrigin = "https://music.example";
const expectedCommunityId = "0x" + "2".repeat(64);

test("the shipped packer makes one reproducible .eth archive from pinned files only", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "listener-bundle-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const [first, second] = await Promise.all(
    ["first", "second"].map((name) =>
      buildListenerBundle({ sourceCommit, outDir: join(root, name) }),
    ),
  );
  assert.equal(first.inventorySha256, second.inventorySha256);
  assert.equal(first.packerSha256, second.packerSha256);

  const host = join(root, "host");
  await mkdir(host);
  const pack = (bundle: string, out: string, change: Record<string, string> = {}) => {
    const options = {
      bundle,
      "inventory-sha256": first.inventorySha256,
      version: first.version,
      "source-commit": sourceCommit,
      "canonical-origin": canonicalOrigin,
      "expected-community-id": expectedCommunityId,
      "out-dir": join(host, out),
      ...change,
    };
    return spawnSync(
      process.execPath,
      [
        join(bundle, "pack-listener.mjs"),
        ...Object.entries(options).flatMap(([key, value]) => [`--${key}`, value]),
      ],
      // An empty PATH: the packer can start no other program.
      { cwd: host, encoding: "utf8", env: { PATH: "" } },
    );
  };
  // Outside the checkout, so no node_modules folder is above it.
  const copies = await Promise.all(
    [first, second].map(async (built, index) => {
      const copy = join(host, `bundle-${index}`);
      await cp(built.outDir, copy, { recursive: true });
      return copy;
    }),
  );
  const packs = copies.map((copy, index) => pack(copy, `out-${index}`));
  for (const result of packs) assert.equal(result.status, 0, result.stderr);
  assert.equal(packs[0].stdout, packs[1].stdout);
  const receipt = JSON.parse(packs[0].stdout);
  const car = await readFile(join(host, "out-0/car/site.car"));
  assert.ok(car.equals(await readFile(join(host, "out-1/car/site.car"))));
  assert.equal(receipt.carSha256, sha256Hex(car));
  assert.ok(receipt.initialJsGzipBytes <= 100_000);

  const index = await readFile(join(host, "out-0/site/index.html"), "utf8");
  assert.ok(index.includes("<title>music.example</title>"));
  assert.ok(index.includes('property="og:title" content="music.example"'));
  assert.ok(index.includes(expectedCommunityId));

  const inventory = JSON.parse(
    await readFile(join(copies[0], "inventory.json"), "utf8"),
  ) as ListenerInventory;
  const refuses = async (
    reason: RegExp,
    change?: (bundle: string) => Promise<unknown>,
    options?: Record<string, string>,
  ) => {
    const bundle = await mkdtemp(join(host, "changed-"));
    await cp(copies[0], bundle, { recursive: true });
    await change?.(bundle);
    const result = pack(bundle, "refused", options);
    assert.equal(result.status, 1);
    assert.equal(result.stdout, "");
    assert.match(result.stderr, reason);
    assert.ok(!(await readdir(host)).includes("refused"));
  };
  await refuses(/bundle_assets_mismatch/, (dir) =>
    appendFile(join(dir, inventory.entry), "\n"),
  );
  await refuses(/bundle_assets_mismatch/, (dir) =>
    writeFile(join(dir, "app/extra.js"), "extra"),
  );
  await refuses(/unsupported file type/, async (dir) => {
    const asset = join(dir, inventory.styles[0]);
    await rm(asset);
    await symlink(join(copies[0], inventory.styles[0]), asset);
  });
  for (const part of ["app", "inventory.json"])
    await refuses(/bundle_link_refused/, async (dir) => {
      await rename(join(dir, part), join(dir, "moved"));
      await symlink("moved", join(dir, part));
    });
  await symlink(copies[0], join(host, "linked"));
  assert.match(pack(join(host, "linked"), "refused").stderr, /bundle_link_refused/);
  await refuses(/bundle_writable_by_others/, (dir) => chmod(join(dir, "app"), 0o775));
  // The bundle cannot rewrite its own inventory to match a changed file.
  await refuses(/bundle_inventory_mismatch/, async (dir) => {
    await writeFile(join(dir, inventory.entry), "changed");
    const assets = inventory.assets.map((asset) =>
      asset.path === inventory.entry
        ? { ...asset, bytes: 7, sha256: sha256Hex("changed") }
        : asset,
    );
    await writeFile(
      join(dir, "inventory.json"),
      JSON.stringify({ ...inventory, assets }, null, 2) + "\n",
    );
  });
  await refuses(/bundle_identity_mismatch/, undefined, { version: "9.9.9+bbbbbbbb" });
  await refuses(/bundle_identity_mismatch/, undefined, { "source-commit": "c".repeat(40) });
  await refuses(/https/i, undefined, { "canonical-origin": "http://music.example" });
  await refuses(/community_id/, undefined, { "expected-community-id": "0x12" });

  const repeated = spawnSync(
    process.execPath,
    [join(copies[0], "pack-listener.mjs"), "--version", "1", "--version", "2"],
    { encoding: "utf8", env: { PATH: "" } },
  );
  assert.match(repeated.stderr, /duplicate_option/);

  assert.equal((await stat(join(host, "out-0"))).mode & 0o777, 0o700);
  const again = pack(copies[0], "out-0");
  assert.equal(again.status, 1);
  assert.match(again.stderr, /EEXIST/);
  assert.ok(car.equals(await readFile(join(host, "out-0/car/site.car"))));

  // A self-consistent archive with another entry still fails the pinned facts.
  const other = join(host, "other");
  await mkdir(other);
  await packListenerSite({
    outDir: other,
    config: {
      schema: "pirate.listener-entrance-config/1",
      canonicalOrigin,
      expectedCommunityId,
    },
    version: first.version,
    sourceCommit,
    sourceTreeDirty: false,
    client: {
      entry: inventory.entry,
      preloads: [],
      styles: [],
      assets: new Map([[inventory.entry, Buffer.from("changed")]]),
    },
  });
  const pins = { canonicalOrigin, expectedCommunityId, sourceCommit };
  await verifyListenerArchive(other, pins);
  await assert.rejects(
    verifyListenerArchive(other, { ...pins, release: inventory }),
    /listener_assets_mismatch/,
  );
});

// The builder on main at 884ce951, before it shared this packing code, made
// the same archive, apart from the page's policy: since then img-src names the
// site, for its pictures. A new value changes the .eth page of every
// community, so change it only on purpose. The packer above and the
// release builder both write their archive with packListenerSite.
test("the packing code makes the archive that the earlier builder made", async (t) => {
  const outDir = await mkdtemp(join(tmpdir(), "listener-parity-"));
  t.after(() => rm(outDir, { recursive: true, force: true }));
  const { carRecord } = await packListenerSite({
    outDir,
    config: {
      schema: "pirate.listener-entrance-config/1",
      canonicalOrigin,
      expectedCommunityId,
    },
    version: "0.0.1+bbbbbbbb",
    sourceCommit,
    sourceTreeDirty: false,
    client: {
      entry: "/app/entry-1.js",
      preloads: ["/app/part-1.js"],
      styles: ["/app/style-1.css"],
      assets: new Map([
        ["/app/entry-1.js", Buffer.from('import "./part-1.js";\n')],
        ["/app/part-1.js", Buffer.from("export const part = 1;\n")],
        ["/app/style-1.css", Buffer.from("body{margin:0}\n")],
      ]),
    },
  });
  assert.equal(
    carRecord.rootCid,
    "bafybeia4nx5tdnjgwqhxbnfck3bgzrxocswqtggzmgs7wbtelrljaylcpy",
  );
  assert.equal(
    carRecord.carSha256,
    "dd9e8618d66db40d71e7ed89c3453d11a6ee85bcc1ac242f6140d46f86a0857c",
  );
});

test("a bundle above the initial JavaScript limit is refused", () => {
  let seed = "a";
  const random = Array.from({ length: 4_000 }, () => (seed = sha256Hex(seed)));
  const entry = "/app/assets/entry.js";
  assert.throws(
    () =>
      listenerInventory({
        version: "test",
        sourceCommit,
        client: {
          entry,
          preloads: [],
          styles: [],
          assets: new Map([[entry, Buffer.from(random.join(""))]]),
        },
      }),
    /initial_js_budget_exceeded/,
  );
});
