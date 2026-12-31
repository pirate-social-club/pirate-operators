/** The installed source for the service's collector session. It supports an
 * installation on a primary Handshake name with its first practice activation,
 * as it was set up or after finished updates. Everything
 * else, and anything missing or unfinished, returns nothing and logs one plain
 * reason. While the site runs it keeps asking, so posting returns by itself.
 * It reads everything twice and never repairs, signs or writes. */
import assert from "node:assert/strict";
import { lstat, readdir, readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { BaseError, HttpRequestError, TimeoutError, type Hex } from "viem";
import { canonical, CommunityError, hashJson } from "../../packages/community/common.ts";
import { parsePlan } from "../../packages/community/hosted-enrollment.ts";
import { web2ApplicationReleaseBody } from "../../packages/community/web2-native-business-binding.ts";
import { web2PrivatePracticeActivationBody } from "../../packages/community/web2-private-practice-activation.ts";
import { linuxWeb2DraftFrom, type LinuxWeb2Draft } from "../../packages/community-setup/linux-web2-profile.ts";
import type { CollectorRevisions } from "../../packages/recognition/collector-selection.ts";
import type { ManagedPublishingRegistration } from "../../packages/release/managed-publishing-admission.ts";
import { recordedLifetime, type ContainerInstance } from "./container-lifetime.ts";
import { collectorInputs } from "./full-native-config.ts";
import { canonicalDigest, readPrivateText, verifyRecord, type SignedRecord, type TrustAnchor } from "./installed-records.ts";
import { appFailureReason } from "./web2-app-watch.ts";
import type { listenCollectorAuthority } from "./web2-collector-authority.ts";
import { CollectorClosed, type CollectorApplication, type CollectorInstallationReading } from "./web2-collector-installation.ts";
import { readWeb2CollectorLoaded } from "./web2-collector-read.ts";
import type { collectorRevocation } from "./web2-collector-revocation.ts";
import type { CollectorSource } from "./web2-foreground-collector.ts";
import {
  applyWeb2PrivatePracticeToGraph, buildWeb2PrivatePracticeFromPolicy, web2PrivatePracticeRevisionBinding,
} from "./web2-private-practice-release.ts";
import { authenticateWeb2CollectorSafeView, type Web2ChainAuthority } from "./web2-profile-authority.ts";
import { collectorForPolicy, requireWeb2CollectorGraph, type Web2RuntimeBindingPolicy } from "./web2-runtime-binding.ts";

export interface CollectorManagedReading {
  managedTrust: TrustAnchor;
  managedProfileHash: string;
  managedProfileGeneration: number;
  registration: SignedRecord<ManagedPublishingRegistration>;
  slots: CollectorRevisions;
}
export interface CollectorConfigurationPin { operationId: Hex; sha256: string }

export interface CollectorEvidencePorts {
  policy: Web2RuntimeBindingPolicy;
  bootstrap: Parameters<typeof requireWeb2CollectorGraph>[3];
  trust: TrustAnchor;
  chain: Web2ChainAuthority;
  /** The installation with its live gate, only while members are let in. */
  installation: {
    /** Refuses once the lease is lost or the gate has closed. */
    live(): Promise<void>;
    /** Every file behind `read`, in one turn. Equal bytes give an equal answer. */
    bytes(): Buffer[];
    read(): Promise<CollectorInstallationReading>;
    inspect(signal: AbortSignal): Promise<CollectorApplication>;
    ended(application: ContainerInstance, signal: AbortSignal): Promise<boolean>;
  };
  managed: { bytes(): Buffer; read(): Promise<CollectorManagedReading> };
  /** The given files, in order, as far as active storage has confirmed them now.
   * In one turn, unless the journal is not open yet or a file is unfinished. */
  confirmedPins(expected: CollectorConfigurationPin[]): string[] | Promise<string[]>;
}
type Lookup = { source: Omit<CollectorSource, "bind">; target: Parameters<typeof listenCollectorAuthority>[1]; readbackKeyFile: string };

/** Ends the wait and not the work: a chain request takes no signal of ours. */
function until<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise((resolve, reject) => {
    const stop = () => reject(signal.reason);
    if (signal.aborted) stop();
    else signal.addEventListener("abort", stop, { once: true });
    work.then(resolve, reject).finally(() => signal.removeEventListener("abort", stop));
  });
}

