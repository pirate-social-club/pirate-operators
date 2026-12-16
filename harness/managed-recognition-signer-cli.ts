// Rehearsal-only command for managed-recognition-signer.ts. It makes no network request and writes one
// new file. Output is public digests or one fixed error code.
import { lstat } from "node:fs/promises";
import { basename, dirname } from "node:path";
import { parseArgs } from "node:util";
import { createJSON, privateDirectory, privateFile, safeId } from "../deploy/linux/backend-state.ts";
import { readPrivateJSON } from "../deploy/linux/installed-records.ts";
import { canonical, CommunityError, insist } from "../packages/community/common.ts";
import { signRecognitionConfiguration, step, type WithIssuerKey } from "./managed-recognition-signer.ts";

const names = ["trust", "trust-digest", "registration", "registration-digest", "body", "body-digest",
  "binding-digest", "community", "project-id", "bucket-id", "key", "output"] as const;

/** Every option exactly once, as a separate name and value. */
function options(argv: string[]) {
  const { values } = parseArgs({ args: argv,
    options: Object.fromEntries(names.map((name) => [name, { type: "string" as const }])) });
  insist(argv.length === names.length * 2 && names.every((name) => values[name]), "changed");
  return values as Record<(typeof names)[number], string>;
}

/** The same file custody as the stock registration command. */
const keyFile = (path: string): WithIssuerKey => async (use) => {
  const handle = await privateFile(path, 4096);
  let bytes: Buffer | undefined;
  try {
    bytes = await handle.readFile();
    return await use(bytes);
  } finally {
    bytes?.fill(0);
    await handle.close();
  }
};

async function main() {
  process.umask(0o077);
  const args = await step("recognition_sign_arguments_refused", () => options(process.argv.slice(2)));
  const directory = dirname(args.output), name = basename(args.output, ".json");

  await step("recognition_sign_output_refused", async () => {
    insist(args.output.endsWith(".json") && safeId(name), "changed");
    await privateDirectory(directory);
    const absent = await lstat(args.output).then(() => false, (error) => error.code === "ENOENT");
    insist(absent, "changed");
  });

  const input = await step("recognition_sign_input_refused", async () => ({
    trust: await readPrivateJSON<unknown>(args.trust),
    registration: await readPrivateJSON<unknown>(args.registration),
    body: await readPrivateJSON<unknown>(args.body),
  }));

  const { record, summary } = await signRecognitionConfiguration(input, {
    trustDigest: args["trust-digest"],
    registrationDigest: args["registration-digest"],
    bodyDigest: args["body-digest"],
    bindingDigest: args["binding-digest"],
    communityId: args.community,
    projectId: args["project-id"],
    bucketId: args["bucket-id"],
  }, keyFile(args.key));

  // createJSON never overwrites. A failure here can leave a file, so keep it.
  await step("recognition_sign_output_unconfirmed", async () => {
    await createJSON(directory, name, record);
    insist(canonical(await readPrivateJSON<unknown>(args.output, 2 * 1024 * 1024)) === canonical(record), "changed");
  });
  return summary;
}

main().then((summary) => process.stdout.write(JSON.stringify({ ok: true, ...summary }) + "\n")).catch((error) => {
  const code = error instanceof CommunityError && error.code.startsWith("recognition_sign_")
    ? error.code : "recognition_sign_failed";
  process.stderr.write(JSON.stringify({ error: code }) + "\n");
  process.exitCode = 1;
});
