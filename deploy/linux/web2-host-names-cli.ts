#!/usr/bin/env node
/** Opens the names page for host setup. Exits 0 once the owner has finished and
 * 2 if it was closed first. Any refusal exits 1 with a code. */
import assert from "node:assert/strict";
import { realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { hostComposeError } from "./web2-host-compose-cli.ts";
import { readNamesConfiguration, serveHostNames } from "./web2-host-names.ts";

async function run(argv: string[]): Promise<number> {
  assert(argv.length === 4 && argv[0] === "--action" && argv[1] === "serve" && argv[2] === "--request", "host_names_arguments_invalid");
  const stopped = new Promise<"closed">((resolve) => {
    for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const) process.once(signal, () => resolve("closed"));
  });
  const page = await serveHostNames(await readNamesConfiguration(argv[3]!));
  const outcome = await Promise.race([page.done.then(() => "done" as const), stopped]);
  // Let the browser receive the reply that says it is finished.
  if (outcome === "done") await new Promise((resolve) => setTimeout(resolve, 2_000));
  await page.close();
  const member = outcome === "done" && page.snapshot().member;
  process.stdout.write(JSON.stringify({ status: outcome, ...(member && { digest: member.digest, origins: member.origins }) }) + "\n");
  return outcome === "done" ? 0 : 2;
}

if (process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) {
  process.umask(0o077);
  process.exitCode = await run(process.argv.slice(2)).catch((error: unknown) => {
    process.stderr.write(JSON.stringify({ error: hostComposeError(error) }) + "\n");
    return 1;
  });
}