/** A plan that was signed before its registration keeps no receipt. The signed
 * managed registration names the transaction, and the receipt comes from the
 * chain. Both only locate it: the safe view authenticates the whole original. */
async function registeredDraft(chain: Web2ChainAuthority, draft: LinuxWeb2Draft, transactionHash: Hex) {
  if (draft.enrollment.operations.some(op => op.kind === "registration" && op.state === "consumed")) return draft;
  const { blockHash, blockNumber } = await chain.client.getTransactionReceipt({ hash: transactionHash });
  return linuxWeb2DraftFrom({ ...draft, enrollment: { ...draft.enrollment, operations: [
    ...draft.enrollment.operations.filter(op => op.kind !== "registration"),
    { kind: "registration", state: "consumed", transactionHash, receipt: { transactionHash, blockHash, blockNumber: String(blockNumber) } },
  ] } });
}

/** What the host itself started the application with. The launch file supplies
 * the byte order of the texts, after its records were verified here. */
function launchedWith(ports: CollectorEvidencePorts, files: CollectorInstallationReading) {
  const { policy, trust, bootstrap } = ports, { launch, upgrade } = files, updated = upgrade?.active;
  // Both activations name the first plan. After an update another one runs.
  const plan = verifyRecord(files.record, trust), active = updated ? verifyRecord(updated.upgrade.record, trust) : plan;
  const release = verifyRecord(launch.release, trust);
  // The same checks as the launcher's own, which read this file at the start.
  assert(Object.keys(launch).sort().join() === ["applicationRelease", "currentAdmissionFile", "maintenanceDirectory",
    "minimumGeneration", "privateRuntimeDirectory", "release", "schema", "trust", ...(updated ? ["upgradeDigest"] : [])].join() &&
    launch.upgradeDigest === updated?.upgradeDigest, "collector_launch_changed");
  assert(launch.schema === "pirate.linux-web2-launch/1" && release.schema === "pirate.complete-linux-web2-release/1" &&
    launch.maintenanceDirectory === policy.target.maintenanceDirectory &&
    launch.minimumGeneration === active.generation && launch.currentAdmissionFile === policy.currentAdmissionFile &&
    launch.privateRuntimeDirectory === policy.nativeRuntimeDirectory && canonicalDigest(launch.trust) === canonicalDigest(trust) &&
    release.artifactDigest === active.releaseArtifactDigest && release.sourceDigest === active.releaseSourceDigest &&
    (!updated || canonicalDigest(launch.applicationRelease) === canonicalDigest(updated.upgrade.release)),
    "collector_launch_changed");
  assert(canonicalDigest(verifyRecord(launch.applicationRelease, trust)) === canonicalDigest(web2ApplicationReleaseBody(release)),
    "collector_launch_changed");
  requireWeb2CollectorGraph(policy, release.graph, active, bootstrap);
  const practice = verifyRecord(JSON.parse(files.practice.text) as SignedRecord<unknown>, trust);
  const body = web2PrivatePracticeActivationBody(practice, plan, policy.privatePracticeTemplate);
  const produced = buildWeb2PrivatePracticeFromPolicy(plan.draft.deployment, release.graph.durableScope, body.privatePractice);
  const graph = applyWeb2PrivatePracticeToGraph(release.graph, produced).graph;
  const expiry = body.danceOwnerContextExpiresAtSeconds;
  const inputs = collectorInputs(expiry === undefined ? graph : { ...graph, applicationBindings: [...graph.applicationBindings,
    { name: "WEB2_DANCE_OWNER_CONTEXT_EXPIRES_AT", text: String(expiry) }] }, "serve", canonicalDigest(body));
  if (!inputs) throw new CollectorClosed("collector_not_selected");
  const { file, ...profile } = inputs;
  assert(file === join(dirname(policy.currentAdmissionFile), "web2-publishing-activation.json"), "collector_launch_changed");
  // An update keeps the first release only in its own copy of the original.
  const original = upgrade?.original ?? JSON.stringify({ schema: "pirate.web2-native-application-original/1", record: files.record,
    release: launch.applicationRelease, trust: launch.trust, durableScope: release.graph.durableScope }) + "\n";
  return { plan, active, updated, practice: body, original, host: { originalGeneration: plan.generation, original, upgrade: upgrade?.text ?? null,
    deployment: release.graph.directoryRuntimeBinding, activation: files.activation, ...profile } };
}

