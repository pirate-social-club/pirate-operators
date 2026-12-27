#!/usr/bin/env node
/** The server's half of a community copy. `harness/community-copy.ts` starts it over
 * SSH as the service account, under the lock that host setup and an upgrade take.
 * Standard output is the encrypted copy, or empty for a receipt. The result
 * or refusal is one JSON line on standard error. Standard input is setup's
 * `steps.json`, which only root can read. */
import assert from "node:assert/strict";
import { constants } from "node:fs";
import { open, realpath } from "node:fs/promises";
import { dirname, join } from "node:path";
import { buffer } from "node:stream/consumers";
import { pathToFileURL } from "node:url";
import { CopyRefused, copyWork, removeCopyWork, writeCommunityCopy } from "./community-copy.ts";
import { confirmCopyReceipt, offerCopyReceipt } from "./community-copy-status.ts";
import { policyFiles } from "./community-copy-files.ts";
import { readPublicKey, SITE } from "./community-copy-format.ts";
import { hash } from "./backend-state.ts";
import type { Web2BootstrapRelease } from "./installed-release.ts";
import { canonicalDigest, readPrivateJSON, verifyRecord, type SignedRecord, type TrustAnchor } from "./installed-records.ts";
import type { Web2RuntimeBindingPolicy } from "./web2-runtime-binding.ts";

const MAX = 16 * 1024 ** 2;

/** Read only the plan pinned by this installed program's release and binding policy. */
async function installedPlan(release: Web2BootstrapRelease, policy: Web2RuntimeBindingPolicy) {
  const root = join(import.meta.dirname, "../../.."), path = join(root, "migration-plan.json");
  assert(release.schema === "pirate.linux-web2-bootstrap-release/1" && release.root === root &&
    policy.graph.releaseRoot === root && policy.graph.migrationPlanFile === path &&
    /^0x[a-f0-9]{64}$/.test(release.sourceDigest) && policy.bootstrapSourceDigest === release.sourceDigest &&
    policy.bootstrapArtifactDigest === release.artifactDigest &&
    release.artifactDigest === "0x" + canonicalDigest(release.files));
  assert(await realpath(path) === path);
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const info = await file.stat();
    assert(info.isFile() && !(info.mode & 0o222) && info.size > 0 && info.size <= MAX);
    const bytes = await file.readFile();
    assert(hash(bytes) === release.files["migration-plan.json"]);
    const plan = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
    assert(plan?.schema === "pirate.linux-migration-plan/1" && plan.qualificationOnly === true &&
      typeof plan.releaseSha256 === "string" && /^[a-f0-9]{64}$/.test(plan.releaseSha256) && Array.isArray(plan.migrations));
    for (const row of plan.migrations)
      assert(typeof row?.name === "string" && row.name && typeof row.sql === "string" && hash(row.sql) === row.sha256 &&
        Array.isArray(row.statements) && row.statements.length && row.statements.every((s: unknown) => typeof s === "string" && s.trim()) &&
        row.statements.join("") === row.sql);
    return plan;
  } finally { await file.close(); }
}

/** The first command still takes a public key. Only an updated pulling tool
 * sends a second command, with the digest in place of the key. */
export async function serveCommunityCopy(argument: string, input: Omit<Parameters<typeof writeCommunityCopy>[0], "publicKey">) {
  const { state, site } = input;
  if (argument.startsWith("saved-")) return confirmCopyReceipt(state, site, argument.slice(6));
  const done = await writeCommunityCopy({ ...input, publicKey: readPublicKey(argument) });
  if (done.notComplete.length) return { status: "copied", ...done };
  // Preserve the usable file even when the site cannot store its pending receipt.
  const receipt = await offerCopyReceipt(state, site, done).then(() => "sha256", () => "unavailable");
  return { status: "copied", ...done, receipt };
}

async function main([site = "", service = "", keys = "", setup = "", argument = ""]: string[]) {
  if (!SITE.test(site) || ![service, keys, setup].every(path => path.startsWith("/")) || !argument) throw new CopyRefused("copy_arguments_invalid");
  const { trust, release } = await readPrivateJSON<{ trust: TrustAnchor; release: SignedRecord<Web2BootstrapRelease> }>(service, MAX);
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
  return serveCommunityCopy(argument, { site, out: process.stdout, state, keys, setup, steps,
    migrationPlan: () => installedPlan(verifyRecord(release, trust), policy),
    policy: policyFiles(policy), about: { installationId: policy.installationId, origin: policy.origin, runtimePolicyDigest: canonicalDigest(policy),
      wizardPolicy: wizard?.policy,
      ens: { trust, policy, ...(ensMirrorAdmissionFile ? { configured: ensMirrorAdmissionFile } : {}) },
      ...(managedInputsFile && managedInputsTrust ? { approval: { managedInputsFile, inputsTrust: managedInputsTrust } } : {}) } });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    process.stderr.write(JSON.stringify(await main(process.argv.slice(2))) + "\n");
  } catch (error) {
    // Only codes of this program are printed. Another message can quote a value.
    const text = error instanceof Error ? error.message : "";
    process.stderr.write(JSON.stringify({ error: /^[a-z][a-z0-9_]{2,96}$/.test(text) ? text : "copy_failed",
      ...(error instanceof CopyRefused ? error.detail : {}) }) + "\n");
    process.exitCode = 1;
  }
}
