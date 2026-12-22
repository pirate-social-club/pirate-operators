#!/usr/bin/env node
/** Opens the owner's approval page (`serve`) or checks a saved approval
 * (`verify`). `serve` exits 0 once the approval is saved and 2 if it was closed
 * first. `verify` prints the checked record. Any refusal exits 1 with a code.
 * Both prepare the upgrade again first, which reads both build archives. */
import assert from "node:assert/strict";
import { realpathSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  loadUpgradeReview, readApprovalConfiguration, serveUpgradeApproval, verifyOwnerUpgradeApproval,
} from "./web2-upgrade-approval.ts";

const SCRIPT = "deploy/linux/web2-upgrade-approval-cli.ts";

async function run(argv: string[]): Promise<number> {
  assert(argv.length === 4 && argv[0] === "--action" && (argv[1] === "serve" || argv[1] === "verify") && argv[2] === "--config",
    "web2_upgrade_approval_arguments_invalid");
  // Catch these before the long check, so that it still removes its folder.
  let stop!: () => void, stopping = false;
  const stopped = new Promise<"closed">((resolve) => { stop = () => { stopping = true; resolve("closed"); }; });
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
  const cfg = await readApprovalConfiguration(argv[3]!);
  const review = await loadUpgradeReview(cfg);
  // The new release explains and checks itself. Another copy must not.
  assert(realpathSync(fileURLToPath(import.meta.url)) === join(realpathSync(review.release.sourceRoot), SCRIPT),
    "web2_upgrade_approval_release_mismatch");
  if (stopping) return 2;
  if (argv[1] === "verify") {
    process.stdout.write(JSON.stringify(await verifyOwnerUpgradeApproval(cfg, { review })) + "\n");
    return 0;
  }
  const page = await serveUpgradeApproval(cfg, { review });
  // Keep the process alive: the renewal timer does not.
  const outcome = await Promise.race([page.done.then(() => "approved" as const), stopped]);
  // Let the browser receive the reply that says the approval is saved.
  if (outcome === "approved") await new Promise((resolve) => setTimeout(resolve, 2_000));
  await page.close();
  process.stdout.write(JSON.stringify({ status: outcome }) + "\n");
  return outcome === "approved" ? 0 : 2;
}

// Started through a linked path, this must still run and not exit 0 in silence.
if (process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) {
  process.exitCode = await run(process.argv.slice(2)).catch((error: unknown) => {
    const text = error instanceof Error ? error.message : "";
    const code = /^[a-z][a-z0-9_]{2,96}$/.test(text) ? text : "web2_upgrade_approval_failed";
    // Names the setting that no rule explains, never its value.
    const change = error instanceof Error ? (error.cause as { path?: unknown } | undefined)?.path : undefined;
    process.stderr.write(JSON.stringify({ error: code, ...(typeof change === "string" ? { change } : {}) }) + "\n");
    return 1;
  });
}
