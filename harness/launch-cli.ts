// Options, pinned private inputs and fixed-code output for the launch commands.
import { createHash } from "node:crypto";
import { lstat } from "node:fs/promises";
import { basename, dirname } from "node:path";
import { parseArgs } from "node:util";
import { createJSON, privateDirectory, safeId } from "../deploy/linux/backend-state.ts";
import { readPrivateJSON, readPrivateText } from "../deploy/linux/installed-records.ts";
import { canonical, CommunityError, insist, object } from "../packages/community/common.ts";

/** Every option exactly once, as a separate name and value. */
export function options<const Name extends string>(args: readonly string[], names: readonly Name[]) {
  let values: Record<string, unknown>;
  try {
    ({ values } = parseArgs({ args: [...args],
      options: Object.fromEntries(names.map((name) => [name, { type: "string" as const }])) }));
  } catch {
    throw new CommunityError("launch_arguments_invalid");
  }
  insist(args.length === names.length * 2 && names.every((name) => typeof values[name] === "string" &&
    values[name] !== ""), "launch_arguments_invalid");
  return values as Record<Name, string>;
}

/** A private file whose bytes have the reviewed SHA-256. */
export async function pinnedJSON(path: string, sha256: string) {
  insist(/^[0-9a-f]{64}$/.test(sha256), "launch_input_digest_not_supplied");
  const text = await readPrivateText(path);
  insist(createHash("sha256").update(text).digest("hex") === sha256, "launch_input_digest_mismatch", 409);
  try {
    return object(JSON.parse(text));
  } catch {
    throw new CommunityError("launch_input_invalid_json");
  }
}

/** Check the output place first. The returned function writes one new file. */
export async function destination(path: string) {
  const directory = dirname(path), name = basename(path, ".json");
  insist(path.endsWith(".json") && safeId(name), "launch_output_name_invalid");
  await privateDirectory(directory);
  const absent = await lstat(path).then(() => false, (error) => error.code === "ENOENT");
  insist(absent, "launch_output_exists", 409);
  return async (value: unknown) => {
    const file = await createJSON(directory, name, value);
    insist(canonical(await readPrivateJSON<unknown>(path)) === canonical(value), "launch_output_unconfirmed", 409);
    return file;
  };
}

/** A code of ours: words of at most 16 letters, each with at most three digits at
 * its end. No key, token, address or ID has this form. */
export const isCode = (value: unknown): value is string => typeof value === "string" && value.length <= 96 &&
  /^[a-z]{1,16}[0-9]{0,3}(?:_[a-z]{1,16}[0-9]{0,3})+$/.test(value);
/** Only a fixed code may leave the process. Paths, file text and provider replies do not. */
export function fixedCode(error: unknown, otherwise = "launch_command_unconfirmed") {
  const { code, message } = (error ?? {}) as { code?: unknown; message?: unknown };
  if (code === "ENOENT") return "launch_file_missing";
  if (code === "EEXIST") return "launch_output_exists";
  const first = typeof message === "string" ? message.split("\n", 1)[0]! : "";
  return isCode(first) ? first : otherwise;
}

export async function report(action: () => Promise<object | void>) {
  process.umask(0o077);
  try {
    const result = await action();
    if (result) process.stdout.write(JSON.stringify(result) + "\n");
  } catch (error) {
    process.stderr.write(JSON.stringify({ error: fixedCode(error) }) + "\n");
    process.exitCode = 1;
  }
}
