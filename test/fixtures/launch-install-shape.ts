/** The reviewed request, its preview and the list of Workers of a first setup,
 * with every field that the real programs save and no other. The fields were
 * taken from the files of a finished installation. No value is from there. Of the
 * signed host policy, which these programs only pass on, the outer fields are kept.
 * The request does not name the registration service's Worker: the program adds
 * that name from the reviewed package, so only the preview has it. */
const hex = (digit: string, size = 64) => "0x" + digit.repeat(size);
export const accountId = "a".repeat(32);
const uuid = (digit: string) => [8, 4, 4, 4, 12].map(size => digit.repeat(size)).join("-");
/** `target` of the request and of complete.json. */
export const registrationTarget = { accountId, workerId: "d".repeat(32), databaseId: uuid("3"), projectId: uuid("4"),
  registrarReference: "REGISTRAR_KEY_ONE", packageDigest: hex("5") };
export const completeFile = { phase: "complete", review: hex("6"), deployment: "/service", packageDigest: registrationTarget.packageDigest,
  target: registrationTarget, versionId: uuid("7"), pins: { HostedDatabase: hex("1"), HostedService: hex("2"), output: hex("3") } };
export const registrationWorker = (site: string) => site + "-enroll";

export function communityConfig(communityId: string, communityKey: string) {
  return { schema: "pirate.community-config/4", chainId: 6343, directory: hex("a", 40), communityKey, communityId, installationId: hex("b"),
    configurationRevision: 1, postsContract: hex("c", 40), controller: hex("3", 40), publisher: hex("4", 40), operatorPayments: hex("d", 40),
    learningRecords: hex("e", 40), app: { label: "Example", origin: "https://community.example" },
    feed: { endpoint: "https://community.example/feed", signingKeyId: "feed-1" },
    policies: { admission: { version: "owner/1", sha256: hex("7") }, moderationSigner: hex("6", 40),
      recognition: { schema: "pirate.recognition-profile/1", namespace: hex("1"), origin: "https://recognition.example", signer: hex("7", 40),
        providerBindingSha256: hex("8"), sha256: hex("9") } }, publisherRevocations: [] as string[] };
}
type Config = ReturnType<typeof communityConfig>;

export const preparationOf = (config: Config) => ({ profile: { schema: "pirate.web2-directory/3", chainId: 6343, directory: config.directory,
  directoryCodeHash: hex("a"), directoryAbiSha256: hex("b"), sourceCommit: "c".repeat(40), deploymentBlock: "1", communityId: config.communityId,
  communityKey: config.communityKey, installationId: config.installationId }, config, uri: hex("d"), noticeSha256: hex("1") });

export const reviewedRequest = (site: string, journal: string, trust: unknown, preparation: ReturnType<typeof preparationOf>) => ({
  deployment: "/service", target: registrationTarget, journal, selection: { hostInstallationId: site, trust,
    hostPolicy: { body: {}, keyId: "host-1", schema: "pirate.local-signed-record/1", signature: "signature" }, preparation } });

export const reviewedPreview = (site: string, enrollmentId: string, { config, uri }: ReturnType<typeof preparationOf>) => ({
  before: { versionId: uuid("8"), armed: false },
  binding: { scope: "service-wide", target: { ...registrationTarget, prefix: registrationWorker(site) },
    serviceOrigin: "https://" + registrationWorker(site) + ".example.workers.dev", hostInstallationId: site, hostPolicyHash: hex("a"),
    issuerHash: hex("b"), origin: config.app.origin, communityId: config.communityId, communityKey: config.communityKey,
    directoryInstallationId: config.installationId, directory: config.directory, chainId: 6343, controller: config.controller,
    publisher: config.publisher, configUri: uri, configurationSha256: hex("c"), registrar: hex("f", 40), registrarRevision: "1",
    policyHash: hex("d"), noticeSha256: hex("1"), commitment: hex("e"), enrollmentId },
  pending: null, nonce: 1, originalHash: null });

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
