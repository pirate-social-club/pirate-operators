// Run once per action from the reviewed product root. The service lock is
// held by this process's open directory descriptor, including on disconnect.
import { execFileSync } from "node:child_process";
import { constants } from "node:fs";
import { open } from "node:fs/promises";
import { privateDirectory } from "../deploy/linux/backend-state.ts";
import { readPrivateJSON } from "../deploy/linux/installed-records.ts";
import { CommunityError, exact, insist, object, text } from "../packages/community/common.ts";
import { runOrigin } from "./enrollment-origin.ts";
import { withPrivateTemporaryFolder } from "./private-temporary-folder.ts";

async function main(args: string[]) {
  const [action, request, review] = args;
  insist(["plan", "arm-service", "observe", "observe-inclusion", "disarm"].includes(action!) && request?.startsWith("/") &&
    (action === "plan" ? args.length === 2 : args.length === 3 && /^0x[a-f0-9]{64}(?![\s\S])/.test(review!)),
    "origin_arguments_invalid");
  const input = object(await readPrivateJSON(request!));
  exact(input, ["deployment", "journal", "target", "selection"]);
  const directory = text(input.deployment), journal = text(input.journal);
  await privateDirectory(directory);
  await privateDirectory(journal);
  const handle = await open(directory, constants.O_DIRECTORY | constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    try {
      execFileSync("/usr/bin/flock", ["--nonblock", "3"], { stdio: ["ignore", "ignore", "ignore", handle.fd] });
    } catch { throw new CommunityError("enrollment_service_lock_unavailable"); }
    const { originProvider } = await import("./enrollment-origin-provider.ts");
    const provider = await originProvider(directory, input.target, action === "plan");
    return await runOrigin(journal, input.selection, provider, action!, review);
  } finally { await handle.close(); }
}

if (import.meta.main) {
  process.umask(0o077);
  const write = process.stdout.write.bind(process.stdout);
  // Never relay SDK diagnostics, exception messages, signing data or raw SQL.
  process.stdout.write = process.stderr.write = () => true;
  try {
    const result = await withPrivateTemporaryFolder(() => main(process.argv.slice(2)));
    write(JSON.stringify(result) + "\n");
  } catch (error) {
    const code = error instanceof CommunityError && /^[a-z0-9_]{1,96}$/.test(error.code)
      ? error.code : "origin_unconfirmed_preserve_journal";
    write(JSON.stringify({ error: code }) + "\n");
    process.exitCode = 2;
  }
}
