import { exact, insist, integer, object, text } from "../../packages/community/common.ts";
import { assertHostedSchema, checkBudgetNamespace } from "../../packages/community/hosted-enrollment-store.ts";
import type { HostedRuntime } from "../../packages/community/hosted-topup-chain.ts";
import { fetchInstallAvailability, type InstallAvailability } from "../availability/availability.ts";
import { selectedNetwork } from "../network.ts";

export interface AvailabilityBindings {
  // Deployment-owned projections of independently reviewed bootstrap releases.
  INSTALL_APPROVED_RELEASES?: string;
  // Private, deployment-specific D1 binding. No HTTP ingestion or fallback.
  INSTALL_AVAILABILITY?: D1Database;
  // Optional operator-verified on-chain registrar validUntil ceiling (Unix seconds).
  CONTRACT_REGISTRAR_VALID_UNTIL?: string;
}
type Env = AvailabilityBindings & InstallAvailability["env"];
const invalid = "install_unavailable";

function approvals(input: unknown) {
  const map = new Map<string, { sourceHead: string; files: Record<string, string> }>();
  if (input === undefined) return map;
  const rows = JSON.parse(text(input, 65536));
  insist(Array.isArray(rows), invalid);
  for (const row of rows) {
    const release = object(row);
    exact(release, ["sourceHead", "files"]);
    const sourceHead = text(release.sourceHead, 40);
    const files = object(release.files);
    exact(files, ["service-interface.json"]);
    const pin = text(files["service-interface.json"], 64);
    insist(/^[a-f0-9]{40}$/.test(sourceHead) && /^[a-f0-9]{64}$/.test(pin) && !map.has(sourceHead), invalid);
    map.set(sourceHead, { sourceHead, files: { "service-interface.json": pin } });
  }
  return map;
}

function secretPresent(env: object, key: string) {
  const descriptor = Object.getOwnPropertyDescriptor(env, key);
  return descriptor !== undefined &&
    ("get" in descriptor && descriptor.get !== undefined ||
      typeof descriptor.value === "string" && descriptor.value.length > 0);
}

export function validRegistrarUntil(until: unknown, contractCeiling?: unknown): number {
  insist(typeof until === "string" && /^[1-9][0-9]{9}$/.test(until), invalid);
  const value = Number(until);
  if (contractCeiling !== undefined) {
    insist(typeof contractCeiling === "string" && /^[1-9][0-9]{9}$/.test(contractCeiling), invalid);
    insist(value <= Number(contractCeiling), invalid);
  }
  return value;
}

export async function installRoute(request: Request, env: Env, { policy, now }: HostedRuntime,
  admissionReady = true) {
  const approved = approvals(env.INSTALL_APPROVED_RELEASES);
  const until = env.HOSTED_REGISTRAR_UNTIL;
  const url = new URL(request.url);
  let snapshot: string | null = null;
  if (admissionReady && request.method === "GET" && until && env.INSTALL_AVAILABILITY &&
      secretPresent(env, "HOSTED_REGISTRAR_PRIVATE_KEY") &&
      (!request.headers.has("host") || request.headers.get("host") === url.host) &&
      request.url === policy.serviceOrigin + url.pathname && !request.headers.has("cookie") &&
      !request.headers.has("authorization") && approved.has(url.pathname.slice("/install/v1/".length))) {
    validRegistrarUntil(until, env.CONTRACT_REGISTRAR_VALID_UNTIL);
    // One fixed local read. No caller-controlled SQL arguments or upstream checks.
    snapshot = await env.INSTALL_AVAILABILITY.prepare(
      "SELECT snapshot FROM install_state WHERE id=1 AND registrar_until=?",
    ).bind(until).first<string>("snapshot");
  }
  return fetchInstallAvailability(request, { env, policy, now, approved,
    readEvidence: () => JSON.parse(text(snapshot)) });
}

const conditions = ["registration", "capacity", "signing", "publishing", "recognition"] as const;
type Inputs = Record<typeof conditions[number], string | null> & { revision: number };

async function collect(env: Env, runtime: HostedRuntime, inputs: Inputs) {
  const network = selectedNetwork(env.NETWORK);
  const { policy, now, registrar, db, schemaContext } = runtime;
  const { serviceOrigin, deployment: { chainId } } = policy;
  insist(chainId === network.chainId, invalid);
  const configurationSha256 = env.HOSTED_COMMUNITY_CONFIGURATION_SHA256;
  const started = now();
  let oldestObservation = started;
  await assertHostedSchema(db, schemaContext);
  await checkBudgetNamespace(db, policy);
  const cutoff = await registrar.assertCanSign?.();
  const time = now();
  const expectedUntil = validRegistrarUntil(env.HOSTED_REGISTRAR_UNTIL, env.CONTRACT_REGISTRAR_VALID_UNTIL);
  insist(typeof cutoff === "number" && cutoff > time && cutoff === expectedUntil, invalid);
  let validUntil = cutoff;
  let serviceInterfaceSha256: string | undefined;
  let availableSlots = 0;
  for (const condition of conditions) {
    const fact = object(JSON.parse(text(inputs[condition])));
    exact(fact, ["condition", "value", "chainId", "serviceOrigin", "configurationSha256",
      "serviceInterfaceSha256", "observedAt", "validUntil"]);
    serviceInterfaceSha256 ??= text(fact.serviceInterfaceSha256, 64);
    insist(fact.condition === condition && fact.chainId === chainId && fact.serviceOrigin === serviceOrigin &&
      fact.configurationSha256 === configurationSha256 && fact.serviceInterfaceSha256 === serviceInterfaceSha256, invalid);
    oldestObservation = Math.min(oldestObservation, integer(fact.observedAt, time - 59, started));
    validUntil = Math.min(validUntil, integer(fact.validUntil, time + 1, Number.MAX_SAFE_INTEGER));
    if (condition === "capacity") availableSlots = integer(fact.value, 1, Number.MAX_SAFE_INTEGER);
    else insist(fact.value === (condition === "registration" ? "open" : true), invalid);
  }
  return { schema: "pirate.install-availability/1", serviceOrigin, chainId, configurationSha256,
    serviceInterfaceSha256, oldestObservation, validUntil, registration: "open", availableSlots,
    signing: true, publishing: true, recognition: true };
}

