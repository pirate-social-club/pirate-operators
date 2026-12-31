/** Signed polls on a site as the real updater left it. The records, the chain,
 * the application's migrated database, the TLS readback, the listener and both
 * application peers are real. The container's process and the application's own
 * work are simulated, because the updater's stand-in has neither. */
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import type { TestContext } from "node:test";
import { Miniflare } from "miniflare";
import { recordedLifetime } from "../../deploy/linux/container-lifetime.ts";
import { canonicalDigest, type SignedRecord } from "../../deploy/linux/installed-records.ts";
import { collectorInstallationBytes, readCollectorInstallation } from "../../deploy/linux/web2-collector-installation.ts";
import type { CollectorEvidencePorts } from "../../deploy/linux/web2-collector-source.ts";
import type { Web2LaunchConfiguration } from "../../deploy/linux/web2-launch.ts";
import { buildWeb2PrivatePracticeFromPolicy } from "../../deploy/linux/web2-private-practice-release.ts";
import { createWeb2RuntimeBinder, type Web2RuntimeBindingInputs } from "../../deploy/linux/web2-runtime-binding.ts";
import { installedCollection } from "../../deploy/linux/web2-service.ts";
import { acquireWeb2ServiceControl } from "../../deploy/linux/web2-service-lease.ts";
import { nativeCanonical } from "../../packages/community/native-business-binding.ts";
import type { LinuxCommunityEnv } from "../../services/linux-community.ts";
import { collectorPeer } from "./web2-collector-peer.ts";
import { collectorReadback } from "./web2-collector-place.ts";
import type { collectorUpdater } from "./web2-collector-updater.ts";