/** The directory of the present start. Its name only leads to the socket. The
 * exchange there still has to answer for the boot id of the signed readback. */
async function bootSocket(runtime: string, startedAt: string, original: string) {
  const found: string[] = [];
  for (const name of await readdir(runtime)) {
    if (!/^boot-[a-zA-Z0-9]{6}$/.test(name)) continue;
    try {
      const file = join(runtime, name, "web2-original.json"), socket = join(runtime, name, "serve.sock");
      if ((await lstat(file)).mtimeMs < Date.parse(startedAt) || !(await lstat(socket)).isSocket()) continue;
      if (await readPrivateText(file) === original) found.push(socket);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  }
  if (found.length !== 1) throw new CollectorClosed(found.length ? "application_start_ambiguous" : "application_start_not_found");
  return found[0]!;
}

/** Only names the reason. A chain that does not answer closes like any refusal. */
function unanswered(error: unknown): never {
  const silent = error instanceof BaseError && error.walk(e => e instanceof TimeoutError || e instanceof HttpRequestError);
  throw silent ? new CollectorClosed("chain_not_answering", { cause: error }) : error;
}

/** `run` starts the holder, which refuses a second session by itself. Nothing
 * else would start a closed or ended collector once setup has ended. */
export function installedCollectorSource(
  ports: CollectorEvidencePorts,
  revocation: ReturnType<typeof collectorRevocation>,
  run: () => Promise<string>,
  { firstRetryMs = 1000, retryMs = 30_000, reasonMs = 30_000, watchMs = 1000, chainMs = 10_000, viewMs = 30_000, report = (reason: string) => {
    process.stderr.write(JSON.stringify({ event: "web2_collector_closed", reason }) + "\n");
  } } = {},
) {
  const { policy, trust, chain } = ports;
  let reported: string | undefined, head: { number: bigint; hash: string } | undefined;
  let kept: { bytes: Buffer[]; value: Verified } | undefined;
  let retrying = false;
  const stopped = new AbortController();
  function close(error: unknown) {
    const reason = error instanceof CollectorClosed ? error.message
      : error instanceof CommunityError ? error.code : appFailureReason(error);
    if (reason !== reported) report(reason);
    reported = reason;
  }
  /** Runs from the first lookup to the stop. It joins a session that is open,
   * and after any end it starts the next one. The pauses grow up to `retryMs`,
   * and begin again after a session that lasted longer than that. */
  async function keep() {
    let pause = Math.min(firstRetryMs, retryMs);
    for (;;) {
      await delay(pause, undefined, { ref: false, signal: stopped.signal });
      const since = performance.now();
      let open = false;
      try {
        const result = await run();
        open = result === "drained" || result.startsWith("ended:");
        if (result.startsWith("ended:")) close(new CollectorClosed("application_" + result.replace(":", "_")));
      } catch (error) { close(error); }
      pause = open && performance.now() - since > retryMs ? Math.min(firstRetryMs, retryMs) : Math.min(retryMs, pause * 2);
    }
  }

  type Verified = Awaited<ReturnType<typeof verified>>;
  /** Reads and verifies the files, and names the reason if one is refused. */
  async function verified() {
    const files = await ports.installation.read(), launched = launchedWith(ports, files);
    return { files, launched, managed: await ports.managed.read() };
  }
  /** Every file, read again on each call. A refusal is left to `verified`. */
  function present() {
    try { return [...ports.installation.bytes(), ports.managed.bytes()]; }
    catch { return; }
  }
  const equal = (a: Buffer[], b: Buffer[] | undefined) => a.length === b?.length && a.every((bytes, i) => bytes.equals(b[i]!));

  /** This server's own records. Cheap enough for every operation. All of it is
   * read each time, and only the verification of equal bytes is used again.
   * Nothing in that verification depends on the time or on the gate. */
  async function local() {
    await ports.installation.live();
    const bytes = present();
    let value = bytes && kept && equal(bytes, kept.bytes) ? kept.value : undefined;
    if (!value) {
      kept = undefined;
      value = await verified();
      if (bytes && equal(bytes, present())) kept = { bytes, value };
    }
    const { files, launched, managed } = value, { plan, practice } = launched;
    const { registrationOriginal, configurationSha256 } = managed.registration.body;
    // Asked in the same turn as the files, unless they were verified again.
    const pins = await ports.confirmedPins([
      { operationId: parsePlan(registrationOriginal.plan).commitment, sha256: configurationSha256 },
      { operationId: hashJson({ schema: "pirate.web2-activation-rev2-pin/1",
        communityId: plan.draft.enrollment.communityId, sha256: practice.configurationSha256 }), sha256: practice.configurationSha256 },
    ]);
    if (pins.length !== 2) throw new CollectorClosed("storage_configuration_unconfirmed");
    await ports.installation.live();
    return { files, launched, managed, pins };
  }
  type Local = Awaited<ReturnType<typeof local>>;
  /** Several chain calls and a document. Read apart and used for `viewMs` at the
   * most, counted from before its first call. It changes nothing by itself. */
  async function settled({ launched: { plan, practice }, managed }: Local) {
    const takenAt = performance.now();
    try {
      const registered = await registeredDraft(chain, plan.draft, managed.registration.body.registrationOriginal.transactionHash);
      const view = await authenticateWeb2CollectorSafeView({ ...chain, initialSetup: false, registrationMayMove: false,
        privatePracticeRevision: web2PrivatePracticeRevisionBinding(practice.privatePractice),
        activationTransaction: practice.activationTransactionHash }, registered);
      return { ...view, takenAt };
    } catch (error) { return unanswered(error); }
  }
  /** Only for a view whose session or lookup still runs. */
  function accept(view: View) {
    const safe = { number: BigInt(view.safe.safeBlock), hash: view.safe.safeBlockHash };
    if (head && (safe.number < head.number || (safe.number === head.number && safe.hash !== head.hash)))
      throw new CollectorClosed("chain_head_went_back");
    head = safe;
    return view;
  }
  type View = Awaited<ReturnType<typeof settled>>;
  const fixed = ({ files, managed, pins }: Local, view: View) =>
    canonicalDigest([files.bytes, managed, pins, view.configuration, view.transaction]);

  async function lookup(signal: AbortSignal): Promise<Lookup | undefined> {
    if (!retrying && !stopped.signal.aborted) {
      retrying = true;
      void keep().catch(() => {}); // Only the stop ends it.
    }
    // Before the first read, so that a change during the reads ends this too.
    const lost = revocation.current();
    kept = undefined;
    function current() {
      signal.throwIfAborted();
      if (lost.aborted) throw new CollectorClosed("changed_while_reading");
    }
    try {
      const choice = collectorForPolicy(policy);
      if (!choice?.expectedLearningRecords) throw new CollectorClosed("installation_not_supported");
      const chainView = async (from: Local) => {
        const limit = AbortSignal.timeout(viewMs);
        const view = await until(settled(from), AbortSignal.any([signal, lost, limit])).catch(error => {
          current();
          throw limit.aborted ? new CollectorClosed("chain_not_answering") : error;
        });
        current();
        return accept(view);
      };
      // A change waits for this lookup, so no read of it may hold that change.
      const records = () => until(local(), AbortSignal.any([signal, lost]));
      const first = await records(), firstView = await chainView(first);
      const { active, updated, original, host } = first.launched;
      const target = { policy, plan: { installationId: active.installationId, generation: active.generation, targetDigest: active.targetDigest },
        ca: await readFile(policy.ingress.upstreamCaFile), readbackKey: await readPrivateText(policy.graph.readbackKeyFile) };
      const application = await ports.installation.inspect(signal), { running } = application;
      const [app] = running;
      if (running.length !== 1 || !app) throw new CollectorClosed("application_not_running");
      const socketPath = await bootSocket(policy.nativeRuntimeDirectory, app.startedAt, original);
      // The boot id names this lifetime and proves nothing. It counts only with
      // a digest of the host's own texts, twice the same, from this container.
      const loaded = await readWeb2CollectorLoaded({ ...target, host }, signal);
      current();
      const second = await records();
      let view = await chainView(second);
      const same = await ports.installation.inspect(signal);
      const repeated = await readWeb2CollectorLoaded({ ...target, host }, signal);
      current();
      const identity = fixed(second, view);
      if (fixed(first, firstView) !== identity || recordedLifetime(running, same.running) !== "same" || !application.alive() ||
          canonical(loaded) !== canonical(repeated) || await bootSocket(policy.nativeRuntimeDirectory, app.startedAt, original) !== socketPath)
        throw new CollectorClosed("changed_while_reading");

      async function check() {
        const now = await local();
        if (!application.alive()) throw new CollectorClosed("application_ended");
        if (fixed(now, view) !== identity) throw new CollectorClosed("installation_changed");
        if (performance.now() - view.takenAt >= viewMs) throw new CollectorClosed("chain_not_answering");
        if (Date.now() >= Number(view.validThrough) * 1000) throw new CollectorClosed("chain_view_expired");
        return now;
      }
      // Ending the session drains it. A refusal alone could leave the exchange
      // broken, and then nothing may replace it.
      function refuse(error: unknown) {
        if (lost.aborted || signal.aborted) return;
        close(error);
        if (revocation.current() === lost) revocation.revoke("collector_evidence_refused");
      }
      // Beside the watch, and never two at once. One that answers after the
      // session has ended changes nothing.
      let refreshing = false;
      async function refresh(from: Local) {
        refreshing = true;
        try {
          const next = await settled(from);
          if (lost.aborted || signal.aborted) return;
          if (fixed(from, next) !== identity) throw new CollectorClosed("installation_changed");
          view = accept(next);
        } catch (error) { refuse(error); }
        finally { refreshing = false; }
      }
      // Another process cannot revoke first. This finds its change soon after.
      const since = performance.now();
      let busy = false;
      const watch = setInterval(async () => {
        if (busy) return;
        busy = true;
        try {
          const now = await check();
          if (!refreshing && performance.now() - view.takenAt >= chainMs) void refresh(now);
        } catch (error) { refuse(error); }
        finally { busy = false; }
      }, watchMs);
      watch.unref();
      // The holder aborts `signal` when this session ends in any way.
      for (const ended of [lost, signal]) ended.addEventListener("abort", () => clearInterval(watch), { once: true });
      if (lost.aborted || signal.aborted) clearInterval(watch);
      await until(check(), AbortSignal.any([signal, lost]));
      current();
      const { bootId, digest } = loaded, { managed } = second;
      return {
        target: policy.target, readbackKeyFile: policy.graph.readbackKeyFile,
        source: {
          socketPath, bootId, original, activeUpgrade: updated, expectedLoaded: JSON.stringify({ bootId, digest }), policy: choice, running, trust,
          managedTrust: managed.managedTrust, managedProfileHash: managed.managedProfileHash,
          managedProfileGeneration: managed.managedProfileGeneration,
          observe: (expected, stop) => readWeb2CollectorLoaded({ ...target, bootId, expectedLoaded: expected }, stop),
          async read(stop) {
            stop.throwIfAborted();
            lost.throwIfAborted();
            const now = await until(check().catch(error => { refuse(error); throw error; }), AbortSignal.any([stop, lost]));
            // The last reason is out of date once an exchange has lasted. A
            // refusal that comes back on every retry is one reason, not many.
            if (performance.now() - since > reasonMs) reported = undefined;
            const { files, managed: { registration, slots }, pins } = now;
            return { lost, bootId, running, primary: true, retired: true, holds: [], storagePins: pins,
              admission: files.admission, activation: files.activation, applied: files.applied,
              practice: { record: JSON.parse(files.practice.text), applied: files.practice.applied },
              registration, slots, configuration: view.configuration, transaction: view.transaction, safe: view.safe };
          },
        },
      };
    } catch (error) {
      if (!signal.aborted) close(error);
      return;
    }
  }
  return { lookup, stop() { stopped.abort(); } };
}
