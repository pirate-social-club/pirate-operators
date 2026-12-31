// Every guarded step trusts this check. Each way to lose the lock has to be a
// rejection with its own reason, nothing may be remembered between two checks,
// and no refusal may leave a file open.
import assert from "node:assert/strict";
import { chmod, link, mkdir, mkdtemp, readdir, readFile, realpath, rename, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { acquireWeb2ServiceControl } from "../deploy/linux/web2-service-lease.ts";

test("a lost service lock is refused for its own reason until it is back", async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "lease-held-")));
  t.after(() => rm(root, { recursive: true, force: true }));
  const control = join(root, "control");
  await mkdir(control, { mode: 0o700 });
  const { lease, closeControl } = await acquireWeb2ServiceControl(control, "lease-held", { ownerKind: "web2-service" });
  const lock = join(control, "active-web2-service.json"), aside = join(root, "aside"), bytes = await readFile(lock);
  const same = Buffer.from(bytes);
  same[same.length - 2]! ^= 1;
  const changed = { message: /^web2_service_control_changed/ }, notPrivate = { message: /^backend_private_file_required/ };
  const moved = (place: () => Promise<unknown>) => async () => {
    await rename(lock, aside);
    await place();
    return async () => { await rm(lock, { recursive: true, force: true }); await rename(aside, lock); };
  };
  const inPlace = (value: Buffer) => async () => { await writeFile(lock, value); return () => writeFile(lock, bytes); };
  const cases: [string, () => Promise<() => Promise<unknown>>, { message: RegExp } | { code: string }][] = [
    ["another file with equal bytes", moved(() => writeFile(lock, bytes, { mode: 0o600 })), changed],
    ["other bytes of the same length", inPlace(same), changed],
    ["shorter", inPlace(bytes.subarray(1)), changed],
    ["empty", inPlace(Buffer.alloc(0)), changed],
    ["too large", inPlace(Buffer.alloc(65537)), { message: /^backend_file_changed/ }],
    ["a link to the lock itself", moved(() => symlink(aside, lock)), { message: /^backend_file_not_canonical/ }],
    ["a folder", moved(() => mkdir(lock, { mode: 0o700 })), notPrivate],
    ["a second name", async () => { await link(lock, aside); return () => rm(aside); }, notPrivate],
    ["readable by others", async () => { await chmod(lock, 0o644); return () => chmod(lock, 0o600); }, notPrivate],
    ["gone", moved(async () => {}), { code: "ENOENT" }],
  ];
  await lease.assertHeld();
  const open = async () => (await readdir("/proc/self/fd")).length, before = await open();
  for (const [name, lose, reason] of cases) {
    const back = await lose();
    for (let i = 0; i < 20; i++) {
      // A caller has to get a promise, also for a refusal.
      const held = lease.assertHeld();
      assert(held instanceof Promise);
      await assert.rejects(held, reason, name);
    }
    await back();
    await lease.assertHeld();
  }
  assert.equal(await open(), before, "files left open");

  // The operation lease is asked first, and a closed control before both.
  const operation = join(lease.directory, "active-operation.json"), text = await readFile(operation);
  const wrong = Buffer.from(text);
  wrong[wrong.length - 2]! ^= 1;
  await writeFile(operation, wrong);
  await chmod(lock, 0o644);
  await assert.rejects(lease.assertHeld(), { message: /^backend_custody_file_changed/ });
  await writeFile(operation, text);
  await assert.rejects(lease.assertHeld(), notPrivate);
  await chmod(lock, 0o600);
  await lease.assertHeld();
  await closeControl();
  await assert.rejects(lease.assertHeld(), { message: /^web2_service_control_closed/ });
});
