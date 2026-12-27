import { filebasePinLs } from "./filebase-pin-ls.ts";
import { ownedManagedPackageDependencies } from "./managed-package-dependencies.ts";
import {
  LAUNCH1_ADMISSION_MIGRATION_NAME,
  LAUNCH1_RECOGNITION_MIGRATION_NAME,
  LAUNCH1_WINDOW_ROTATION_MIGRATION_NAME,
  runAlchemyD1Migrations,
} from "./alchemy-d1-migrations.ts";
import {
  managedWeb2ServicesPackage,
  writeManagedWeb2ServicesPackage,
} from "../../harness/managed-package.ts";
// New integration composition; reuses existing local chain/HTTP/D1 helpers.
// Public test keys are disposable-chain-only. SOURCE ONLY / ALL UNRUN.
// Provider shape / MP3 construction adapted from recognition-reservation-fixture.ts
// and web2-first-song.ts at da6cdf3f90f27cebb3d30783d4ced3df853dac64;
// originals remain unchanged. No success result is supplied by these fixtures.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { request as httpRequest } from "node:http";
import { generateKeyPairSync, randomBytes, randomUUID } from "node:crypto";
import { mkdtemp, readFile, writeFile, mkdir, readdir, symlink, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createRequire } from "node:module";
import { pathToFileURL, fileURLToPath } from "node:url";
import { build } from "esbuild";
import { CoreHeaders, Miniflare, Response as MiniflareResponse } from "miniflare";
import { sha256, type Address, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { CommunityError, canonical, hashJson, hashText } from "../../packages/community/common.ts";
import { address } from "../../packages/community/manifest-core.ts";
import { web2SongChain, web2Owner, web2Controller, web2Publisher } from "./web2-first-song-chain.ts";
import { canonicalHttpFixture } from "./canonical-http.ts";
import { ownerGrantDigest, ownerBudgetKey, ownerWindowCondition, validateOwnerGrant, type OwnerBudgetGrant } from "../../packages/release/owner-grant.ts";
import { authenticatedManagedRegistration, managedDigest, provisionManagedPublishingInputs, revokeManagedPublishingAdmission, selectionFor,
  type ManagedPublishingRegistration, type ManagedPublishingConfiguration } from "../../packages/release/managed-publishing-admission.ts";
import { provisionSharedRecognitionInputs, type SharedRecognitionConfiguration } from "../../services/shared-recognition-configuration.ts";
import { readPrivateJSON, signRecord, type SignedRecord, type TrustAnchor } from "../../deploy/linux/installed-records.ts";
import { createManagedKeyClient, startManagedKeyAgent } from "../../deploy/linux/managed-key-channel.ts";
import { acquireOperation, privateDirectory, processIdentity } from "../../deploy/linux/backend-state.ts";
import { provisionWeb2ManagedServiceInputs, type InstalledWeb2ManagedServiceInputs } from "../../deploy/linux/web2-managed-service-inputs.ts";
import { policyDocument, planDocument, enrollmentTypedData, type HostedPolicy } from "../../packages/community/hosted-enrollment.ts";
import { checkedHostedPreparation } from "../../packages/community-setup/hosted-enrollment-client.ts";
import type { RecognitionProfile } from "../../packages/recognition/intent.ts";
import type { ManagedCatalogBinding } from "../../packages/recognition/provider-binding.ts";
import { RecognitionStore } from "../../packages/recognition/store.ts";
import { communityRuntime } from "../community-runtime.ts";
import { ownerSongRuntime } from "../../services/first-song-runtime.ts";
import { communityCanonicalFetch } from "../../services/community-canonical.ts";
import { reserveBudget, type ReservationCondition } from "../../packages/community/budgets.ts";
import { configuredPublishingAdmission } from "../../services/managed-publishing-admission.ts";
import { signServiceRequest } from "../../packages/moderation/pairing.ts";
import { readPinnedManagedCommunity } from "../../services/shared-recognition-configuration.ts";
import { readWeb2Community } from "../../packages/community/web2-directory-reader.ts";
import { communityIpfsTransport } from "../../services/community-deployment-profile.ts";
import { preparePin } from "../../packages/community/ipfs.ts";
import { catalogPhaseTransitionStatements } from "../../packages/community/catalog-phase-transition.ts";
import { reserveOwnerSubmission, sealSubmission } from "../../packages/community/submissions.ts";
import { uploadAudio } from "../../packages/community/uploads.ts";
import { reserveStem, uploadStem, stemSlots } from "../../packages/community/stems.ts";
import { publicationExecutionProfile } from "../../packages/community/publication-profile.ts";
import { readCanonicalIntent } from "../../packages/recognition/canonical-intent.ts";
import { reservationClient } from "../../packages/recognition/reservation-client.ts";
import { reservationId, type AcceptedIntent } from "../../packages/recognition/intent.ts";
import { validateOwnerAuthorization } from "../../packages/community/owner-authorization.ts";
import { ownerAuthorizationTypedData, type OwnerAuthorization } from "../../packages/community/owner-authorization-typed-data.ts";
import { leaseJob } from "../../packages/community/publication-store.ts";
import type { CatalogPublicationPorts } from "../../packages/community/catalog-publication.ts";
import type { AccountSession } from "../../packages/community/accounts.ts";
import type { OperatorSigningClosure } from "../../services/managed-publishing-worker.ts";
import type { Recording, VerifiedPublication } from "../../packages/recognition/model.ts";

// Preserve bytes across the two installed Fetch implementations instead of
// asserting structural compatibility or casting their private platform fields.
async function nodeResponse(response: Awaited<ReturnType<Miniflare["dispatchFetch"]>>) {
  return new Response([204, 205, 304].includes(response.status) ? null : await response.arrayBuffer(),
    { status: response.status, statusText: response.statusText, headers: Object.fromEntries(response.headers) });
}
async function workerRequestInit(request: Request) {
  return { method: request.method, headers: Object.fromEntries(request.headers), redirect: "manual" as const,
    ...(!["GET", "HEAD"].includes(request.method) ? { body: await request.arrayBuffer() } : {}) };
}
interface AdmissionJSON extends Record<string, unknown> { state?: string; selectionDigest?: string; admissionReference?: string; grantDigest?: string }
class AdmissionResponse extends Response {
  override async json(): Promise<AdmissionJSON> {
    const value: unknown = await super.json();
    function checked(input: unknown): asserts input is AdmissionJSON {
      assert(input !== null && typeof input === "object" && !Array.isArray(input));
      for (const key of ["state", "selectionDigest", "admissionReference", "grantDigest"])
        if (key in input) assert.equal(typeof Reflect.get(input, key), "string");
    }
    checked(value); return value;
  }
}
const serviceEvidenceRoot = process.env.MANAGED_SERVICES_EVIDENCE_DIRECTORY ?? ".local/managed-first-song-service-tests";
const wizardRequire = createRequire(new URL("../../apps/community-wizard/package.json", import.meta.url));
async function schema(db: D1Database, path: string) {
  const owned = createRequire(wizardRequire.resolve("@alchemy.run/cloudflare/D1/Database"));
  // Reuse the pinned Alchemy trigger-aware parser, not a SQL imitation.
  const parser = await import(pathToFileURL(owned.resolve("@alchemy.run/sql/SqlFile")).href);
  const statements: string[] = parser.splitSqliteStatements(await readFile(path, "utf8"));
  await db.batch(statements.map(statement => db.prepare(statement)));
}
let cachedPackageMigrations:
  | Promise<{ migrationsDir: string; recognitionMigrationsDir: string }>
  | undefined;
async function packageMigrationDirectories(inputs: {
  publishing: ManagedPublishingConfiguration;
  recognition: SignedRecord<SharedRecognitionConfiguration>;
  trust: TrustAnchor;
}) {
  if (!cachedPackageMigrations) {
    cachedPackageMigrations = (async () => {
      const dir = await mkdtemp(join(tmpdir(), "pirate-managed-fixture-pkg-"));
      process.once("exit", () => {
        try {
          const fs = createRequire(import.meta.url)("node:fs") as typeof import("node:fs");
          fs.rmSync(dir, { recursive: true, force: true });
        } catch {}
      });
      const deps = await ownedManagedPackageDependencies();
      const pkg = await managedWeb2ServicesPackage(
        {
          prefix: "pirate-managed-fixture-pkg",
          planId: hashText("managed-fixture-package-migrations-plan"),
          publishing: inputs.publishing,
          recognition: inputs.recognition,
          trust: inputs.trust,
          admissionMigrationName: LAUNCH1_ADMISSION_MIGRATION_NAME,
          admissionWindowRotationMigrationName:
            LAUNCH1_WINDOW_ROTATION_MIGRATION_NAME,
          recognitionMigrationName: LAUNCH1_RECOGNITION_MIGRATION_NAME,
        },
        deps,
      );
      const cwd = await writeManagedWeb2ServicesPackage(dir, pkg);
      return {
        migrationsDir: join(cwd, "migrations"),
        recognitionMigrationsDir: join(cwd, "recognition-migrations"),
      };
    })();
  }
  return await cachedPackageMigrations;
}
const cachedBundles = new Map<string, Promise<string>>();
async function bundle(entry: string) {
  let pending = cachedBundles.get(entry);
  if (!pending) {
    pending = build({
      entryPoints: [entry],
      bundle: true,
      write: false,
      platform: "browser",
      format: "esm",
      target: "es2024",
      external: ["node:*"],
      logLevel: "silent",
    }).then((result) => result.outputFiles[0]!.text);
    cachedBundles.set(entry, pending);
  }
  return await pending;
}

type ProxyRunner = <T>(work: () => Promise<T>) => Promise<T>;

function createProxyQueue(): ProxyRunner {
  let tail: Promise<unknown> = Promise.resolve();
  return <T>(work: () => Promise<T>): Promise<T> => {
    const next = tail.then(work, work);
    tail = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  };
}

interface SerializedStatement {
  readonly sql: string;
  readonly params: readonly unknown[];
}

function serializeD1Database(
  getRaw: () => D1Database,
  run: ProxyRunner,
): D1Database {
  const makeStatement = (
    sql: string,
    params: readonly unknown[],
    sessionConstraint?: string,
  ): D1PreparedStatement => {
    const buildStatement = (): D1PreparedStatement => {
      const target =
        sessionConstraint !== undefined
          ? getRaw().withSession(sessionConstraint)
          : getRaw();
      const stmt = target.prepare(sql);
      return params.length > 0 ? stmt.bind(...params) : stmt;
    };
    return {
      sql,
      params,
      bind(...values: unknown[]) {
        return makeStatement(sql, values, sessionConstraint);
      },
      first<T = Record<string, unknown>>(colName?: string) {
        return run(() =>
          colName !== undefined
            ? buildStatement().first<T>(colName)
            : buildStatement().first<T>(),
        ) as Promise<T | null>;
      },
      run<T = Record<string, unknown>>() {
        return run(() => buildStatement().run<T>());
      },
      all<T = Record<string, unknown>>() {
        return run(() => buildStatement().all<T>());
      },
      raw<T = unknown[]>(options?: { columnNames?: boolean }) {
        return run(
          () =>
            (options !== undefined
              ? buildStatement().raw(options as never)
              : buildStatement().raw()) as Promise<T[]>,
        );
      },
    } as unknown as D1PreparedStatement;
  };
  const makeSession = (constraint?: string): D1DatabaseSession =>
    ({
      prepare(sql: string) {
        return makeStatement(sql, [], constraint);
      },
      batch<T = unknown>(statements: D1PreparedStatement[]) {
        return run(() => {
          const target = getRaw().withSession(constraint);
          return target.batch<T>(
            statements.map((entry) => {
              const s = entry as unknown as SerializedStatement;
              const stmt = target.prepare(s.sql);
              return s.params.length > 0 ? stmt.bind(...s.params) : stmt;
            }),
          );
        });
      },
      getBookmark() {
        return null;
      },
    }) as D1DatabaseSession;
  return {
    prepare(sql: string) {
      return makeStatement(sql, []);
    },
    batch<T = unknown>(statements: D1PreparedStatement[]) {
      return run(() => {
        const target = getRaw();
        return target.batch<T>(
          statements.map((entry) => {
            const s = entry as unknown as SerializedStatement;
            const stmt = target.prepare(s.sql);
            return s.params.length > 0 ? stmt.bind(...s.params) : stmt;
          }),
        );
      });
    },
    exec(sql: string) {
      return run(() => getRaw().exec(sql));
    },
    dump() {
      return run(() => getRaw().dump());
    },
    withSession(constraint?: string) {
      return makeSession(constraint);
    },
  } as D1Database;
}

function cloneR2Meta(obj: R2Object): R2Object {
  const customMetadata = obj.customMetadata
    ? { ...obj.customMetadata }
    : undefined;
  const httpMetadata = obj.httpMetadata ? { ...obj.httpMetadata } : undefined;
  return {
    key: obj.key,
    version: obj.version,
    size: obj.size,
    etag: obj.etag,
    httpEtag: obj.httpEtag,
    uploaded: obj.uploaded,
    ...(customMetadata ? { customMetadata } : {}),
    ...(httpMetadata ? { httpMetadata } : {}),
  } as R2Object;
}

function serializeR2Bucket(raw: R2Bucket, run: ProxyRunner): R2Bucket {
  return {
    head(key: string) {
      return run(async () => {
        const obj = await raw.head(key);
        return obj ? cloneR2Meta(obj) : null;
      });
    },
    get(key: string, options?: R2GetOptions) {
      return run(async () => {
        const obj =
          options !== undefined
            ? await raw.get(key, options)
            : await raw.get(key);
        if (!obj) return null;
        const meta = cloneR2Meta(obj);
        const bytes = new Uint8Array(await obj.arrayBuffer());
        return {
          ...meta,
          bodyUsed: false,
          get body() {
            return new ReadableStream({
              start(controller) {
                controller.enqueue(bytes.slice());
                controller.close();
              },
            });
          },
          arrayBuffer: async () => bytes.slice().buffer,
          bytes: async () => bytes.slice(),
          text: async () => new TextDecoder().decode(bytes),
          json: async <T>() => JSON.parse(new TextDecoder().decode(bytes)) as T,
          blob: async () => new Blob([bytes]),
        } as R2ObjectBody;
      });
    },
    put(
      key: string,
      value: Parameters<R2Bucket["put"]>[1],
      options?: R2PutOptions,
    ) {
      return run(async () => {
        const obj =
          options !== undefined
            ? await raw.put(key, value, options)
            : await raw.put(key, value);
        return obj ? cloneR2Meta(obj) : null;
      });
    },
    delete(keys: string | string[]) {
      return run(() => raw.delete(keys));
    },
    list(options?: R2ListOptions) {
      return run(async () => {
        const res =
          options !== undefined ? await raw.list(options) : await raw.list();
        return {
          objects: res.objects.map(cloneR2Meta),
          truncated: res.truncated,
          delimitedPrefixes: [...res.delimitedPrefixes],
          ...(res.truncated ? { cursor: res.cursor } : {}),
        } as R2Objects;
      });
    },
  } as unknown as R2Bucket;
}
export async function managedServicesFixture(options: { grantSeconds?: number; typedOwnerAuthorization?: boolean; evidenceDirectory?: string; deferredOriginal?: boolean; confirmPins?: boolean; limits?: OwnerBudgetGrant["limits"] } = {}) {
  const evidenceRoot = options.evidenceDirectory ?? serviceEvidenceRoot;
  const journalCandidateEvidence: { field: string; suffix: string; installationRows: number }[] = [];
  const cleanups: Array<() => Promise<void>> = []; let closed = false;
  async function close() {
    if (closed) return; closed = true;
    const results = await Promise.allSettled(cleanups.reverse().map(cleanup => cleanup()));
    const failed = results.filter(result => result.status === "rejected");
    if (failed.length) throw new AggregateError(failed, "managed_fixture_cleanup_failed");
  }
  try {
  const runId = randomUUID(), publisherKey = new Uint8Array(Buffer.from("11".repeat(32), "hex")),
    signerKey: Hex = `0x${"73".repeat(32)}`, signer = privateKeyToAccount(signerKey),
    credentials = { host: "identify-eu-west-1.acrcloud.com", accessKey: "explicit-fixture-key", accessSecret: "explicit-fixture-secret" },
    namespace = hashText("new managed-service integration namespace"),
    binding: ManagedCatalogBinding = { schema: "pirate.managed-recognition-binding/1", namespace,
      catalogOrigin: "https://api-v2.acrcloud.com", bucketId: "123", projectId: "456", identifyHost: credentials.host,
      accessKeySha256: hashJson({ accessKey: credentials.accessKey }), associationEvidenceSha256: hashText("explicit outside-provider project fixture") },
    profileBody = { schema: "pirate.recognition-profile/1" as const, namespace, origin: "https://recognition.web2.example",
      signer: signer.address.toLowerCase(), providerBindingSha256: hashJson(binding) },
    profile: RecognitionProfile = { ...profileBody, sha256: hashJson(profileBody) };
  const chain = await web2SongChain(profile, { evidenceDirectory: join(evidenceRoot, runId, "chain") }); cleanups.push(() => chain.close());
  const [managedCode, recognitionCode] = await Promise.all([
    bundle("services/managed-publishing-worker.ts"),
    bundle("services/shared-recognition-worker.ts"),
  ]);
  const community = await communityRuntime(); cleanups.push(() => community.dispose());
  const runCommunityProxy = createProxyQueue();
  const communityDb = serializeD1Database(() => community.db, runCommunityProxy);
  const communityMedia = serializeR2Bucket(community.media, runCommunityProxy);
  for (const name of ["0011_manual_rewards.sql", "0012_owner_budget_windows.sql"])
    await schema(communityDb, "apps/community-wizard/infra/migrations/" + name);
  await communityDb.batch(catalogPhaseTransitionStatements(communityDb, await readFile("packages/community/catalog-phase-rebuild.sql", "utf8")));
  await schema(communityDb, "packages/community/catalog-obligation.sql");
  const pair = generateKeyPairSync("ed25519"),
    privateIssuer = pair.privateKey.export({ format: "der", type: "pkcs8" }),
    trust: TrustAnchor = { keyId: "fixture-pirate-issuer", spki: pair.publicKey.export({ format: "der", type: "spki" }).toString("base64") },
    sign = <T>(body: T): SignedRecord<T> => signRecord(body, trust, privateIssuer);
  const installationId = "fixture-host-" + randomUUID(), credential = randomBytes(32).toString("base64url"),
    inviteId = hashText("retained managed-service fixture invitation"), custodyBody = { keyReference: "publisher", generation: 1,
      installationId, publisher: chain.current().publisher },
    // Each service has its own epoch, and an anchor that says it starts empty.
    freshJournal = (service: "publishing" | "recognition") => {
      const epoch = hashText("fixture exact original epoch of " + service);
      return { epoch, restoreAnchorSha256: hashJson({ schema: "pirate.managed-restore-anchor/1", service, epoch, startsFrom: "empty-database" }) };
    },
    recognitionJournal = freshJournal("recognition");
  const buildServiceInputs = (issuedAt: number, grantSeconds: number) => {
    const draft = { schema: "pirate.owner-publishing-grant/1" as const, sha256: hashText("digest placeholder unused by digest projection"),
        communityId: chain.profile.communityId, communityOrigin: chain.deployment.origin, ownerWallet: address(web2Owner.address.toLowerCase()),
        policy: chain.current().policies.admission, destination: { chainId: 6343, postsContract: chain.deployment.posts.address,
          publisher: chain.current().publisher }, validFrom: issuedAt - 30, expiresAt: issuedAt + grantSeconds,
        limits: options.limits ?? { songs: 2, pinAdds: 10, pinBytes: "16777216", recognitionRequests: 8, postFeeWei: "90000000000000" } },
      grant = validateOwnerGrant({ ...draft, sha256: ownerGrantDigest(draft) }),
      registration: ManagedPublishingRegistration = { schema: "pirate.managed-publishing-registration/1", issuerKeyId: trust.keyId,
        admissionReference: "manual-pilot:" + randomUUID(), serviceOrigin: chain.deployment.managedOrigin,
        scope: { schema: "pirate.web2-owner-grant-scope/1", enrollmentId: hashText(`hosted-enrollment:${inviteId}`), installationId: chain.profile.installationId,
          hostInstallationId: installationId, deploymentDigest: hashJson(chain.deployment), communityId: chain.profile.communityId,
          origin: chain.deployment.origin, controller: chain.current().controller, ownerWallet: address(web2Owner.address.toLowerCase()),
          policy: chain.current().policies.admission, chainId: 6343, postsContract: chain.deployment.posts.address, publisher: chain.current().publisher },
        grant, deployment: chain.deployment, configurationSha256: hashJson(chain.current()),
        registrationOriginal: { plan: planDocument(chain.original.plan), rawTransaction: chain.original.rawTransaction,
          transactionHash: chain.original.transactionHash }, custody: { ...custodyBody, custodyBindingDigest: hashJson(custodyBody) },
        credential: { keyReference: "service-auth", generation: 1, sha256: hashText(credential) },
        moderation: { budgetPeriod: "managed-fixture", requestCap: 8 } },
      publishing: ManagedPublishingConfiguration = { schema: "pirate.managed-publishing-service/1", origin: registration.serviceOrigin,
        journal: freshJournal("publishing"), registrations: [sign(registration)], disabledAdmissionReferences: [] },
      recognition: SharedRecognitionConfiguration = { schema: "pirate.shared-recognition-service/1", profile, binding, journal: recognitionJournal,
        quotas: { service: 16, community: 8 }, communities: [sign(registration)] };
    return { grant, registration, publishing, recognition };
  };
  // Warm process-cached migration directories before sampling the grant clock
  // so cold package bundling never consumes short grantSeconds windows.
  const pkgDirs = cachedPackageMigrations
    ? await cachedPackageMigrations
    : await packageMigrationDirectories((() => {
        const warmup = buildServiceInputs(Math.floor(Date.now() / 1000), 1800);
        return { publishing: warmup.publishing, recognition: sign(warmup.recognition), trust };
      })());
  const now = Math.floor(Date.now() / 1000);
  const { grant, registration, publishing, recognition } = buildServiceInputs(now, options.grantSeconds ?? 1800);
  const managedBindings = { MANAGED_PUBLISHING_PROFILE: "managed-web2", MANAGED_PUBLISHING_CONFIGURATION_JSON: canonical(options.deferredOriginal ? { ...publishing, registrations: [] } : publishing),
    SERVICE_CONFIGURATION_TRUST_JSON: canonical(trust), SERVICE_ORIGIN: registration.serviceOrigin, SERVICE_PROFILE_HASH: hashText("managed fixture profile"),
    SERVICE_BUDGET_PERIOD: "managed-fixture", SERVICE_REQUEST_CAP: "8", ACRCLOUD_HOST: credentials.host, ACRCLOUD_ACCESS_KEY: credentials.accessKey,
    ACRCLOUD_ACCESS_SECRET: credentials.accessSecret, OPENAI_API_KEY: "excluded", MODERATION_SIGNER_PRIVATE_KEY: `0x${"41".repeat(32)}`,
    FILEBASE_IPFS_TOKEN: "explicit-outside-provider-fixture-token" };
  const recognitionBindings = { MANAGED_PUBLISHING_CONFIGURATION_JSON: canonical(publishing), RECOGNITION_CONFIGURATION_JSON: canonical(sign(recognition)), SERVICE_CONFIGURATION_TRUST_JSON: canonical(trust),
    RECOGNITION_SIGNER_PRIVATE_KEY: signerKey, ACRCLOUD_HOST: credentials.host, ACRCLOUD_ACCESS_KEY: credentials.accessKey,
    ACRCLOUD_ACCESS_SECRET: credentials.accessSecret, ACRCLOUD_CATALOG_TOKEN: "explicit-outside-provider-fixture-token" };
  let providerRequests = 0, uploads = 0, identifies = 0, deletes = 0, lostUpload = false, lostIdentify = false, providerOutage = false, consume = true, pinAdds = 0;
  let canonicalActionHook: { action: string; run(): Promise<unknown> } | undefined;
  const files = new Map<string, { id: number; bucket_id: number; title: string; acr_id: string; state: number; user_defined: unknown }>();
  const pinnedObjects = new Map<string, Uint8Array>();
  let buildCanonicalPorts: (() => Promise<CatalogPublicationPorts>) | undefined, afterRead: (() => Promise<unknown>) | undefined;
  const outsideResponse = async (request: { url: string; method: string; headers: Iterable<[string, string]>; arrayBuffer(): Promise<ArrayBuffer> }) => {
    const url = new URL(request.url);
    if (url.origin === new URL(chain.deployment.rpcUrl).origin) {
      const response = await fetch(request.url, { method: request.method, headers: Object.fromEntries(request.headers),
        ...(!["GET", "HEAD"].includes(request.method) ? { body: await request.arrayBuffer() } : {}), redirect: "manual" });
      const hook = afterRead; afterRead = undefined; await hook?.(); return response;
    }
    if (url.origin === chain.deployment.origin) {
      const bytes = await request.arrayBuffer(), wire = JSON.parse(new TextDecoder().decode(bytes)),
        response = await http!.transport(new Request(request.url, { method: request.method,
          headers: Object.fromEntries(request.headers), body: bytes, redirect: "manual" }));
      if (canonicalActionHook && canonicalActionHook.action === wire.payload?.action) { const hook = canonicalActionHook; canonicalActionHook = undefined; await hook.run(); }
      return response;
    }
    if (url.pathname === "/api/v0/add") {
      pinAdds++;
      if (!options.confirmPins) return new Response(null, { status: 503 });
      const form = await new Request(request.url, { method: "POST", headers: Object.fromEntries(request.headers), body: await request.arrayBuffer() }).formData();
      const file = form.get("file");
      assert(file && typeof file !== "string", "pin_upload_file_missing");
      const bytes = new Uint8Array(await file.arrayBuffer());
      const intent = await preparePin(bytes, file.type === "application/json" ? "application/json" : "audio/mpeg");
      const cid = intent.uri.slice(7);
      pinnedObjects.set(cid, bytes);
      return Response.json({ Name: "content", Hash: cid, Size: String(bytes.byteLength) });
    }
    if (options.confirmPins && url.pathname === "/api/v0/pin/ls") return filebasePinLs(url, pinnedObjects.keys());
    if (options.confirmPins && url.pathname.startsWith("/ipfs/")) {
      const cid = url.pathname.slice("/ipfs/".length), bytes = pinnedObjects.get(cid);
      if (bytes) return new Response(new Uint8Array(bytes), { status: 200 });
    }
    // Only outside ACRCloud transport is simulated. All provider adapters,
    // signatures, canonical HTTP and durable journals are the actual owners.
    providerRequests++;
    if (url.hostname === credentials.host) {
      identifies++;
      if (lostIdentify) { lostIdentify = false; throw Error("explicit lost outside identification reply"); }
      if (providerOutage) return new Response(null, { status: 503 });
      const row = [...files.values()][0];
      return Response.json({ status: { code: row ? 0 : 1001 }, metadata: { custom_files: row ? [{ acrid: row.acr_id }] : [] } });
    }
    assert.equal(url.origin, binding.catalogOrigin);
    if (request.method === "DELETE") deletes++;
    if (request.method === "POST") {
      uploads++;
      const form = await new Request(request.url, { method: "POST", headers: Object.fromEntries(request.headers), body: await request.arrayBuffer() }).formData(),
        title = String(form.get("title")), row = { id: uploads, bucket_id: 123, title, acr_id: "custom-" + uploads, state: 1,
          user_defined: JSON.parse(String(form.get("user_defined"))) };
      files.set(title, row);
      if (lostUpload) { lostUpload = false; throw Error("explicit provider lost upload reply after retained outside effect"); }
      return Response.json({ data: row });
    }
    return Response.json({ data: [...files.values()].filter(row => row.title === url.searchParams.get("search")), next_page_url: null });
  };
  const outbound = async (request: Parameters<typeof outsideResponse>[0]) => {
    const response = await outsideResponse(request);
    return new MiniflareResponse([204, 205, 304].includes(response.status) ? null : await response.arrayBuffer(),
      { status: response.status, statusText: response.statusText, headers: Object.fromEntries(response.headers) });
  };
  const managedOptions = () => ({ modules: true, script: managedCode, compatibilityDate: "2026-08-06",
    compatibilityFlags: ["nodejs_compat"], d1Databases: { DB: "managed-db" }, r2Buckets: ["MEDIA"], queueProducers: { JOBS: "managed" },
    bindings: managedBindings, outboundService: outbound });
  const recognitionOptions = () => ({ modules: true, script: recognitionCode, compatibilityDate: "2026-08-06",
    compatibilityFlags: ["nodejs_compat"], d1Databases: { DB: "recognition-db", ADMISSION_DB: "managed-db" }, queueProducers: { JOBS: "recognition" },
    ...(consume ? { queueConsumers: { recognition: { maxBatchSize: 1, maxBatchTimeout: 0, maxRetries: 1 } } } : {}),
    bindings: recognitionBindings, outboundService: outbound });
  const runtimeState = await mkdtemp(join(tmpdir(), "pirate-managed-journals-"));
  await mkdir(join(evidenceRoot, runId), { recursive: true, mode: 0o700 });
  await writeFile(join(evidenceRoot, runId, "runtime-journals.json"), JSON.stringify({ runtimeState,
    retention: "Owned actual managed/recognition D1 files retained in private inherited TMPDIR; no keys or credentials copied" }), { mode: 0o600 });
  const optionsForRuntime = () => ({ d1Persist: join(runtimeState, "d1"), workers: [{ name: "managed", ...managedOptions() }, { name: "recognition", ...recognitionOptions() }] });
  const runtime = new Miniflare(optionsForRuntime());
  const runRuntimeProxy = createProxyQueue();
  async function updateRuntime() {
    await runRuntimeProxy(async () => {
      await runtime.setOptions(optionsForRuntime());
      // Miniflare poisons old stubs on restart; reopen the same durable DBs.
      rawDb = await runtime.getD1Database("DB", "managed");
      rawRecognitionDb = await runtime.getD1Database("DB", "recognition");
    });
  }
  cleanups.push(() => runtime.dispose());
  const recognitionFetch = async (url: string, init: RequestInit) =>
    nodeResponse(await (await runtime.getWorker("recognition")).fetch(url, await workerRequestInit(new Request(url, init))));
  let agent: Awaited<ReturnType<typeof startManagedKeyAgent>> | undefined,
    key: Awaited<ReturnType<typeof createManagedKeyClient>> | undefined,
    lease: Awaited<ReturnType<typeof acquireOperation>> | undefined,
    installed: SignedRecord<InstalledWeb2ManagedServiceInputs> | undefined, lost: string | undefined,
    redirect = false, attachCalls = 0, crossed = 0, root: string | undefined;
  let rawDb = await runtime.getD1Database("DB", "managed"), rawRecognitionDb = await runtime.getD1Database("DB", "recognition");
  const db = serializeD1Database(() => rawDb, runRuntimeProxy),
    recognitionDb = serializeD1Database(() => rawRecognitionDb, runRuntimeProxy);
  const rows = async () => (await db.prepare("SELECT * FROM managed_publishing_admissions ORDER BY original_id").all()).results;
  const budgets = async () => (await db.prepare("SELECT * FROM spending_budgets ORDER BY scope,period,asset").all()).results;
  function recognitionRecoveryWakes() {
    const woken = new Set<string>(); let nextRecovery = 0;
    return async () => {
      const { results } = await recognitionDb.prepare("SELECT recording_id,state,attempt,lease_until FROM shared_recognition_recordings ORDER BY recording_id")
        .all<Pick<Recording, "recording_id" | "state" | "attempt" | "lease_until">>();
      const now = Date.now(), phases = results.length ? results.map(r => `${r.recording_id}:${r.state}`) : ["before-recording"];
      if (results.some(r => r.lease_until > now) || (results.length && results.every(r => ["ready", "failed", "deleted"].includes(r.state)))) return;
      // Polling must not flood the serial broker with duplicate reservations.
      // A new attempt is ownership evidence, never permission for another wake.
      if (phases.every(phase => woken.has(phase)) && now < nextRecovery) return;
      phases.forEach(phase => woken.add(phase)); nextRecovery = now + 60000;
      assert.equal((await (await runtime.getWorker("recognition")).scheduled()).outcome, "ok");
    };
  }
  let http: Awaited<ReturnType<typeof canonicalHttpFixture>> | undefined;
  try {
    await runAlchemyD1Migrations(db, pkgDirs.migrationsDir);
    await runAlchemyD1Migrations(recognitionDb, pkgDirs.recognitionMigrationsDir);
    if (!options.deferredOriginal) await provisionManagedPublishingInputs(db, publishing, trust);
    await provisionSharedRecognitionInputs(recognitionDb, sign(recognition), trust);
    http = await canonicalHttpFixture(new Map([
      [registration.serviceOrigin, async (request: Request) => nodeResponse(await runtime.dispatchFetch(request.url, await workerRequestInit(request)))],
      [registration.scope.origin, async (request: Request) => {
        assert(buildCanonicalPorts);
        try { return await communityCanonicalFetch(request, await buildCanonicalPorts()); }
        catch { return Response.json({ error: "canonical_source_unavailable" }, { status: 403 }); }
      }],
      [profile.origin, async (request: Request) => recognitionFetch(request.url, {
        method: request.method, headers: Object.fromEntries(request.headers), body: await request.arrayBuffer(), redirect: "manual" })],
    ]), join(evidenceRoot, runId, "http"));
    cleanups.push(() => http!.close());
    const transport = async (request: Request) => {
      if (new URL(request.url).origin !== registration.serviceOrigin) { crossed++; throw Error("crossed origin"); }
      const action = new URL(request.url).pathname.split("/").at(-1)!;
      if (action === "attach") attachCalls++;
      const response = await http!.transport(request);
      if (lost === action) { lost = undefined; throw Error("explicit lost HTTP response after actual handler completed"); }
      if (redirect) { redirect = false; return new Response(null, { status: 302, headers: { location: "https://unadmitted.invalid/" } }); }
      return response;
    };
    const selectionBody = { schema: "pirate.web2-configured-owner-grant/1" as const, scope: registration.scope,
      grant: registration.grant, admissionReference: registration.admissionReference };
    const selection = { ...selectionBody, selectionDigest: hashJson(selectionBody) };
    const request = async (action: string, body: unknown, headers: Record<string, string> = {}) => { const response = await transport(new Request(registration.serviceOrigin + "/v1/managed-publishing/" + action, {
      method: "POST", headers: { "content-type": "application/json", authorization: "Bearer " + credential,
        "x-pirate-installation": installationId, "x-pirate-admission": registration.admissionReference, ...headers }, body: canonical(body),
    })); return new AdmissionResponse(response.body, { status: response.status, statusText: response.statusText, headers: response.headers }); };
    const publisherPolicy: HostedPolicy = { schema: "pirate.hosted-enrollment-policy/1", pilotId: "managed-service-local-fixture",
      serviceOrigin: "https://enrollment.fixture.example", deployment: { schema: "pirate.web2-directory/3", chainId: 6343,
        directory: chain.profile.directory, directoryCodeHash: chain.profile.directoryCodeHash, directoryAbiSha256: chain.profile.directoryAbiSha256,
        sourceCommit: chain.profile.sourceCommit, deploymentBlock: chain.profile.deploymentBlock },
      registrar: chain.original.plan.registrar, funder: chain.original.plan.registrar, registrarRevision: "1", noticeSha256: hashText("explicit local fixture notice"),
      inviteMaxSeconds: 1800, challengeSeconds: 600, maxSafeBlockAgeSeconds: 600, broadcastRetrySeconds: 10, maxBroadcastAttempts: 2,
      registrationGas: "3000000", topupGas: "50000", maxFeePerGas: "2000000000", maxPriorityFeePerGas: "1000000", extraFeeCeiling: "0", extraFeeField: "none",
      globalCeiling: "1000000000000000000", communityCeiling: "500000000000000000", recipientCeiling: "200000000000000000",
      controllerInitialWei: "10000000000000000", publisherInitialWei: "10000000000000000" };
    const current = async () => {
        const read = await readWeb2Community(chain.client, chain.profile, {
          now: () => BigInt(Math.floor(Date.now() / 1000)),
          maxSafeBlockAgeSeconds: BigInt(chain.deployment.freshness.maxSafeBlockAgeSeconds),
        }, communityIpfsTransport(chain.deployment));
        assert.equal(read.eligibility.status, "available");
        return read.config;
      },
      ownerVerification = { client: chain.client, currentConfiguration: current, now: () => Math.floor(Date.now() / 1000),
        maxSafeBlockAgeSeconds: BigInt(chain.deployment.freshness.maxSafeBlockAgeSeconds) },
      authorizationBody: OwnerAuthorization = { schema: options.typedOwnerAuthorization ? "pirate.owner-publishing-authorization/2" : "pirate.owner-publishing-authorization/1", communityId: grant.communityId,
        ownerWallet: grant.ownerWallet, policy: grant.policy, validFrom: grant.validFrom, expiresAt: grant.expiresAt },
      signedOwner = { authorization: authorizationBody, signature: options.typedOwnerAuthorization
        ? await web2Controller.signTypedData(ownerAuthorizationTypedData(authorizationBody, chain.current()))
        : await web2Controller.signMessage({ message: { raw: hashJson(authorizationBody) } }) },
      authorization = (await validateOwnerAuthorization(signedOwner, chain.current(), ownerVerification)).authorization,
      attachmentBody = { schema: "pirate.web2-publishing-attachment/1" as const, selection, authorization: signedOwner,
        custodyBindingDigest: registration.custody.custodyBindingDigest },
      attachment = { ...attachmentBody, digest: hashJson(attachmentBody) };
    let activeGrant = grant, activeSignedOwner = signedOwner, activeAuthorization = authorization, activeAttachment = attachment;
    const ownerPorts = (config: ReturnType<typeof chain.current>) => ownerSongRuntime({ DB: communityDb, MEDIA: communityMedia, COMMUNITY_PUBLISHER_PRIVATE_KEY: `0x${"11".repeat(32)}`,
        MANAGED_PROFILE_HASH: managedBindings.SERVICE_PROFILE_HASH, OWNER_GRANT_JSON: canonical(activeGrant), OWNER_AUTHORIZATION_JSON: canonical(activeSignedOwner),
        ...(options.typedOwnerAuthorization ? { WEB2_PUBLISHING_ATTACHMENT_JSON: canonical(activeAttachment), WEB2_PUBLISHING_ATTACHMENT_SHA256: activeAttachment.digest,
          WEB2_PUBLISHING_SELECTION_SHA256: activeAttachment.selection.selectionDigest, OWNER_GRANT_ADMISSION_REFERENCE: activeAttachment.selection.admissionReference } : {}),
        RECOGNITION_PROFILE_JSON: canonical(profile), CATALOG_TRANSPORT: request => http!.transport(request),
        CATALOG_ACCOUNT_FENCE: async (account, wallet, author) => {
          const row = await communityDb.prepare(`SELECT a.account_id FROM community_accounts a JOIN credential_bindings b ON b.account_id=a.account_id
            WHERE a.account_id=? AND a.author_id=? AND b.subject=? AND b.network=6343`).bind(account, author, wallet).first();
          assert(row, "actual account binding changed");
        } }, config, current, async () => {
          const response = await runtime.dispatchFetch(registration.serviceOrigin + "/health", { headers: {
            "x-pirate-community": activeGrant.communityId, "x-pirate-owner-grant": activeGrant.sha256 } });
          const body = await response.json() as { ownerRelease?: { configured: boolean } };
          return response.ok && body.ownerRelease?.configured === true;
        }, chain.deployment);
    buildCanonicalPorts = async () => {
      const livePorts = ownerPorts(await current());
      assert(livePorts.catalog);
      return livePorts.catalog;
    };
    const client = () => reservationClient({ profile, publisher: web2Publisher, transport: request => http!.transport(request),
      current: async intent => assert.deepEqual((await readCanonicalIntent(await buildCanonicalPorts!(), intent.jobId)).intent, intent),
      beforeSend: async intent => {
        const job = await communityDb.prepare("SELECT job_id FROM publication_jobs WHERE job_id=? AND lease_token IS NOT NULL AND lease_until>?")
          .bind(intent.jobId, Date.now()).first(); assert(job, "actual publication lease lost");
      } });
    let generation = 1;
    const installedBody = (): InstalledWeb2ManagedServiceInputs => {
      const r = structuredClone(registration); r.custody.generation = generation;
      const { custodyBindingDigest: _digest, ...body } = r.custody; r.custody.custodyBindingDigest = hashJson(body);
      return { schema: "pirate.linux-web2-managed-service-inputs/1", installationId, serviceTrust: trust, registration: sign(r), publisherPolicy: policyDocument(publisherPolicy),
        managedProfileHash: hashText("managed fixture profile") };
    };
    return {
      get db() { return db; }, chain, registration, selection, publisherKey, credential, rows, budgets,
      packageInputs: () => ({ publishing: structuredClone(publishing), recognition: sign(recognition), trust: structuredClone(trust) }),
      afterNextCanonicalRead: (hook: () => Promise<unknown>) => { afterRead = hook; },
      afterCanonicalAction: (action: string, run: () => Promise<unknown>) => { canonicalActionHook = { action, run }; }, pinAdds: () => pinAdds,
      health: (headers: Record<string, string> = {}) => runtime.dispatchFetch(registration.serviceOrigin + "/health", { headers }),
      async setManagedProfileHash(hash: Hex) {
        managedBindings.SERVICE_PROFILE_HASH = hash;
        await updateRuntime();
      },
      async setPrivatePracticeTargets(targets?: Record<Hex, Address>) {
        const currentConfig = JSON.parse(managedBindings.MANAGED_PUBLISHING_CONFIGURATION_JSON) as ManagedPublishingConfiguration;
        const { privatePracticeTargets: _dropped, ...base } = currentConfig;
        const next: ManagedPublishingConfiguration = targets === undefined ? base : { ...base, privatePracticeTargets: targets };
        managedBindings.MANAGED_PUBLISHING_CONFIGURATION_JSON = canonical(next);
        recognitionBindings.MANAGED_PUBLISHING_CONFIGURATION_JSON = managedBindings.MANAGED_PUBLISHING_CONFIGURATION_JSON;
        await updateRuntime();
      },
      async activeRegistry(state: "disabled" | "removed") {
        managedBindings.MANAGED_PUBLISHING_CONFIGURATION_JSON = canonical({ ...publishing,
          registrations: state === "removed" ? [] : publishing.registrations,
          disabledAdmissionReferences: state === "disabled" ? [registration.admissionReference] : [] });
        recognitionBindings.MANAGED_PUBLISHING_CONFIGURATION_JSON = managedBindings.MANAGED_PUBLISHING_CONFIGURATION_JSON; await updateRuntime();
      },
      async provisionChangedOriginal(change: (value: ManagedPublishingRegistration) => void) {
        const r = structuredClone(registration); r.scope.enrollmentId = hashText(randomUUID()); r.admissionReference += ":" + randomUUID(); change(r);
        return provisionManagedPublishingInputs(db, { ...publishing, registrations: [sign(r)] }, trust);
      },
      admissionGate: (target: ManagedPublishingRegistration = registration) => configuredPublishingAdmission({ DB: db, MANAGED_PUBLISHING_CONFIGURATION_JSON: managedBindings.MANAGED_PUBLISHING_CONFIGURATION_JSON,
        SERVICE_CONFIGURATION_TRUST_JSON: canonical(trust) }).gate(target),
      async provisionRotatedWindow(opts: { validFrom?: number; expiresAt?: number; admissionReference?: string; mutate?: (r: ManagedPublishingRegistration) => void; deployWorkers?: boolean; now?: number } = {}) {
        const currentConfig = JSON.parse(managedBindings.MANAGED_PUBLISHING_CONFIGURATION_JSON) as ManagedPublishingConfiguration;
        const r2 = structuredClone(registration);
        r2.admissionReference = opts.admissionReference ?? `${registration.admissionReference}:rot-${randomUUID()}`;
        const validFrom = opts.validFrom ?? registration.grant.expiresAt;
        const expiresAt = opts.expiresAt ?? (validFrom + 1800);
        r2.grant = validateOwnerGrant({ ...r2.grant, validFrom, expiresAt, sha256: ownerGrantDigest({ ...r2.grant, validFrom, expiresAt }) });
        opts.mutate?.(r2);
        const signed2 = sign(r2);
        const nextPublishing: ManagedPublishingConfiguration = { ...currentConfig, registrations: [signed2] };
        await provisionManagedPublishingInputs(db, nextPublishing, trust, opts.now);
        const sel2 = selectionFor(r2);
        if (opts.deployWorkers !== false) {
          managedBindings.MANAGED_PUBLISHING_CONFIGURATION_JSON = canonical(nextPublishing);
          recognitionBindings.MANAGED_PUBLISHING_CONFIGURATION_JSON = managedBindings.MANAGED_PUBLISHING_CONFIGURATION_JSON;
          recognitionBindings.RECOGNITION_CONFIGURATION_JSON = canonical(sign({ ...recognition, communities: [signed2] }));
          await updateRuntime();
        }
        const req2 = async (action: string, body: unknown, headers: Record<string, string> = {}) => {
          const response = await transport(new Request(r2.serviceOrigin + "/v1/managed-publishing/" + action, {
            method: "POST", headers: { "content-type": "application/json", authorization: "Bearer " + credential,
              "x-pirate-installation": installationId, "x-pirate-admission": r2.admissionReference, ...headers }, body: canonical(body),
          }));
          return new AdmissionResponse(response.body, { status: response.status, statusText: response.statusText, headers: response.headers });
        };
        return {
          registration: r2, signed: signed2, selection: sel2,
          prepare: (scope: Record<string, unknown> = {}, headers?: Record<string, string>) => req2("prepare", { scope: { ...r2.scope, ...scope } }, headers),
          attach: () => req2("attach", { selectionDigest: sel2.selectionDigest }),
          reconcile: () => req2("reconcile", { selectionDigest: sel2.selectionDigest }),
          health: () => runtime.dispatchFetch(r2.serviceOrigin + "/health", { headers: {
            "x-pirate-community": r2.scope.communityId, "x-pirate-owner-grant": r2.grant.sha256 } }),
          async activateHostWindow() {
            const nextAuthBody: OwnerAuthorization = { schema: options.typedOwnerAuthorization ? "pirate.owner-publishing-authorization/2" : "pirate.owner-publishing-authorization/1",
              communityId: r2.grant.communityId, ownerWallet: r2.grant.ownerWallet, policy: r2.grant.policy,
              validFrom: r2.grant.validFrom, expiresAt: r2.grant.expiresAt };
            const nextSignedOwner = { authorization: nextAuthBody, signature: options.typedOwnerAuthorization
              ? await web2Controller.signTypedData(ownerAuthorizationTypedData(nextAuthBody, chain.current()))
              : await web2Controller.signMessage({ message: { raw: hashJson(nextAuthBody) } }) };
            const nextAuthorization = (await validateOwnerAuthorization(nextSignedOwner, await current(), ownerVerification)).authorization;
            const nextAttachmentBody = { schema: "pirate.web2-publishing-attachment/1" as const, selection: sel2, authorization: nextSignedOwner,
              custodyBindingDigest: r2.custody.custodyBindingDigest };
            activeGrant = r2.grant;
            activeSignedOwner = nextSignedOwner;
            activeAuthorization = nextAuthorization;
            activeAttachment = { ...nextAttachmentBody, digest: hashJson(nextAttachmentBody) };
          },
        };
      },
      async reserveWithGateCondition(original: { operationId: string; requestHash: Hex; asset: "pin_adds"; requested: string }, condition: ReservationCondition) {
        const owner = ownerWindowCondition(grant);
        // Tests the adapter predicate against actual existing D1 transaction
        // guards. The v3 live/replay case separately uses W1's committed lazy supplier.
        await reserveBudget(db, original.operationId, original.requestHash, [ownerBudgetKey(grant, original.asset)], original.requested,
          { clause: `(${owner.clause}) AND (${condition.clause})`, binds: [...owner.binds, ...condition.binds], code: condition.code });
      },
      async reservationCount(id: string) { return (await db.prepare("SELECT count(*) AS n FROM spending_reservations WHERE reservation_id=?").bind(id).first<{ n: number }>())!.n; },
      async pinAudioOriginal(intent: AcceptedIntent) {
        const context = (await readCanonicalIntent(await buildCanonicalPorts!(), intent.jobId)).input.context,
          issuedAt = Math.floor(Date.now() / 1000), signed = await signServiceRequest(web2Publisher, { action: "release_pin", communityId: chain.profile.communityId,
            communityOrigin: grant.communityOrigin, serviceOrigin: registration.serviceOrigin, configurationRevision: chain.current().configurationRevision,
            nonce: hashText(randomUUID()), issuedAt, expiresAt: issuedAt + 120 }, { context, role: "audio" });
        return http!.transport(new Request(registration.serviceOrigin + "/v1/owner-releases/pin", { method: "POST",
          headers: { "content-type": "application/json" }, body: canonical(signed) }));
      },
      async pinAudioStatus(intent: AcceptedIntent) {
        const context = (await readCanonicalIntent(await buildCanonicalPorts!(), intent.jobId)).input.context,
          issuedAt = Math.floor(Date.now() / 1000), signed = await signServiceRequest(web2Publisher, { action: "release_pin_status", communityId: chain.profile.communityId,
            communityOrigin: grant.communityOrigin, serviceOrigin: registration.serviceOrigin, configurationRevision: chain.current().configurationRevision,
            nonce: hashText(randomUUID()), issuedAt, expiresAt: issuedAt + 120 }, { context, role: "audio" });
        return http!.transport(new Request(registration.serviceOrigin + "/v1/owner-releases/pin/status", { method: "POST",
          headers: { "content-type": "application/json" }, body: canonical(signed) }));
      },
      async waitForDatabaseExpiry() {
        const deadline = Date.now() + 180_000;
        for (;;) {
          const row = await db.prepare("SELECT unixepoch() AS now").first<{ now: number }>();
          assert(row); if (row.now >= grant.expiresAt) return;
          assert(Date.now() < deadline, "actual D1 clock did not reach the original expiry");
          await new Promise(resolve => setTimeout(resolve, 100));
        }
      },
      async withRecognitionJournalCandidate(field: "epoch" | "restoreAnchorSha256", suffix: string,
        inspect: (input: { db: D1Database; provision(): Promise<void> }) => Promise<void>) {
        const isolated = new Miniflare({ modules: true, script: "export default { fetch() { return new Response(null, {status:404}); } };",
          compatibilityDate: "2026-08-06", d1Databases: ["DB"] });
        try {
          const db = await isolated.getD1Database("DB"); await schema(db, "packages/recognition/schema.sql");
          // Deliberately malformed signed wire JSON, not a cast pretending the digest is valid.
          const candidate = JSON.parse(canonical(recognition)); candidate.journal[field] += suffix;
          const record = sign(candidate);
          await inspect({ db, provision: () => provisionSharedRecognitionInputs(db, record, trust) });
          const count = await db.prepare("SELECT count(*) AS n FROM shared_recognition_installation").first<{ n: number }>();
          assert(count); journalCandidateEvidence.push({ field, suffix: JSON.stringify(suffix), installationRows: count.n });
        } finally { await isolated.dispose(); }
      },
      waitPastGrantExpiry: () => new Promise<void>(resolve => setTimeout(resolve, Math.max(0, (grant.expiresAt + 1) * 1000 - Date.now()))),
      async replaceActualPublisherKey() { assert(root); await writeFile(join(root, "keys/publisher"), Buffer.from("52".repeat(32), "hex"), { mode: 0o600 }); },
      async replaceActualServiceCredential() { assert(root); await writeFile(join(root, "keys/service-auth"), randomBytes(32).toString("base64url"), { mode: 0o600 }); },
      prepare: (scope: Record<string, unknown> = {}, headers?: Record<string, string>) => request("prepare", { scope: { ...registration.scope, ...scope } }, headers),
      attach: () => request("attach", { selectionDigest: selection.selectionDigest }),
      reconcile: () => request("reconcile", { selectionDigest: selection.selectionDigest }),
      ownerRequest: () => runtime.dispatchFetch(registration.serviceOrigin + "/health", { headers: {
        "x-pirate-community": registration.scope.communityId, "x-pirate-owner-grant": registration.grant.sha256 } }),
      loseReply: (action: string) => { lost = action; }, redirectNextReply: () => { redirect = true; }, attachCalls: () => attachCalls,
      crossOriginRequests: () => crossed, restart: () => updateRuntime(),
      revoke: () => revokeManagedPublishingAdmission(db, registration.admissionReference),
      markAttaching: () => db.prepare("UPDATE managed_publishing_admissions SET state='attaching' WHERE selection_digest=?").bind(selection.selectionDigest).run(),
      async withChangedRegistration(change: "scope" | "grant" | "custody" | "issuer", action: () => Promise<Response>) {
        const r = structuredClone(registration);
        if (change === "scope") r.scope.controller = address(web2Owner.address.toLowerCase());
        if (change === "grant") { r.grant.limits.songs++; r.grant.sha256 = ownerGrantDigest(r.grant); }
        if (change === "custody") { r.custody.generation++; const { custodyBindingDigest: _digest, ...c } = r.custody; r.custody.custodyBindingDigest = hashJson(c); }
        if (change === "issuer") r.issuerKeyId = "unadmitted-issuer";
        const before = managedBindings.MANAGED_PUBLISHING_CONFIGURATION_JSON;
        managedBindings.MANAGED_PUBLISHING_CONFIGURATION_JSON = canonical({ ...publishing, registrations: [sign(r)] });
        await updateRuntime();
        try { return await action(); } finally { managedBindings.MANAGED_PUBLISHING_CONFIGURATION_JSON = before; await updateRuntime(); }
      },
      async provisionReplacement(limits: OwnerBudgetGrant["limits"]) {
        const r = structuredClone(registration); r.scope.enrollmentId = hashText("distinct replacement original"); r.admissionReference += ":replacement";
        r.grant.limits = limits; r.grant.sha256 = ownerGrantDigest(r.grant);
        return provisionManagedPublishingInputs(db, { ...publishing, registrations: [sign(r)] }, trust);
      },
      async linuxInputs(activation?: { directory: string; installPlanFile: string; attended?: boolean }) {
        if (!key || !lease) {
          root = await mkdtemp(join(tmpdir(), "pirate-managed-services-")); await privateDirectory(root);
          const leases = join(root, "lease"), keys = join(root, "keys");
          await mkdir(leases, { mode: 0o700 }); await mkdir(keys, { mode: 0o700 }); await privateDirectory(leases); await privateDirectory(keys);
          const identity = await processIdentity(process.pid); assert(identity);
          lease = await acquireOperation(leases, "managed-service-fixture", installationId, { selection: selection.selectionDigest }, identity.pidNamespace);
          const material = [{ ref: "publisher", bytes: publisherKey }, { ref: "service-auth", bytes: Buffer.from(credential) }, { ref: "host-issuer", bytes: privateIssuer },
            { ref: "community-media", bytes: randomBytes(32) }, { ref: "community-speech", bytes: randomBytes(32) }];
          for (const item of material) await writeFile(join(keys, item.ref), item.bytes, { mode: 0o600 });
          const authenticationKey = randomBytes(32), socket = join(keys, "agent.sock");
          await writeFile(join(keys, "channel-auth"), authenticationKey, { mode: 0o600 });
          agent = await startManagedKeyAgent({ socket, directory: keys, installationId, authenticationKey, lease,
            keys: material.map(item => ({ ref: item.ref, generation: 1, path: join(keys, item.ref), bytes: item.bytes.length,
              ...(activation?.attended && item.ref === "service-auth" ? {
                attended: { managedInputsFile: join(root!, "installed-inputs.json"), inputsTrust: trust },
              } : {}) })),
            ...(activation ? { web2Signing: { directory: activation.directory, admissions: [
              { purpose: "publishing-activation" as const, generation: 1, installPlanFile: activation.installPlanFile },
            ] } } : {}),
            signingKeyFile: join(keys, "host-issuer"), trust, permittedProfileDigests: new Set(), capturedRoots: [join(root, "never-key-payload")] });
          cleanups.push(async () => { await agent!.close(); await rm(root!, { recursive: true }); });
          key = await createManagedKeyClient({ socket, installationId, authenticationKey, lease });
          cleanups.push(async () => { key!.dispose(); });
          authenticationKey.fill(0);
          installed = await provisionWeb2ManagedServiceInputs({ body: installedBody(), trust, signing: key, keyReference: "host-issuer", generation: 1 });
          await writeFile(join(root, "installed-inputs.json"), canonical(installed), { mode: 0o600 });
        }
        const selectedLease = lease, selectedKey = key; assert(selectedLease && selectedKey && installed);
        return { record: installed, trust, key: selectedKey, lease: selectedLease, now: () => Math.floor(Date.now() / 1000),
          installationId, keyAgentSocket: join(root!, "keys/agent.sock"), keyAuthenticationFile: join(root!, "keys/channel-auth"),
          installedInputsFile: join(root!, "installed-inputs.json"), provisionSigner: sign,
          currentInstalled: async () => { assert(root); return readPrivateJSON<SignedRecord<InstalledWeb2ManagedServiceInputs>>(join(root, "installed-inputs.json")); }, transport };
      },
      async admitDerivedRegistration(signed: SignedRecord<ManagedPublishingRegistration>) {
        assert(options.deferredOriginal);
        const current = JSON.parse(managedBindings.MANAGED_PUBLISHING_CONFIGURATION_JSON) as ManagedPublishingConfiguration;
        assert.equal(current.registrations.length, 0);
        const configured = { ...current, registrations: [structuredClone(signed)] };
        const result = await provisionManagedPublishingInputs(db, configured, trust);
        managedBindings.MANAGED_PUBLISHING_CONFIGURATION_JSON = canonical(configured);
        recognitionBindings.MANAGED_PUBLISHING_CONFIGURATION_JSON = managedBindings.MANAGED_PUBLISHING_CONFIGURATION_JSON;
        await updateRuntime();
        return result;
      },
      async mutateCustodyGeneration() {
        assert(root); generation++;
        await writeFile(join(root, "installed-inputs.json"), canonical(sign(installedBody())), { mode: 0o600 });
      }, async breakLease() {
        assert(lease);
        await writeFile(join(lease.directory, "active-operation.json"), "{}\n", { mode: 0o600 });
      },
      async publisherChallenge() {
        const expiresAt = Math.floor(Date.now() / 1000) + 300;
        const e = { schema: "pirate.hosted-enrollment/1" as const, id: registration.scope.enrollmentId, inviteId,
          allowanceId: hashText("retained fixture allowance"), expiresAt, policyHash: hashJson(policyDocument(publisherPolicy)),
          noticeSha256: publisherPolicy.noticeSha256, plan: chain.original.plan };
        const typedData = JSON.parse(JSON.stringify(enrollmentTypedData(e), (_k, value) => typeof value === "bigint" ? String(value) : value));
        const prepared = checkedHostedPreparation({ schema: e.schema, enrollmentId: e.id, expiresAt, typedData }, e.plan, publisherPolicy, Math.floor(Date.now() / 1000));
        return { operationId: hashJson({ enrollmentId: e.id, purpose: "publisher-enrollment-proof", custodyBindingDigest: registration.custody.custodyBindingDigest }), prepared };
      },
      recognitionWorker: () => runtime.getWorker("recognition"), restartRecognition: () => updateRuntime(),
      async setWakeDelivery(enabled: boolean) { consume = enabled; await updateRuntime(); },
      recognitionClient: client, providerEffects: () => ({ uploads, identifies, deletes }), loseNextUploadReply: () => { lostUpload = true; },
      loseNextIdentifyReply: () => { lostIdentify = true; }, setProviderOutage: (value: boolean) => { providerOutage = value; },
      async waitForUploadCall() {
        const deadline = Date.now() + 120000, recover = recognitionRecoveryWakes();
        while (uploads === 0 && Date.now() < deadline) {
          await recover();
          await new Promise(resolve => setTimeout(resolve, 250));
        }
        assert(uploads > 0, "actual catalog upload transport was never reached");
      },
      async waitForIdentifyCall() {
        for (let attempt = 0; attempt < 200 && identifies === 0; attempt++) await new Promise(resolve => setTimeout(resolve, 50));
        assert(identifies > 0, "actual provider transport was never reached");
      },
      async acceptCanonicalIntent(variant = 0) {
        const authorId = hashText("retained integration author"), wallet = address(web2Owner.address.toLowerCase());
        const existingAccount = await communityDb.prepare("SELECT account_id FROM community_accounts WHERE author_id=?").bind(authorId).first<{ account_id: string }>();
        const existingBinding = existingAccount
          ? await communityDb.prepare("SELECT binding_id FROM credential_bindings WHERE account_id=? AND subject=? AND network=6343").bind(existingAccount.account_id, wallet).first<{ binding_id: string }>()
          : null;
        const session: AccountSession = { account_id: existingAccount?.account_id ?? randomUUID(), author_id: authorId, binding_id: existingBinding?.binding_id ?? randomUUID(),
          wallet, session_hash: hashText("retained integration session"), csrf_token: "fixture-csrf", expires_at: Date.now() + 600000 };
        if (!existingAccount) await communityDb.prepare("INSERT INTO community_accounts VALUES(?,?,?)").bind(session.account_id, session.author_id, Date.now()).run();
        if (!existingBinding) await communityDb.prepare("INSERT INTO credential_bindings VALUES(?,?,'moss',6343,?,?)").bind(session.binding_id, session.account_id, session.wallet, Date.now()).run();
        const livePorts = ownerPorts(await current());
        assert(livePorts.catalog);
        const submissionProfile = { execution: publicationExecutionProfile(livePorts), chainId: 6343, communityId: managedDigest(activeGrant.communityId),
          postsContract: address(activeGrant.destination.postsContract), configurationRevision: chain.current().configurationRevision, publisher: address(activeGrant.destination.publisher),
          moderationSigner: chain.current().policies.moderationSigner, recognition: profile, communityOrigin: activeGrant.communityOrigin },
          audio = new Uint8Array(1600 * 417);
        for (let frame = 0; frame < 1600; frame++) {
          audio.set([0xff, 0xfb, 0x90, 0], frame * 417);
          if (variant > 0) audio[frame * 417 + 4] = variant & 0xff;
        }
        const reserved = await reserveOwnerSubmission(communityDb, session, submissionProfile, activeAuthorization, { title: variant > 0 ? `Managed service original ${variant}` : "Managed service original",
          language: "en", lyrics: variant > 0 ? `Sail away ${variant}` : "Sail away", original: true, acceptedPolicy: activeGrant.policy.version, rating: "general",
          audioSha256: sha256(audio), audioBytes: audio.length, terms: { revision: 1, allowsDerivatives: false } }, randomUUID()),
          upload = () => new Request(activeGrant.communityOrigin + "/upload", { method: "PUT", headers: { "content-type": "audio/mpeg" }, body: audio });
        await uploadAudio(communityDb, communityMedia, session.account_id, reserved.submission_id, upload());
        for (const slot of stemSlots) {
          await reserveStem(communityDb, session.account_id, reserved.submission_id, slot, { sha256: sha256(audio), byteLength: audio.length });
          await uploadStem(communityDb, communityMedia, session.account_id, reserved.submission_id, slot, upload());
        }
        const sealed = await sealSubmission(communityDb, communityMedia, session, submissionProfile, reserved.submission_id, Date.now(), activeAuthorization);
        await leaseJob(communityDb, sealed.jobId, Date.now());
        return (await readCanonicalIntent(livePorts.catalog, sealed.jobId)).intent;
      },
      reservationOriginal: (intent: AcceptedIntent) => recognitionDb.prepare("SELECT reservation_id,intent_json FROM shared_recognition_reservations WHERE reservation_id=?")
        .bind(reservationId(intent)).first<{ reservation_id: string; intent_json: string }>(),
      reservationIdentity: (intent: AcceptedIntent) => recognitionDb.prepare("SELECT reservation_id,intent_json FROM shared_recognition_reservations WHERE reservation_id=?")
        .bind(reservationId(intent)).first<{ reservation_id: string; intent_json: string }>(),
      async waitRecognitionReady(intent: AcceptedIntent) {
        const recover = recognitionRecoveryWakes();
        for (let attempt = 0; attempt < 200; attempt++) {
          try {
            const status = await client().status(intent);
            if (status.state === "ready") return status;
          } catch (error) {
            // Poll only the existing client's pending read result. This never
            // retries a reservation or an outside provider purchase.
            if (!(error instanceof CommunityError && error.code === "recognition_catalog_pending")) throw error;
          }
          // A status read can take eight seconds. Ten more reads after a
          // recording lease expires can outlast the publication lease.
          // The helper already skips active claims and coalesces wakes.
          await recover();
          await new Promise(resolve => setTimeout(resolve, 50));
        }
        throw Error("actual recognition original did not become ready");
      },
      async seedDueRecording() {
        const store = new RecognitionStore(recognitionDb, namespace), p: VerifiedPublication = { namespace, communityId: registration.scope.communityId,
          postId: hashText("incomplete canonical source post"), publicationRevision: 1, configurationRevision: 1,
          creatorKey: `eip155:6343:${registration.scope.ownerWallet}`, audioSha256: hashText("unpublished fixture audio"), audioBytes: 16,
          audioObjectKey: "sealed/incomplete-source", audioRevision: 1, termsRevision: 1, termsSha256: hashText("fixture original terms"),
          allowsDerivatives: false, publicationEvidenceSha256: hashText("explicit incomplete-source negative fixture") };
        const result = await store.enroll(p, await store.catalogRevision()); return result.recording;
      },
      async recognitionDiagnostics() {
        return { recordings: (await recognitionDb.prepare("SELECT * FROM shared_recognition_recordings").all()).results,
          reservations: (await recognitionDb.prepare("SELECT reservation_id,state FROM shared_recognition_reservations").all()).results,
          events: (await recognitionDb.prepare("SELECT kind,evidence_json FROM shared_recognition_events ORDER BY event_id").all()).results,
          provider: { identifies, uploads, deletes, providerRequests }, http: http!.evidence.map(e => ({ origin: e.origin, path: e.path, status: e.status })) };
      },
      async recordingOriginal() { return recognitionDb.prepare("SELECT * FROM shared_recognition_recordings LIMIT 1").first<Recording>(); },
      async recordingIdentity() { return recognitionDb.prepare("SELECT recording_id,audio_sha256 FROM shared_recognition_recordings LIMIT 1").first(); },
      async providerReceiptKinds() { return (await recognitionDb.prepare("SELECT kind FROM shared_recognition_events WHERE kind LIKE 'receipt:%' ORDER BY event_id").all<{ kind: string }>()).results.map(row => row.kind); },
      async providerReceiptCount() { return (await recognitionDb.prepare("SELECT count(*) AS n FROM shared_recognition_events WHERE kind LIKE 'receipt:%'").first<{ n: number }>())!.n; },
      async recognitionFault(fault: "installation" | "profile" | "schema" | "database-schema" | "credentials" | "issuer", action: (worker: Awaited<ReturnType<Miniflare["getWorker"]>>) => Promise<void>) {
        const before = { ...recognitionBindings }, r = JSON.parse(recognitionBindings.RECOGNITION_CONFIGURATION_JSON);
        if (fault === "installation") await recognitionDb.prepare("UPDATE shared_recognition_installation SET journal_epoch=?").bind(hashText("wrong installation")).run();
        if (fault === "database-schema") await recognitionDb.prepare("ALTER TABLE shared_recognition_installation RENAME TO deliberately_unavailable_installation").run();
        if (fault === "profile") { r.body.profile.sha256 = hashText("wrong profile"); recognitionBindings.RECOGNITION_CONFIGURATION_JSON = canonical(sign(r.body)); }
        if (fault === "schema") { r.body.schema = "unsupported"; recognitionBindings.RECOGNITION_CONFIGURATION_JSON = canonical(sign(r.body)); }
        if (fault === "credentials") recognitionBindings.ACRCLOUD_ACCESS_KEY = "wrong key";
        if (fault === "issuer") { r.signature = Buffer.alloc(64).toString("base64url"); recognitionBindings.RECOGNITION_CONFIGURATION_JSON = canonical(r); }
        await updateRuntime();
        try { await action(await runtime.getWorker("recognition")); } finally {
          if (fault === "database-schema") await recognitionDb.prepare("ALTER TABLE deliberately_unavailable_installation RENAME TO shared_recognition_installation").run();
          Object.assign(recognitionBindings, before); await recognitionDb.prepare("UPDATE shared_recognition_installation SET journal_epoch=?").bind(recognitionJournal.epoch).run();
          await updateRuntime();
        }
      },
      async artifact(label: string) {
        const directory = join(evidenceRoot, runId);
        await mkdir(directory, { recursive: true });
        await writeFile(`${directory}/${label}.json`, JSON.stringify({ schema: "pirate.managed-service-integration-evidence/1",
          label, runId, pinAdds, journalCandidateEvidence, sourceRevision: (await promisify(execFile)("git", ["rev-parse", "HEAD"])).stdout.trim(),
          sourceStatus: (await promisify(execFile)("git", ["status", "--short"])).stdout,
          runnerOutcome: "external test runner completion and cleanup required", providerEffects: { uploads, identifies, deletes }, providerReceiptKinds: (await recognitionDb.prepare("SELECT kind FROM shared_recognition_events WHERE kind LIKE 'receipt:%' ORDER BY event_id").all()).results,
          recordings: (await recognitionDb.prepare("SELECT recording_id,audio_sha256,state FROM shared_recognition_recordings").all()).results, registrationTransaction: chain.original.transactionHash, selectionDigest: selection.selectionDigest, grantDigest: grant.sha256,
          admissions: await rows(), budgets: await budgets(), providerRequests, attachCalls, crossed, http: http!.evidence }, null, 2));
      }, close,
    };
  } catch (error) { await close(); throw error; }
  } catch (error) { await close(); throw error; }
}


/** Boundary-only static assets. This is not W1's MOSS page or handshake. */
export async function signingHelperBoundaryFixture(selected?: { directory: string; profile: OperatorSigningClosure; script: string }) {
  const directory = selected?.directory ?? await mkdtemp(join(tmpdir(), "pirate-signing-static-")), assets = join(directory, "assets"),
    entry = selected ? Uint8Array.from(await readFile(join(directory, "operator-signing"))) : new TextEncoder().encode('<!doctype html><script type="module" src="/assets/helper-fixture.js"></script>'),
    chunk = new TextEncoder().encode('document.documentElement.dataset.fixture="static-boundary";'),
    origin = selected?.profile.origin ?? "https://managed-signing.fixture.example";
  if (!selected) { await mkdir(assets); await writeFile(join(directory, "operator-signing"), entry); await writeFile(join(assets, "helper-fixture.js"), chunk); }
  const script = selected?.script ?? await bundle("services/managed-publishing-worker.ts"), profile = selected ? structuredClone(selected.profile) : { schema: "pirate.operator-signing-closure/1", origin,
    contentSecurityPolicy: "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self' https://*.megaeth.com; frame-src https://*.megaeth.com; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
    files: [{ path: "/operator-signing", sha256: sha256(entry), contentType: "text/html" },
      { path: "/assets/helper-fixture.js", sha256: sha256(chunk), contentType: "text/javascript" }] };
  const options = () => ({ name: "signing-static-boundary", modules: true, script, compatibilityDate: "2026-08-06", compatibilityFlags: ["nodejs_compat"],
    assets: { directory, binding: "ASSETS", routerConfig: { invoke_user_worker_ahead_of_assets: true, has_user_worker: true },
      assetConfig: { html_handling: "none" as const, not_found_handling: "none" as const } },
    bindings: { MANAGED_PUBLISHING_PROFILE: "operator-signing-only", OPERATOR_SIGNING_PROFILE_JSON: canonical(profile) } });
  const runtime = new Miniflare(options());
  return { entry, fetch: async (path: string, init?: RequestInit) => {
      const request = new Request(origin + path, init), target = new URL(request.url), local = await runtime.ready,
        headers = Object.fromEntries(request.headers);
      // Actual loopback HTTP preserves Host (undici's Fetch overrides it).
      // Use Miniflare's own original-URL header, as dispatchFetch does, solely
      // to map the selected logical HTTPS origin into the local fixture engine.
      headers.host ??= target.host; headers[CoreHeaders.ORIGINAL_URL] = request.url;
      headers[CoreHeaders.DISABLE_PRETTY_ERROR] = "true";
      const body = new Uint8Array(await request.arrayBuffer());
      return new Promise<Response>((resolve, reject) => {
        const outgoing = httpRequest({ hostname: local.hostname, port: local.port, method: request.method,
          path: target.pathname + target.search, headers }, incoming => {
          const chunks: Uint8Array[] = []; let size = 0;
          incoming.on("data", chunk => { size += chunk.length;
            if (size > 3 * 1024 * 1024) incoming.destroy(Error("fixture_static_response_limit")); else chunks.push(chunk); });
          incoming.on("error", reject); incoming.on("end", () => {
            assert(incoming.statusCode);
            const responseHeaders = new Headers();
            for (const [key, value] of Object.entries(incoming.headers)) if (value !== undefined)
              responseHeaders.set(key, Array.isArray(value) ? value.join(", ") : value);
            resolve(new Response(Uint8Array.from(Buffer.concat(chunks)), { status: incoming.statusCode, headers: responseHeaders }));
          });
        }); outgoing.on("error", reject); outgoing.end(body);
      });
    },
    async changeCsp(value: string) { assert(!selected, "reviewed_artifact_is_read_only"); profile.contentSecurityPolicy = value; await runtime.setOptions(options()); },
    async tamperChunk() { assert(!selected, "reviewed_artifact_is_read_only"); await writeFile(join(assets, "helper-fixture.js"), "changed bytes"); await runtime.setOptions(options()); },
    async artifact(label: string) {
      const output = join(serviceEvidenceRoot, "static-" + randomUUID()); await mkdir(output, { recursive: true });
      await writeFile(join(output, label + ".json"), JSON.stringify({ label, profile, bundleSha256: hashText(script),
        sourceRevision: (await promisify(execFile)("git", ["rev-parse", "HEAD"])).stdout.trim(),
        limitation: selected ? "actual packaged emitted closure HTTP semantics; real MOSS/browser/public TLS UNRUN" : "synthetic static boundary only; real MOSS prompt UNRUN" }, null, 2));
    }, close: () => runtime.dispose() };
}


/** Actual packaged entry, actual pinned Alchemy imports. Negative-only local
 * process: no credentials, provider simulation, Stack runner or deployment. */
export async function managedPackageEntryBoundaryFixture() {
  const directory = await mkdtemp(join(tmpdir(), "pirate-managed-entry-")), entry = join(directory, "alchemy.run.mjs"),
    outcomes: unknown[] = [], state = join(directory, ".alchemy"), prefix = "pirate-managed-v3-fixture",
    planId = hashText("independent v3 reviewed configuration fixture plan");
  await mkdir(join(state, "state", "pirate-managed-firstsong-20261105"), { recursive: true });
  await writeFile(join(state, "state", "pirate-managed-firstsong-20261105", "sentinel"), "test-local historical sentinel, never a real state store");
  const dependencies = await ownedManagedPackageDependencies(); await dependencies.verify();
  await symlink(dependencies.modules, join(directory, "node_modules"), "dir");
  await build({ entryPoints: ["apps/managed-moderation/alchemy.run.ts"], outfile: entry, bundle: true, platform: "node", format: "esm",
    packages: "external", target: "node24", logLevel: "silent" });
  async function stateSnapshot() {
    const files = (await readdir(state, { recursive: true, withFileTypes: true })).filter(item => item.isFile());
    return Promise.all(files.sort((a, b) => join(a.parentPath, a.name).localeCompare(join(b.parentPath, b.name))).map(async item => {
      const path = join(item.parentPath, item.name); return { path: path.slice(state.length + 1), sha256: sha256(await readFile(path)) };
    }));
  }
  return {
    async importPackagedEntry(profile: "managed-web2" | "operator-signing-only", selector: string | undefined) {
      // An independent minimal fresh-package marker is enough to require selection.
      // This is intentionally not a deployable backend/helper package.
      const pkg = { schema: profile === "managed-web2" ? "pirate.managed-web2-services-package/1" : "pirate.managed-signing-helper-package/1",
        packageProfile: profile, prefix,
        identity: { prefix, packageProfile: profile, planId, state: { store: "pirate-encrypted-local", stack: prefix } } },
        bytes = Buffer.from(JSON.stringify(pkg));
      await writeFile(join(directory, "managed-web2-package.json"), bytes);
      const beforeState = await stateSnapshot(), env: NodeJS.ProcessEnv = {
        PATH: process.env.PATH, TMPDIR: process.env.TMPDIR, NO_COLOR: "1", XDG_CONFIG_HOME: join(directory, "config"),
        MANAGED_WEB2_PREFIX: prefix, MANAGED_WEB2_PLAN_ID: planId, MANAGED_WEB2_PACKAGE_DIGEST: sha256(bytes),
      };
      if (selector !== undefined) env.MANAGED_SERVICE_PACKAGE_PROFILE = selector;
      const driver = `try { await import(${JSON.stringify(pathToFileURL(entry).href)}); console.log(JSON.stringify({initialized:true})); }
        catch(error) { console.log(JSON.stringify({error:error instanceof Error?error.message:String(error)})); }`;
      const result = await promisify(execFile)(process.execPath, ["--input-type=module", "--eval", driver], { cwd: directory, env, timeout: 30000 });
      const outcome: unknown = JSON.parse(result.stdout.trim().split("\n").at(-1)!), afterState = await stateSnapshot();
      outcomes.push({ profile, selector: selector ?? null, outcome, beforeState, afterState });
      return { outcome, beforeState, afterState };
    },
    async collectSelectedProfile(profile: "managed-web2" | "operator-signing-only" | "historical-owner" | "historical-registered", omitted: string[]): Promise<ManagedProfileCollection> {
      const fresh = profile === "managed-web2" || profile === "operator-signing-only", packageFile = join(directory, "managed-web2-package.json"),
        pkg = { packageProfile: profile, prefix, identity: { prefix, packageProfile: profile, planId,
          state: { store: "pirate-encrypted-local", stack: prefix } }, publishing: {}, recognition: {}, trust: {},
          configurationDelivery: { schema: "pirate.embedded-managed-configuration/1",
            publishing: hashText("independent fixture publishing configuration delivery"),
            recognition: hashText("independent fixture recognition configuration delivery") },
          operatorSigning: profile === "operator-signing-only" ? { schema: "pirate.operator-signing-closure/1" } : null },
        bytes = Buffer.from(JSON.stringify(pkg)), env: NodeJS.ProcessEnv = {
          PATH: process.env.PATH, TMPDIR: process.env.TMPDIR, NO_COLOR: "1", XDG_CONFIG_HOME: join(directory, "config"),
          SERVICE_ORIGIN: "https://managed.fixture.example", SERVICE_PROFILE_HASH: hashText("independent fixture service profile"),
          PAIRINGS_JSON: "[]", DIRECTORY_PROFILES_JSON: "[]", SERVICE_BUDGET_PERIOD: "fixture", SERVICE_REQUEST_CAP: "8",
          ACRCLOUD_HOST: "identify-eu-west-1.acrcloud.com",
        };
      if (fresh) {
        await writeFile(packageFile, bytes); Object.assign(env, { MANAGED_SERVICE_PACKAGE_PROFILE: profile,
          MANAGED_WEB2_PREFIX: prefix, MANAGED_WEB2_PLAN_ID: planId, MANAGED_WEB2_PACKAGE_DIGEST: sha256(bytes) });
      } else { await rm(packageFile, { force: true }); if (profile === "historical-owner") env.OWNER_GRANT_JSON = "{}"; }
      // These independent public fixture values only resolve Config; no provider
      // layers, real credentials, encrypted store or deployment runner is used.
      const values = Object.fromEntries(["OPENAI_API_KEY", "MODERATION_SIGNER_PRIVATE_KEY", "FILEBASE_IPFS_TOKEN", "ACRCLOUD_ACCESS_KEY",
        "ACRCLOUD_ACCESS_SECRET", "ACRCLOUD_CATALOG_TOKEN", "RECOGNITION_SIGNER_PRIVATE_KEY", "REGISTRATION_OPERATOR_PRIVATE_KEY"]
        .filter(name => !omitted.includes(name)).map(name => [name, "public-profile-fixture:" + name]));
      const driver = `import * as Effect from "effect/Effect"; import * as Config from "effect/Config";
        import * as ConfigProvider from "effect/ConfigProvider"; import * as Redacted from "effect/Redacted";
        import * as Exit from "effect/Exit"; import * as Cause from "effect/Cause";
        import {StackContext} from "alchemy/StackContext";
        const module = await import(${JSON.stringify(pathToFileURL(entry).href)}), stack={name:module.default.stackName,stage:"fixture",resources:{},bindings:{},actions:{}};
        const values=${JSON.stringify(values)}, provider=ConfigProvider.fromUnknown(values), resources=[], configs=[], config={ok:true,allRedacted:true};
        const collected=await Effect.runPromiseExit(module.selectedManagedResources.pipe(Effect.provideService(StackContext, stack),
          Effect.provideService(ConfigProvider.ConfigProvider,provider)));
        if(Exit.isFailure(collected)){config.ok=false;config.error=Cause.pretty(collected.cause);}
        for (const resource of Object.values(stack.resources)) {
          const env=resource.Props?.env ?? {}, secrets=Object.keys(env).filter(name=>Config.isConfig(env[name])||Redacted.isRedacted(env[name])).sort();
          resources.push({id:resource.LogicalId,type:resource.Type,env:Object.keys(env).sort(),secrets,crons:resource.Props?.crons ?? []});
          for (const name of secrets) configs.push({name,input:env[name]});
        }
        for (const {name,input} of configs) try {
          const value=Config.isConfig(input)?await Effect.runPromise(input.pipe(Effect.provideService(ConfigProvider.ConfigProvider,provider))):input;
          if(!Redacted.isRedacted(value)||Redacted.value(value)!==values[name])config.allRedacted=false;
        } catch(error) {config.ok=false;config.error=String(error);break;}
        resources.sort((a,b)=>a.id.localeCompare(b.id)); console.log(JSON.stringify({resources,config}));`;
      const result = await promisify(execFile)(process.execPath, ["--input-type=module", "--eval", driver], { cwd: directory, env, timeout: 30000 }),
        parsed: ManagedProfileCollection = JSON.parse(result.stdout.trim().split("\n").at(-1)!);
      outcomes.push({ profile, omitted, collection: parsed }); return parsed;
    },
    async artifact(label: string) {
      const output = join(serviceEvidenceRoot, "entry-" + randomUUID()); await mkdir(output, { recursive: true });
      await writeFile(join(output, label + ".json"), JSON.stringify({ label, outcomes,
        entrySha256: sha256(await readFile(entry)), sourceRevision: (await promisify(execFile)("git", ["rev-parse", "HEAD"])).stdout.trim(),
        boundary: "actual entry import rejects before its Stack/default initializer; isolated state sentinel unchanged; no provider or deployment runner invoked" }, null, 2));
    },
    close: () => rm(directory, { recursive: true, force: true }),
  };
}


interface ManagedProfileCollection {
  resources: { id: string; type: string; env: string[]; secrets: string[]; crons: string[] }[];
  config: { ok: boolean; allRedacted: boolean; error?: string };
}
