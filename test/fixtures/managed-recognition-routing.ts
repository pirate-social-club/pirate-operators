import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { registerHooks } from "node:module";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import type { TestContext } from "node:test";
import { keccak256, type Hex } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { openSqliteD1 } from "../../deploy/linux/d1-sqlite.ts";
import { canonical, hashJson } from "../../packages/community/common.ts";
import { planDocument } from "../../packages/community/hosted-enrollment.ts";
import { preparePin } from "../../packages/community/ipfs.ts";
import { directoryInstanceId } from "../../packages/community/shared-identity.ts";
import type { Web2CommunityConfig } from "../../packages/community/web2-config-manifest.ts";
import { directoryV3Build, parseWeb2ProfileDocument, web2ProfileDocument } from "../../packages/community/web2-directory.ts";
import { prepareWeb2Registration } from "../../packages/community/web2-registration-chain.ts";
import { learningResultsV5RuntimeTemplate } from "../../packages/protocol/generated/learning-results-v5.ts";
import { ownerGrantDigest } from "../../packages/release/owner-grant.ts";
import { renewalFixture } from "./web2-publishing-renewal.ts";
import { a, h } from "./web2-directory.ts";

// Simulate external chain observations and the Workers storage interface.
// The service checks the signed transaction, deployment, grant and revision.
const posts = "0x6000";
const history = new Map<string, Web2CommunityConfig[]>();
export function readWeb2Community(_client: unknown, profile: { communityId: string }) {
  const revisions = history.get(profile.communityId)!;
  return { config: revisions.at(-1), history: revisions, eligibility: { status: "available" },
    blockNumber: 60n, blockHash: h("f") };
}
export function observeWeb2Registration() { return { status: "consumed" }; }
export function megaethReadClient(_chain: unknown, url: string) {
  const communityId = new URL(url).pathname.slice(1);
  return {
    getBlock: () => ({ hash: h("f"), timestamp: BigInt(Math.floor(Date.now() / 1000)) }),
    getCode: ({ address }: { address: string }) => address === a("3") ? posts : learningResultsV5RuntimeTemplate,
    readContract({ functionName }: { functionName: string }) {
      const original = history.get(communityId)![0];
      const answers: Record<string, unknown> = { VERSION: 5, directory: original.directory,
        communityId, isAdmitted: true, directoryRuntimeHash: directoryV3Build.runtimeCodeHash };
      return answers[functionName];
    },
  };
}

