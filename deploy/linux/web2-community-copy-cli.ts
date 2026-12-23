#!/usr/bin/env node
/** The server's half of a community copy. `harness/community-copy.ts` starts it over
 * SSH as the service account, under the lock that host setup and an upgrade take.
 * Standard output is the encrypted copy. The result, or the refusal, is one line
 * of JSON on standard error. Standard input is an archive of the setup records,
 * which only root can read. */
import { rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { buffer } from "node:stream/consumers";
import { pathToFileURL } from "node:url";
import { COPY_WORK, CopyRefused, writeCommunityCopy } from "./community-copy.ts";
import { readPublicKey, SITE } from "./community-copy-format.ts";
import { readPrivateJSON, verifyRecord, type SignedRecord, type TrustAnchor } from "./installed-records.ts";
import type { Web2RuntimeBindingPolicy } from "./web2-runtime-binding.ts";

const MAX = 16 * 1024 ** 2;

async function main([site = "", service = "", keys = "", publicKey = ""]: string[]) {
  if (!SITE.test(site) || !service.startsWith("/") || !keys.startsWith("/") || !publicKey) throw new CopyRefused("copy_arguments_invalid");
  const { trust } = await readPrivateJSON<{ trust: TrustAnchor }>(service, MAX);
  const { bindingPolicy } = await readPrivateJSON<{ bindingPolicy: SignedRecord<Web2RuntimeBindingPolicy> }>(
    join(dirname(service), "service-secrets/backend.json"), MAX);
  const { target: { stateRoot: state }, graph } = verifyRecord(bindingPolicy, trust);
  // A store elsewhere would be missing from the copy without a word.
  for (const root of [service, ...Object.values(graph.stateRoots)])
    if (!root.startsWith(state + "/")) throw new CopyRefused("copy_store_outside_state", { path: root });
  const setup = await buffer(process.stdin);
  if (!setup.length) throw new CopyRefused("copy_setup_records_missing");

  // A signal ends this process without its `finally` blocks.
  for (const signal of ["SIGHUP", "SIGINT", "SIGTERM"] as const) process.on(signal, () => {
    rmSync(join(state, COPY_WORK), { recursive: true, force: true });
    process.exit(1);
  });
  return writeCommunityCopy({ site, publicKey: readPublicKey(publicKey), out: process.stdout, state, folders: { keys }, extra: { "setup.tar": setup } });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    process.stderr.write(JSON.stringify({ status: "copied", ...await main(process.argv.slice(2)) }) + "\n");
  } catch (error) {
    // Only codes of this program are printed. Another message can quote a value.
    const text = error instanceof Error ? error.message : "";
    process.stderr.write(JSON.stringify({ error: /^[a-z][a-z0-9_]{2,96}$/.test(text) ? text : "copy_failed",
      ...(error instanceof CopyRefused ? error.detail : {}) }) + "\n");
    process.exitCode = 1;
  }
}
