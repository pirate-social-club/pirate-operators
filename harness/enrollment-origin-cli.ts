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

async function held(directory: string) {
  await privateDirectory(directory);
  const handle = await open(directory, constants.O_DIRECTORY | constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    try {
      execFileSync("/usr/bin/flock", ["--nonblock", "3"], { stdio: ["ignore", "ignore", "ignore", handle.fd] });
    } catch { throw new CommunityError("enrollment_service_lock_unavailable"); }
    return handle;
  } catch (error) {
    await handle.close();
    throw error;
  }
}
async function connect(directory: string, target: unknown, rebuild: boolean) {
  const { originProvider } = await import("./enrollment-origin-provider.ts");
  return originProvider(directory, target, rebuild);
}
async function locked(directory: string, target: unknown, rebuild: boolean) {
  const handle = await held(directory);
  try { return { provider: await connect(directory, target, rebuild), close: () => handle.close() }; }
  catch (error) {
    await handle.close();
    throw error;
  }
}

/** The next line of the input, once. Null when the input ends first, or after a minute. */
async function confirmation() {
  let text = "";
  const timer = setTimeout(() => process.stdin.destroy(), 60_000);
  try {
    for await (const part of process.stdin.setEncoding("utf8")) {
      text += part;
      if (text.includes("\n") || text.length > 100) break;
    }
  } catch { /* It took too long. */ }
  finally { clearTimeout(timer); process.stdin.destroy(); }
  return text.endsWith("\n") ? text.slice(0, -1) : null;
}

async function main(args: string[], say: (row: unknown) => void) {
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
  // An interrupted change is hard to undo. Ctrl-C or a closed terminal must not end it.
  const finish = () => { for (const signal of ["SIGINT", "SIGHUP"]) process.on(signal, () => {}); };
  if (action === "site-plan" || action === "site-apply") {
    const apply = action === "site-apply";
    insist(request?.startsWith("/") && (apply ? args.length === 3 && /^0x[a-f0-9]{64}(?![\s\S])/.test(review!) : args.length === 2),
      "origin_arguments_invalid");
    const input = object(await readPrivateJSON(request));
    exact(input, ["deployment", "journal", "target", "site"]);
    if (apply) finish();
    const directory = text(input.deployment), handle = await held(directory);
    try {
      const { runSite } = await import("./enrollment-site.ts");
      return await runSite(directory, text(input.journal), object(input.target), input.site,
        (target, rebuild) => connect(directory, target, rebuild), review);
    } finally { await handle.close(); }
  }
  insist(["plan", "plan-and-arm", "arm-service", "observe", "observe-inclusion", "diagnose", "disarm"].includes(action!) && request?.startsWith("/") &&
    (action === "plan" || action === "plan-and-arm" ? args.length === 2 : args.length === 3 && /^0x[a-f0-9]{64}(?![\s\S])/.test(review!)),
    "origin_arguments_invalid");
  const input = object(await readPrivateJSON(request!));
  exact(input, ["deployment", "journal", "target", "selection"]);
  if (action === "arm-service" || action === "disarm") finish();
  const directory = text(input.deployment), journal = text(input.journal);
  await privateDirectory(journal);
  const service = await locked(directory, input.target, action === "plan" || action === "plan-and-arm");
  try {
    if (action === "plan-and-arm") {
      // The caller compares the plan, and names its review before anything opens.
      const planned = await runOrigin(journal, input.selection, service.provider, "plan");
      if (planned.phase !== "disarmed") return planned;
      say(planned);
      insist(await confirmation() === planned.review, "opening_not_confirmed");
      finish();
      return await runOrigin(journal, input.selection, service.provider, "arm-service", planned.review);
    }
    return await runOrigin(journal, input.selection, service.provider, action!, review);
  }
  finally { await service.close(); }
}

if (import.meta.main) {
  process.umask(0o077);
  const write = process.stdout.write.bind(process.stdout);
  // Never relay SDK diagnostics, exception messages, signing data or raw SQL.
  process.stdout.write = process.stderr.write = () => true;
  try {
    const say = (row: unknown) => { write(JSON.stringify(row) + "\n"); };
    say(await withPrivateTemporaryFolder(() => main(process.argv.slice(2), say)));
  } catch (error) {
    const code = error instanceof CommunityError && /^[a-z0-9_]{1,96}$/.test(error.code)
      ? error.code : "origin_unconfirmed_preserve_journal";
    // The number that the next request needs. Nothing else is passed on.
    const newestSequence = code === "site_sequence_outdated" ? (error as CommunityError).details?.newestSequence : undefined;
    write(JSON.stringify({ error: code, newestSequence }) + "\n");
    process.exitCode = 2;
  }
}