export async function offlineWorker(t: TestContext) {
  const denied = t.mock.method(globalThis, "fetch", async () => { throw Error("unexpected network"); });
  t.after(() => { history.clear(); assert.equal(denied.mock.callCount(), 0); });
  // Node has byte streams but no Workers FixedLengthStream.
  Object.defineProperty(globalThis, "FixedLengthStream", { configurable: true, value: class extends TransformStream {
    constructor(length: number) {
      super({
        transform(bytes: Uint8Array, controller) { length -= bytes.length; assert.ok(length >= 0); controller.enqueue(bytes); },
        flush() { assert.equal(length, 0); },
      });
    }
  } });
  t.after(() => { Reflect.deleteProperty(globalThis, "FixedLengthStream"); });
  const observations = new Map([["../packages/community/chain.ts", "megaethReadClient"],
    ["../packages/community/web2-registration-chain.ts", "observeWeb2Registration"],
    ["../packages/community/web2-directory-reader.ts", "readWeb2Community"]]);
  const hook = registerHooks({
    resolve(name, context, next) {
      const module = (source: string) => ({ shortCircuit: true, url: "data:text/javascript," + encodeURIComponent(source) });
      if (name === "cloudflare:workers") return module("export class DurableObject { constructor(ctx) { this.ctx = ctx } }");
      if (context.parentURL?.endsWith("/services/shared-recognition-configuration.ts")) {
        const replace = observations.get(name);
        if (replace) return module(`export * from "${next(name, context).url}"; export { ${replace} } from "${import.meta.url}";`);
      }
      return next(name, context);
    },
  });
  const { default: worker, Mailbox } = await import("../../services/managed-recognition-entry.ts").finally(() => hook.deregister());
  const boxes = new Map<string, InstanceType<typeof Mailbox>>();
  const mailbox = { getByName(key: string) {
    if (!boxes.has(key)) {
      const db = new DatabaseSync(":memory:");
      t.after(() => db.close());
      const sql = { exec(query: string, ...args: SQLInputValue[]) {
        const statement = db.prepare(query);
        const rows = statement.columns().length ? statement.all(...args) : undefined;
        const rowsWritten = rows ? rows.length : statement.run(...args).changes;
        return { rowsWritten, toArray: () => rows, one: () => { assert.equal(rows?.length, 1); return rows![0]; } };
      } };
      boxes.set(key, new Mailbox({ storage: { sql } } as unknown as DurableObjectState, {}));
    }
    // A Durable Object stub returns a promise even for synchronous methods.
    return new Proxy(boxes.get(key)!, { get(target, property) {
      const method = Reflect.get(target, property);
      return async (...args: unknown[]) => method.apply(target, args);
    } });
  } } as unknown as DurableObjectNamespace<InstanceType<typeof Mailbox>>;
  async function database(files: string[]) {
    const db = openSqliteD1(":memory:");
    t.after(() => db.close());
    for (const file of files) await db.exec(await readFile(new URL("../../" + file + ".sql", import.meta.url), "utf8"));
    return db as unknown as D1Database;
  }
  const DB = await database(["packages/recognition/schema", "packages/recognition/operations-schema"]);
  const ADMISSION_DB = await database(["apps/managed-moderation/migrations/0001_managed",
    "apps/managed-moderation/migrations/0002_release_operations", "apps/managed-moderation/migrations/0004_owner_budget_windows",
    "packages/release/schema/managed-publishing-admission", "packages/release/schema/managed-publishing-admission-window-rotation"]);
  return { worker, boxes, DB, ADMISSION_DB, RECOGNITION_MAILBOX: mailbox };
}

export async function routingSite(tag: string, origin: string, recognition: { signer: string; providerBindingSha256: string }) {
  const publisher = privateKeyToAccount(generatePrivateKey());
  const f = await renewalFixture("unused", { attendedInstallationId: "offline-" + tag,
    publisher: publisher.address.toLowerCase() as Hex, recognition, postsHash: keccak256(posts) });
  const publishing = f.config("admission-" + tag, f.clock.now - 30, f.clock.now + 600);
  const r = publishing.registrations[0].body;
  const communityKey = h(tag), communityId = directoryInstanceId(6343, communityKey), installationId = hashJson({ tag });
  const identity = { communityId, communityKey, installationId };
  const config = { ...f.draft.configuration, ...identity, app: { label: "Offline", origin },
    feed: { ...f.draft.configuration.feed, endpoint: origin + "/api/feed" } };
  const profile = parseWeb2ProfileDocument({ ...r.deployment.directoryProfile, ...identity });
  const uri = (await preparePin(new TextEncoder().encode(canonical(config)), "application/json")).uri;
  const registrar = privateKeyToAccount(generatePrivateKey());
  const plan = prepareWeb2Registration(profile, config, uri, registrar.address.toLowerCase() as Hex, 1n);
  const rawTransaction = await registrar.signTransaction({ type: "eip1559", chainId: 6343, to: profile.directory,
    data: plan.data, nonce: 0, gas: 1n, maxFeePerGas: 1n, maxPriorityFeePerGas: 1n });
  r.registrationOriginal = { plan: planDocument(plan), rawTransaction, transactionHash: keccak256(rawTransaction) };
  r.configurationSha256 = hashJson(config);
  r.deployment = { ...r.deployment, directoryProfile: web2ProfileDocument(profile), origin,
    name: config.app.label, rpcUrl: r.deployment.rpcUrl + "/" + communityId };
  r.scope = { ...r.scope, origin, communityId, installationId, enrollmentId: plan.commitment, deploymentDigest: hashJson(r.deployment) };
  r.grant = { ...r.grant, communityId, communityOrigin: origin };
  r.grant.sha256 = ownerGrantDigest(r.grant);
  const revisions = [config];
  history.set(communityId, revisions);
  return { registration: r, publisher, controller: f.controller, service: f.service, publishing, config, revisions };
}
