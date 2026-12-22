// Fetches the provider replies that launch-journal-values.ts checks, with the
// UTC time of each read, and writes them to one new private file. The same
// checks choose the reads and run on every reply, so a refused capture leaves no
// file. The bearer tokens come from the environment and are never written.
import { CommunityError, hashJson, insist, object } from "../packages/community/common.ts";
import { artifact, catalogBinding, cloudflareAccounts, competingWorkers, custodyRecord, deployedInstallation, emptyCatalog,
  emptyDatabase, writerLists, type Replies, type Row } from "./launch-journal-values.ts";
import { destination, options, report } from "./launch-cli.ts";

export interface CapturePorts {
  fetch(url: string, init: RequestInit): Promise<Response>;
  /** Milliseconds. */
  now(): number;
  token(name: "CLOUDFLARE_API_TOKEN" | "ACRCLOUD_CATALOG_TOKEN"): string | undefined;
}
interface Read { url: string; sql?: string; capturedAtMs: number; response: Row }
const live: CapturePorts = { fetch: (url, init) => fetch(url, init), now: Date.now, token: (name) => process.env[name] };
const maxBytes = 16 * 1024 ** 2;

/** What may be saved. ACRCloud returns the project's secret, and a Worker's plain
 * variables can hold anything, so of each binding only the name and type stay. */
function withoutSecrets(url: string, reply: Row): Row {
  if (/\/workers\/scripts\/[^/]+\/settings$/.test(url)) {
    const { bindings } = object(reply.result);
    insist(Array.isArray(bindings), "evidence_capture_reply_invalid", 503);
    return { success: reply.success, errors: reply.errors, result: { bindings: bindings.map((binding) => {
      const { name, type } = object(binding);
      return { name, type };
    }) } };
  }
  return JSON.parse(JSON.stringify(reply, (key, value) => /secret|token|password|^access_key$/i.test(key) ? undefined : value));
}

function recorder(ports: CapturePorts, name: Parameters<CapturePorts["token"]>[0], catalog?: Row) {
  const token = ports.token(name), reads: Read[] = [];
  insist(token && token.length >= 8 && !/[^\x21-\x7e]/.test(token), "evidence_capture_token_required");
  const source: Replies = {
    async take(url, sql) {
      // The time before the request, so a slow reply never looks newer than it is.
      const capturedAtMs = ports.now();
      let reply: Row;
      try {
        const response = await ports.fetch(url, { headers: { authorization: "Bearer " + token, "content-type": "application/json" },
          ...(sql === undefined ? {} : { method: "POST", body: JSON.stringify({ sql }) }),
          redirect: "error", cache: "no-store", signal: AbortSignal.timeout(20_000) });
        insist(response.status === 200 && !response.redirected, "evidence_capture_provider_refused");
        const bytes = await response.arrayBuffer();
        insist(bytes.byteLength <= maxBytes, "evidence_capture_provider_refused");
        reply = object(JSON.parse(new TextDecoder("utf8", { fatal: true }).decode(bytes)));
      } catch { throw new CommunityError("evidence_capture_provider_refused", 503); }
      const response = withoutSecrets(url, reply);
      if (catalog && url === catalog.catalogOrigin + "/api/base-projects/" + catalog.projectId) {
        const accessKey = object(reply.data).access_key;
        insist(typeof accessKey === "string" && accessKey, "journal_values_access_key_missing", 409);
        const digest = hashJson({ accessKey });
        insist(digest === catalog.accessKeySha256, "journal_values_catalog_changed", 409);
        // Never trust a digest supplied by the provider in place of the key.
        object(response.data).accessKeySha256 = digest;
      }
      insist(!JSON.stringify(response).includes(token), "evidence_capture_has_secret");
      reads.push({ url, ...(sql === undefined ? {} : { sql }), capturedAtMs, response });
      return response;
    },
    finish() {},
  };
  return { source, reads };
}
const readbackFile = (reads: Read[]) => ({ schema: "pirate.provider-readback/1", reads });

/** Both deployed D1 databases, one file each. */
export async function captureDatabases(files: { config: string; publishing: string; recognition: string }, ports = live) {
  const { base, services } = await deployedInstallation(files.config);
  insist(files.publishing !== files.recognition, "launch_output_exists", 409);
  const outputs = [["publishing", await destination(files.publishing)], ["recognition", await destination(files.recognition)]] as const;
  const captured = [];
  for (const [service, write] of outputs) {
    const { source, reads } = recorder(ports, "CLOUDFLARE_API_TOKEN");
    await emptyDatabase(source, base, services[service]);
    captured.push({ write, reads });
  }
  const [publishing, recognition] = [await captured[0]!.write(readbackFile(captured[0]!.reads)),
    await captured[1]!.write(readbackFile(captured[1]!.reads))];
  return { publishingSha256: publishing.sha256, recognitionSha256: recognition.sha256 };
}

/** The ACRCloud project, bucket and index of the binding. */
export async function captureCatalog(files: { binding: string; output: string }, ports = live) {
  const binding = catalogBinding((await artifact(files.binding)).value), write = await destination(files.output);
  const { source, reads } = recorder(ports, "ACRCLOUD_CATALOG_TOKEN", binding);
  await emptyCatalog(source, binding);
  return { sha256: (await write(readbackFile(reads))).sha256 };
}

/** Every Worker and queue of the account. `others` is the operator's statement
 * about Workers of other installations. */
export async function captureInventory(files: { config: string; custody: string; others: string; output: string }, ports = live) {
  const { custody, deployedAt } = await custodyRecord(files), others = (await artifact(files.others)).value.otherCatalogs;
  insist(Array.isArray(others), "journal_values_other_catalog_invalid");
  const write = await destination(files.output), { source, reads } = recorder(ports, "CLOUDFLARE_API_TOKEN");
  const { phase } = await competingWorkers(source, cloudflareAccounts + custody.accountId, custody,
    others.map((other) => object(other)), deployedAt);
  const { namespace, projectId, bucketId } = object(custody.binding);
  const { sha256 } = await write({ schema: "pirate.catalog-writer-inventory/1", accountId: custody.accountId,
    installationId: custody.installationId, namespace, projectId, bucketId, writer: custody.writer,
    ...Object.fromEntries(writerLists.map((name) => [name, custody[name]])), otherCatalogs: others, reads });
  return { phase, sha256 };
}

if (import.meta.main) await report(async () => {
  const [command, ...rest] = process.argv.slice(2);
  if (command === "databases") return { ok: true, ...await captureDatabases(options(rest, ["config", "publishing", "recognition"])) };
  if (command === "catalog") return { ok: true, ...await captureCatalog(options(rest, ["binding", "output"])) };
  insist(command === "inventory", "launch_arguments_invalid");
  return { ok: true, ...await captureInventory(options(rest, ["config", "custody", "others", "output"])) };
});
