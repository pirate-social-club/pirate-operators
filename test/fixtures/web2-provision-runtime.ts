import { constants } from "node:fs";
import { access, mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import type { TestContext } from "node:test";

// Root shards drop privileges before provisioning. Their original private
// runner directory can be inaccessible after setuid. Use a fresh private
// directory in the sticky lock directory in that case.
export async function provisionRuntime(t: TestContext) {
  // System units cannot use the per-login runtime tree, even if writable.
  for (const parent of [process.env.PIRATE_TEST_RUN_PARENT, "/run/lock"]) {
    if (!parent?.startsWith("/run/") || /^\/run\/(?:user|private)(?:\/|$)/.test(parent)) continue;
    try {
      await access(parent, constants.W_OK | constants.X_OK);
    } catch {
      continue;
    }
    const directory = await mkdtemp(join(parent, "web2-"));
    t.after(() => rm(directory, { recursive: true, force: true }));
    return directory;
  }
  throw new Error("writable_test_parent_under_run_required");
}

// Minimal application target for fixtures that never launch Docker.
export function provisionApplication(release: string, imageId: string, binding: string, runtime: string) {
  return {
    allowedWritableRoots: [runtime],
    allowedReadOnlyRoots: [binding],
    containers: [{
      key: "application", roles: ["application"], imageId,
      argv: [join(release, "toolchain/node"), join(release, "full-launch.mjs"), join(binding, "web2-launch.json")],
      mounts: [
        { source: binding, target: binding, readOnly: true },
        { source: runtime, target: runtime, readOnly: false },
      ],
    }],
  };
}