export async function collectorUpdated(t: TestContext, u: Awaited<ReturnType<typeof collectorUpdater>>) {
  const { f, site, managed, files } = u, { policy, bootstrap } = u.service.at(-1)!, { graph } = policy.body;
  assert(managed && f.ingress.tls.kind === "hns-primary");
  const cleanup: Array<() => unknown> = [];
  u.beforeRemoval.unshift(async () => { for (const step of cleanup) await step(); });
  const { managedProfileHash, managedProfileGeneration } = managed.managed;
  assert(managedProfileHash && managedProfileGeneration);
  const reading = { ...managed.managed, managedProfileHash, managedProfileGeneration };
  const json = async (path: string) => JSON.parse(await readFile(path, "utf8"));

  // The stand-in container keeps its record and gives up its port and database.
  const row = (await f.docker.readState()).containers[0]!, container = { key: site.containerKey, id: row.Id, startedAt: row.State.StartedAt };
  const running = () => { try { process.kill(row.State.Pid, 0); return true; } catch { return false; } };
  process.kill(row.State.Pid, "SIGTERM");
  for (let i = 0; running(); i++) { assert(i < 200, "the stand-in container did not stop"); await delay(50); }
  const mf = new Miniflare({ modules: true, script: "export default { fetch() { return new Response('ok'); } }", compatibilityDate: "2026-08-06",
    d1Databases: { DB: "database-" + f.durableScope }, d1Persist: graph.stateRoots.database });
  cleanup.unshift(() => mf.dispose());
  const DB = await mf.getD1Database("DB");

  // As the launcher builds them, from the files that the updater wrote.
  const launch = await json(u.at("web2-launch.json")) as Web2LaunchConfiguration, release = launch.release.body;
  const text = async (name: string) => nativeCanonical(await json(u.at(name))) + "\n";
  const original = await text("web2-original-native.json"), upgrade = await text("web2-upgrade.json");
  const profile = buildWeb2PrivatePracticeFromPolicy(f.deployment, f.durableScope, site.ppBody.privatePractice)
    .applicationBindings.find(b => b.name === "COMMUNITY_PRIVATE_PRACTICE_PROFILE_JSON")!.text!;
  const recognition = release.graph.applicationBindings.find(b => b.name === "RECOGNITION_PROFILE_JSON")!.text!;
  const activation = await readFile(join(dirname(policy.body.currentAdmissionFile), "web2-publishing-activation.json"), "utf8");
  const environment = (bootId: string) => ({ DB, NATIVE_APPLICATION_ORIGINAL_JSON: original, NATIVE_APPLICATION_UPGRADE_JSON: upgrade,
    COMMUNITY_DEPLOYMENT_PROFILE_JSON: release.graph.directoryRuntimeBinding, WEB2_PUBLISHING_ACTIVATION_JSON: activation,
    RECOGNITION_PROFILE_JSON: recognition, COMMUNITY_PRIVATE_PRACTICE_PROFILE_JSON: profile,
    WEB2_DANCE_OWNER_CONTEXT_EXPIRES_AT: String(site.ppBody.danceOwnerContextExpiresAtSeconds),
    NATIVE_COLLECTOR_JSON: JSON.stringify({ bootId, practiceActivationDigest: canonicalDigest(site.ppBody) }) }) as unknown as LinuxCommunityEnv;
  let answering: { env: LinuxCommunityEnv; bootId: string } | undefined;
  const { close, readbacks } = await collectorReadback({ origin: f.origin, readbackKey: await readFile(graph.readbackKeyFile, "utf8"),
    cert: await readFile(graph.tls.certificateFile), key: await readFile(graph.tls.keyFile), port: f.upstreamPort, answering: () => answering! });
  cleanup.unshift(close);
  const socket = join(dirname(graph.readbackKeyFile), "collector.sock");
  const { boot, polls } = collectorPeer({ runtime: policy.body.nativeRuntimeDirectory, authority: socket, selection: managed.managed.slots.practice.body,
    publisher: f.hosted.accounts.publisher, original, environment, cleanup, answers(state) { answering = state; } });

  const held = await acquireWeb2ServiceControl(f.dirs.control, f.installationId, { ownerKind: "web2-service" });
  cleanup.unshift(held.closeControl);
  const evidence = { containers: [container], verified: 0, pending: 0, silence: undefined as Promise<void> | undefined,
    pins: new Set<string>([managed.managed.registration.body.configurationSha256, site.ppBody.configurationSha256]) };
  const installation: CollectorEvidencePorts["installation"] = {
    async live() {},
    bytes: () => collectorInstallationBytes(files),
    async read() { evidence.verified++; return readCollectorInstallation(files); },
    async inspect() { return { running: structuredClone(evidence.containers), alive: () => true }; },
    async ended(application) {
      const now = evidence.containers.find(({ id }) => id === application.id);
      return !now || recordedLifetime([application], [now]) === "earlier";
    },
  };
  // The first question to the chain comes after the first reading of the files.
  const client = new Proxy(f.chain.client, { get(target, name) {
    const call = Reflect.get(target, name) as unknown;
    return typeof call !== "function" ? call : async (...input: unknown[]) => {
      evidence.pending++;
      try { await evidence.silence; return await call.apply(target, input); } finally { evidence.pending--; }
    };
  } });
  const reasons: string[] = [];
  function collect(started: { policy: SignedRecord<unknown>; bootstrap: SignedRecord<unknown> } = { policy, bootstrap }) {
    const binding = { ...started, trust: f.trust, lease: held.lease, chain: { ...f.chain, client } } as unknown as Web2RuntimeBindingInputs;
    const collection = installedCollection({ binding, collector: {
      managed: { bytes: () => Buffer.from(JSON.stringify(reading)), read: async () => structuredClone(reading) },
      confirmedPins: expected => expected.map(e => e.sha256).filter(sha256 => evidence.pins.has(sha256)),
    } }, t.signal, true, { retryMs: 3600_000, firstRetryMs: 3600_000, watchMs: 25, report: reason => { reasons.push(reason); } });
    collection.attach(installation);
    cleanup.unshift(() => collection.close().catch(() => {}));
    return collection;
  }
  /** What the service on this server gives its installation. */
  async function hostInputs() {
    const signs = async () => assert.fail("a site after an update signs nothing");
    const binder = await createWeb2RuntimeBinder({ policy, bootstrap, trust: f.trust, lease: held.lease, chain: f.chain, now: Date.now,
      signRelease: signs, signApplicationRelease: signs, signAdmission: signs, signProfile: signs }, files.wizardDirectory!);
    return binder.retained();
  }
  return { boot, collect, evidence, reasons, readbacks, polls, socket, container, hostInputs };
}
