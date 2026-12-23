// Run once per action from the reviewed product root. The service lock is
// held by this process's open directory descriptor, including on disconnect.
import { execFileSync } from "node:child_process";
import { constants } from "node:fs";
import { open } from "node:fs/promises";
import { privateDirectory } from "../deploy/linux/backend-state.ts";
import { readPrivateJSON } from "../deploy/linux/installed-records.ts";
import { CommunityError, exact, insist, object, text } from "../packages/community/common.ts";
import { runOrigin, settledService } from "./enrollment-origin.ts";
import { withPrivateTemporaryFolder } from "./private-temporary-folder.ts";

async function locked(directory: string, target: unknown, rebuild: boolean) {
  await privateDirectory(directory);
  const handle = await open(directory, constants.O_DIRECTORY | constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    try {
      execFileSync("/usr/bin/flock", ["--nonblock", "3"], { stdio: ["ignore", "ignore", "ignore", handle.fd] });
    } catch { throw new CommunityError("enrollment_service_lock_unavailable"); }
    const { originProvider } = await import("./enrollment-origin-provider.ts");
    return { provider: await originProvider(directory, target, rebuild), close: () => handle.close() };
  } catch (error) {
    await handle.close();
    throw error;
  }
}

async function main(args: string[]) {
  const [action, request, review] = args;
  if (action === "ready") {
    // Before approval 1 there is no registration to follow. Check the package,
    // the login and the closed service now, so that none of them can fail later.
    insist(args.length === 2 && request?.startsWith("/"), "origin_arguments_invalid");
    const input = object(await readPrivateJSON(request!));
    exact(input, ["deployment", "target"]);
    const service = await locked(text(input.deployment), input.target, true);
    try { return { phase: (await settledService(service.provider)).armed ? "armed" : "disarmed" }; }
    finally { await service.close(); }
  }
  insist(["plan", "arm-service", "observe", "observe-inclusion", "disarm"].includes(action!) && request?.startsWith("/") &&
    (action === "plan" ? args.length === 2 : args.length === 3 && /^0x[a-f0-9]{64}(?![\s\S])/.test(review!)),
    "origin_arguments_invalid");
  const input = object(await readPrivateJSON(request!));
  exact(input, ["deployment", "journal", "target", "selection"]);
  // An interrupted change is hard to undo. Ctrl-C or a closed terminal must not end it.
  if (action === "arm-service" || action === "disarm") for (const signal of ["SIGINT", "SIGHUP"]) process.on(signal, () => {});
  const directory = text(input.deployment), journal = text(input.journal);
  await privateDirectory(journal);
  const service = await locked(directory, input.target, action === "plan");
  try { return await runOrigin(journal, input.selection, service.provider, action!, review); }
  finally { await service.close(); }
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