export interface AvailabilityObservations {
  registration: string | null;
  capacity: string | null;
  signing: string | null;
  publishing: string | null;
  recognition: string | null;
}

// Only the scheduled entry point can publish. Keep any still-valid published
// snapshot readable while probes run so healthy refreshes do not cause a 503
// gap; withdraw on failure/disarm/expiry and fence commits on the exact
// starting revision so late success can never overwrite a withdrawal or
// superseding refresh.
export async function refreshAvailability(
  env: Env,
  selectRuntime: () => HostedRuntime | Promise<HostedRuntime>,
  observe?: (runtime: HostedRuntime) => Promise<AvailabilityObservations>,
) {
  const store = env.INSTALL_AVAILABILITY;
  if (!store) return;
  const start = await store.prepare(
    "UPDATE install_state SET revision=revision+1 WHERE id=1 RETURNING revision, registration, capacity, signing, publishing, recognition",
  ).first<Inputs>();
  if (!start) return;

  const withdraw = async (observed?: AvailabilityObservations) => {
    if (observed) {
      // Writing the observed failure columns fires the install_changed trigger
      // (clearing snapshot=NULL and bumping revision) fenced to start.revision.
      await store.prepare(
        `UPDATE install_state
         SET registration=?, capacity=?, signing=?, publishing=?, recognition=?
         WHERE id=1 AND revision=?`,
      ).bind(
        observed.registration,
        observed.capacity,
        observed.signing,
        observed.publishing,
        observed.recognition,
        start.revision,
      ).run().catch(() => {});
      return;
    }
    if (observe) {
      await store.prepare(
        `UPDATE install_state
         SET registration=NULL, capacity=NULL, signing=NULL, publishing=NULL, recognition=NULL
         WHERE id=1 AND revision=?`,
      ).bind(start.revision).run().catch(() => {});
      return;
    }
    await store.prepare(
      "UPDATE install_state SET snapshot=NULL, revision=revision+1 WHERE id=1 AND revision=?",
    ).bind(start.revision).run().catch(() => {});
  };

  let runtime: HostedRuntime;
  let observed: AvailabilityObservations | undefined;
  let inputs: Inputs = start;
  try {
    runtime = await selectRuntime();
    if (observe) {
      observed = await observe(runtime);
      inputs = { revision: start.revision, ...observed };
    }
  } catch {
    await withdraw();
    return;
  }

  let snapshot;
  try {
    snapshot = await collect(env, runtime, inputs);
  } catch {
    await withdraw(observed);
    return;
  }

  const until = env.HOSTED_REGISTRAR_UNTIL;
  const snapshotJson = JSON.stringify(snapshot);
  if (observe && observed) {
    // Commit observation columns and the replacement snapshot in one atomic D1
    // batch transaction. Statement 1 sets a unique claim token on registrar_until
    // only when revision still equals start.revision (firing install_changed to
    // bump revision to start.revision + 1); Statement 2 writes the snapshot and
    // real registrar_until only when both revision and the unique claim token
    // match, so a concurrent withdrawal or superseding refresh can never be
    // overwritten by a late commit and readers never observe snapshot=NULL.
    const claimToken = `pending:${crypto.randomUUID()}`;
    await store.batch([
      store.prepare(
        `UPDATE install_state
         SET registration=?, capacity=?, signing=?, publishing=?, recognition=?, registrar_until=?
         WHERE id=1 AND revision=?`,
      ).bind(
        observed.registration,
        observed.capacity,
        observed.signing,
        observed.publishing,
        observed.recognition,
        claimToken,
        start.revision,
      ),
      store.prepare(
        `UPDATE install_state
         SET snapshot=?, registrar_until=?
         WHERE id=1 AND revision=? AND registrar_until=?`,
      ).bind(
        snapshotJson,
        until,
        start.revision + 1,
        claimToken,
      ),
    ]);
    return;
  }

  await store.prepare(
    "UPDATE install_state SET snapshot=?, registrar_until=? WHERE id=1 AND revision=?",
  ).bind(snapshotJson, until, start.revision).run();
}
