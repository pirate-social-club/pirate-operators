import assert from "node:assert/strict";
import { chmod, link, mkdtemp, readFile, realpath, rename, rm, symlink, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { acquireOperation, processIdentity } from "../deploy/linux/backend-state.ts";

async function lease(t: TestContext) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "lease-")));
  t.after(() => rm(root, { recursive: true, force: true }));
  const self = await processIdentity(process.pid);
  const held = await acquireOperation(root, "operation-1", "00000000-0000-4000-8000-000000000001", { kind: "test" }, self!.pidNamespace);
  return { root, held, path: join(root, "active-operation.json") };
}

test("an untouched lease stays held, also when checked many times at once", async t => {
  const { held } = await lease(t);
  await held.assertHeld();
  await Promise.all(Array.from({ length: 50 }, () => held.assertHeld()));
});

const changes: Record<string, (path: string, root: string) => Promise<void>> = {
  "a removed file": path => unlink(path),
  "other content": async path => writeFile(path, (await readFile(path, "utf8")).replace("operation-1", "operation-2")),
  "added content": async path => writeFile(path, "\n", { flag: "a" }),
  "an oversized file": path => writeFile(path, Buffer.alloc(65537)),
  "the same bytes in another file": async (path, root) => {
    await writeFile(join(root, "copy"), await readFile(path), { mode: 0o600 });
    await rename(join(root, "copy"), path);
  },
  "a file others can read": path => chmod(path, 0o640),
  "a second name for the file": (path, root) => link(path, join(root, "second")),
  "a link in its place": async (path, root) => {
    await rename(path, join(root, "moved"));
    await symlink(join(root, "moved"), path);
  },
};
for (const [name, change] of Object.entries(changes)) test("a lease is lost with " + name, async t => {
  const { root, held, path } = await lease(t);
  await held.assertHeld();
  await change(path, root);
  await assert.rejects(held.assertHeld());
  await assert.rejects(held.record("after", {}));
});
