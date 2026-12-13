import { rawDigest } from "./backend-state.ts";
import { isAbsolute, resolve } from "node:path";
import type { Web2PublishingRenewal } from "../../apps/community-wizard/server/web2-publishing-renewal.ts";
import { canonical, insist } from "../../packages/community/common.ts";
import { readPrivateJSON } from "./installed-records.ts";
import {
  inspectWeb2ManagedRenewal,
  inspectWeb2ManagedRenewalAttachment,
} from "./web2-managed-service-inputs.ts";
import {
  inspectInstalledWeb2RenewalHost,
  inspectAppliedRenewalWitness,
  inspectWeb2RenewalHost,
  type Web2RenewalHostInputs,
} from "./web2-renewal-host.ts";
import type { RenewalController } from "./web2-renewal-installed.ts";

type Managed = Parameters<typeof inspectWeb2ManagedRenewal>[0];
type RenewalInputs = Pick<Managed, "key" | "transport"> & {
  host: Web2RenewalHostInputs;
  source:
    | { kind: "installed"; controller: RenewalController }
    | {
        kind: "applied" | "staged";
        controller: RenewalController;
        proposalDigest: string;
        cutoverDigest?: string;
      }
    | { kind: "embedded" };
  previousPath: string;
  successorPath: string;
};
const unsettled = "web2_renewal_host_unsettled";

// Borrow the running owner's lease. The proposal is read separately and never
// replaces the signed inputs used to boot the current installation.
export function createLinuxPublishingRenewal(
  input: RenewalInputs,
): Web2PublishingRenewal {
  const { previousPath, successorPath, source } = input;
  insist(
    [previousPath, successorPath].every(
      (p) => isAbsolute(p) && resolve(p) === p,
    ) && previousPath !== successorPath,
    unsettled,
    409,
  );
  insist(
    source.kind === "embedded"
      ? !("controller" in source)
      : (source.kind === "installed" ||
          ((source.kind === "applied" ||
            (source.kind === "staged" && source.cutoverDigest === undefined)) &&
            typeof source.proposalDigest === "string" &&
            rawDigest(source.proposalDigest) &&
            (source.cutoverDigest === undefined ||
              rawDigest(source.cutoverDigest)))) &&
          typeof source.controller?.inspect === "function",
    unsettled,
    409,
  );
  const beforeRestart = source.kind === "staged";
  const digest =
    source.kind === "applied" || beforeRestart
      ? source.proposalDigest
      : undefined;
  const cutoverDigest =
    source.kind === "applied" ? source.cutoverDigest : undefined;
  const controller =
    source.kind !== "embedded"
      ? { inspect: source.controller.inspect.bind(source.controller) }
      : undefined;
  const { lease: owner, now: clock, ...records } = input.host;
  const lease = {
    installationId: owner.installationId,
    assertHeld: owner.assertHeld.bind(owner),
  };
  const now = clock.bind(input.host);
  const host = { ...structuredClone(records), lease, now };
  const key = { withSecret: input.key.withSecret.bind(input.key) };
  const transport = input.transport?.bind(input);
  const trust = host.managedInputsTrust;
  async function inspect<T extends object>(
    value: Parameters<Web2PublishingRenewal["inspect"]>[0],
    observe: (input: Managed) => Promise<T>,
  ) {
    const draft = structuredClone(value);
    const readHost = async () =>
      digest !== undefined && controller
        ? inspectAppliedRenewalWitness(host, draft, controller, {
            proposalDigest: digest,
            beforeRestart,
            cutoverDigest,
            successor:
              await readPrivateJSON<typeof host.previous>(successorPath),
          })
        : controller
          ? inspectInstalledWeb2RenewalHost(host, draft, controller)
          : inspectWeb2RenewalHost(host, draft);
    const base = await readHost();
    // Pin the host separately for each inspection. The returned one-use
    // prepare callback repeats these checks across the managed write.
    const currentInstalled = async () => {
      await lease.assertHeld();
      const previous =
        await readPrivateJSON<typeof host.previous>(previousPath);
      const successor =
        await readPrivateJSON<typeof host.previous>(successorPath);
      insist(
        canonical(previous) === canonical(host.previous) &&
          canonical(await readHost()) === canonical(base),
        unsettled,
        409,
      );
      await lease.assertHeld();
      return { previous, successor };
    };
    const pair = await currentInstalled();
    const verified = await observe({
      ...pair,
      trust,
      lease,
      now: () => Math.floor(now() / 1000),
      currentInstalled,
      key,
      transport,
    });
    insist(
      canonical(await currentInstalled()) === canonical(pair),
      unsettled,
      409,
    );
    return { ...pair, ...verified, host: base };
  }
  return {
    managedInputsTrust: structuredClone(trust),
    inspect: async (value) => {
      insist(digest === undefined, unsettled, 409);
      return inspect(value, inspectWeb2ManagedRenewal);
    },
    inspectAttachment: async (value) => {
      const proof = await inspect(value, inspectWeb2ManagedRenewalAttachment);
      if (digest === undefined) return proof;
      insist(proof.successorAdmission.state === "attached", unsettled, 409);
      return {
        ...proof,
        attach: async () => {
          throw new Error(unsettled);
        },
      };
    },
  };
}
