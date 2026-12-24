#!/usr/bin/env node
/** The server's half of a community copy. `harness/community-copy.ts` starts it over
 * SSH as the service account, under the lock that host setup and an upgrade take.
 * Standard output is the encrypted copy. The result, or the refusal, is one line
 * of JSON on standard error. Standard input is setup's `steps.json`, which only
 * root can read. */
import { dirname, join } from "node:path";
import { buffer } from "node:stream/consumers";
import { pathToFileURL } from "node:url";
import { CopyRefused, copyWork, removeCopyWork, writeCommunityCopy } from "./community-copy.ts";
import { policyFiles } from "./community-copy-files.ts";
import { readPublicKey, SITE } from "./community-copy-format.ts";
import { readPrivateJSON, verifyRecord, type SignedRecord, type TrustAnchor } from "./installed-records.ts";
import type { Web2RuntimeBindingPolicy } from "./web2-runtime-binding.ts";

const MAX = 16 * 1024 ** 2;

async function main([site = "", service = "", keys = "", setup = "", publicKey = ""]: string[]) {
  if (!SITE.test(site) || ![service, keys, setup].every(path => path.startsWith("/")) || !publicKey) throw new CopyRefused("copy_arguments_invalid");
  const { trust } = await readPrivateJSON<{ trust: TrustAnchor }>(service, MAX);
  const { bindingPolicy, wizard, managedInputsFile, managedInputsTrust, ensMirrorAdmissionFile } = await readPrivateJSON<{ bindingPolicy: SignedRecord<Web2RuntimeBindingPolicy>;
    wizard?: { policy?: unknown }; managedInputsFile?: string; managedInputsTrust?: TrustAnchor; ensMirrorAdmissionFile?: string }>(
    join(dirname(service), "service-secrets/backend.json"), MAX);
  const policy = verifyRecord(bindingPolicy, trust), { target: { stateRoot: state }, graph } = policy;
  // A store elsewhere would be missing from the copy without a word.
  for (const root of [service, ...Object.values(graph.stateRoots)])
    if (!root.startsWith(state + "/")) throw new CopyRefused("copy_store_outside_state", { path: root });
  const steps = await buffer(process.stdin);
  if (!steps.length) throw new CopyRefused("copy_setup_records_missing");

  // A signal ends this process without its `finally` blocks.
  for (const signal of ["SIGHUP", "SIGINT", "SIGTERM"] as const) process.on(signal, () => {
    void removeCopyWork(join(state, copyWork())).finally(() => process.exit(1));
  });
  return writeCommunityCopy({ site, publicKey: readPublicKey(publicKey), out: process.stdout, state, keys, setup, steps,
    policy: policyFiles(policy), about: { installationId: policy.installationId, origin: policy.origin, wizardPolicy: wizard?.policy,
      ens: { trust, policy, ...(ensMirrorAdmissionFile ? { configured: ensMirrorAdmissionFile } : {}) },
      ...(managedInputsFile && managedInputsTrust ? { approval: { managedInputsFile, inputsTrust: managedInputsTrust } } : {}) } });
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
