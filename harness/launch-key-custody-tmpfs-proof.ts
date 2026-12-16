// Separate proof of the custody command at its live place, /dev/shm, with
// disposable keys, a synthetic store file and the seal stand-in. Run it only
// after the sitting and only when the reviewer asks for it. It is outside test/
// and its name matches no test pattern, so no default run includes it. Without
// the exact option below it does nothing.
import test from "node:test";
import { custodyLab } from "../test/fixtures/launch-key-custody-lab.ts";

const CONFIRM = "--use-live-folder-with-disposable-keys";

if (process.argv.length !== 3 || process.argv[2] !== CONFIRM) {
  process.stderr.write(JSON.stringify({ error: "tmpfs_proof_not_confirmed" }) + "\n");
  process.exitCode = 2;
} else {
  // Setup refuses if the live folder already exists.
  test("the live place holds one disposable key for one run and is empty afterwards", async (t) => {
    const s = await custodyLab(t, "live-tmpfs");
    await t.test("success", () => s.sealSucceeds());
    for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const)
      await t.test(signal, () => s.interrupt(signal, "wait"));
    await t.test("a leftover folder blocks the next start", () => s.leftoverBlocks());
    t.diagnostic(JSON.stringify({ schema: "pirate.launch-key-custody-tmpfs-proof/1", folder: s.folder,
      cases: ["success", "SIGINT", "SIGTERM", "SIGHUP", "leftover"], realStore: false, realLauncher: false }));
  });
}
