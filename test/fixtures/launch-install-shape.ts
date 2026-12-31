/** The reviewed request, its preview and the list of Workers of a first setup,
 * with every field that the real programs save and no other. The fields were
 * taken from the files of a finished installation. No value is from there. Of the
 * signed host policy, include the fields checked during the handoff. */
import { hashJson } from "../../packages/community/common.ts";
import { parsePlan, parsePolicyDocument, policyDocument, policyHash } from "../../packages/community/hosted-enrollment.ts";
import assert from "node:assert/strict";
import { join } from "node:path";
import { finished, root } from "./synthetic-launch-signing.ts";
import { renewalFixture } from "./web2-publishing-renewal.ts";
import { renewalPractice } from "./web2-renewal-practice.ts";
import { registrationIngress } from "./origin-signer.ts";
import { a, h } from "./web2-directory.ts";

const hex = (digit: string, size = 64) => "0x" + digit.repeat(size);
export const accountId = "a".repeat(32);
const uuid = (digit: string) => [8, 4, 4, 4, 12].map(size => digit.repeat(size)).join("-");
/** `target` of the request and of complete.json. */
export const registrationTarget = { accountId, workerId: "d".repeat(32), databaseId: uuid("3"), projectId: uuid("4"),
  registrarReference: "REGISTRAR_KEY_ONE", packageDigest: hex("5") };
export const completeFile = { phase: "complete", review: hex("6"), deployment: "/service", packageDigest: registrationTarget.packageDigest,
  target: registrationTarget, versionId: uuid("7"), pins: { HostedDatabase: hex("1"), HostedService: hex("2"), output: hex("3") } };
export const registrationWorker = (site: string) => site + "-enroll";

/** Reuse the real static pair across scenarios. No provider or package deployment. */
export async function launchWorkers(path: string, primary: boolean) {
  const action = primary ? "prebundle-collector" : "prebundle";
  const result = await finished(process.execPath, [join(root, "harness/managed-install-cli.ts"), "--action", action, "--workers", path]);
  assert.equal(result.code, 0, result.stderr);
  const { action: saved, sha256 } = JSON.parse(result.stdout);
  assert.equal(saved, action);
  assert.match(sha256, /^[0-9a-f]{64}$/);
  return { path, sha256 };
}

export async function launchSelection<T extends { namespace: string }>(site: string, journal: string, binding: T,
  primary: boolean, songs: boolean) {
  const catalog = { ...binding, namespace: h("2") };
  const f = await renewalFixture("disposable", { publisher: a("5"), attendedInstallationId: site,
    recognition: { signer: a("7"), providerBindingSha256: hashJson(catalog) } });
  const publishing = f.config("registration", f.clock.now - 60, f.clock.now + 86400 * 7);
  const { registrationOriginal } = publishing.registrations[0]!.body;
  const { commitment, config, uri } = parsePlan(registrationOriginal.plan);
  const policy = parsePolicyDocument(f.installed(publishing).body.publisherPolicy);
  const { enrollmentId, origin } = f.scope, trust = f.host.trust;
  const { learning, dance, schema } = renewalPractice(f.draft, "/fixture");
  const practice = primary ? { schema, dance: dance! } : { schema, learning: learning! };
  const hostPolicy = f.host.sign({ schema: "pirate.web2-runtime-binding-policy/1", installationId: site,
    graph: { installationId: site }, target: { installationId: site }, origin, ingress: registrationIngress(origin, primary),
    issuedAt: Date.now() - 1000, expiresAt: Date.now() + 7 * 86400000, preassignedCommunityKey: config.communityKey,
    publisherCustody: { publisher: config.publisher, keyReference: "publisher", generation: 1 },
    ...(songs ? {} : { privatePracticeTemplate: practice }) });
  const preparation = { profile: f.draft.deployment.directoryProfile, config, uri, noticeSha256: policy.noticeSha256 };
  const request = { deployment: "/service", target: registrationTarget, journal,
    selection: { hostInstallationId: site, trust, hostPolicy, preparation } };
  const preview = {
    before: { versionId: uuid("8"), armed: false },
    binding: { scope: "service-wide", target: { ...registrationTarget, prefix: registrationWorker(site) },
      serviceOrigin: policy.serviceOrigin, hostInstallationId: site, hostPolicyHash: hashJson(hostPolicy),
      issuerHash: hashJson(trust), origin, communityId: config.communityId, communityKey: config.communityKey,
      directoryInstallationId: config.installationId, directory: config.directory, chainId: config.chainId,
      controller: config.controller as string, publisher: config.publisher as string, configUri: uri,
      configurationSha256: hashJson(config), registrar: policy.registrar, registrarRevision: policy.registrarRevision,
      policyHash: policyHash(policy), noticeSha256: policy.noticeSha256, commitment, enrollmentId },
    pending: null, nonce: 1, originalHash: null };
  const managedOrigin = "https://" + site + "-publish.example";
  const services = { chainRpcUrl: "https://rpc.example/chain", deployment: { managedOrigin }, recognition: config.policies.recognition!, communityId: config.communityId,
    ...(songs ? {} : primary ? { dance: { source: dance!.source } } : { learning: { contract: learning!.contract } }) };
  return { request, preview, services, catalog, policy: policyDocument(policy), registrationOriginal, deployment: { ...f.draft.deployment,
    rpcUrl: "https://rpc.example/chain", managedOrigin } };
}

type Worker = { name: string; deployed_on: string | null };
/** As `launch-evidence-capture.ts inventory` saves it. A Worker that was never
 * deployed is listed, and has no settings. */
export function accountInventory(site: string, writer: string, catalog: { namespace: string; projectId: string; bucketId: string },
  workers: Worker[], queues: string[], capturedAtMs: number) {
  const url = "https://api.cloudflare.com/client/v4/accounts/" + accountId, ok = { success: true, errors: [] as unknown[] };
  const page = (rows: unknown[]) => ({ total_count: rows.length, count: rows.length, page: 1, per_page: 100 });
  return { schema: "pirate.catalog-writer-inventory/1", accountId, installationId: site, namespace: catalog.namespace,
    projectId: catalog.projectId, bucketId: catalog.bucketId, writer, httpWriters: [], scheduledWriters: [], queueWriters: [],
    externalWriters: [], otherCatalogs: [] as unknown[], reads: [
      { url: url + "/workers/workers?per_page=100&page=1", capturedAtMs, response: { ...ok, result_info: page(workers), result: workers } },
      ...workers.filter(row => row.deployed_on).map(row => ({ url: url + "/workers/scripts/" + row.name + "/settings", capturedAtMs,
        response: { ...ok, result: { bindings: [{ name: "DB", type: "d1" }] } } })),
      { url: url + "/queues?per_page=100&page=1", capturedAtMs, response: { ...ok, result_info: { ...page(queues), total_pages: 1 },
        result: queues.map(queue_name => ({ queue_name, consumers_total_count: 1, producers_total_count: 1,
          producers: [{ type: "worker", script: "other" }], consumers: [{ type: "worker", script: "other" }] })) } },
    ] };
}
