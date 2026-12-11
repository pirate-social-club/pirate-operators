/** Custody of the host Dance renderer while the control service is stopped.
 *
 * The installed launcher starts a Dance installation only when the private
 * community-dance-renderer.sock is healthy. The control service normally owns
 * that socket, and it must be stopped for an upgrade, rollback or restore.
 * These operations own the renderer instead, from before anything is stopped
 * until they return. The control service opens its own afterwards. */
import { dirname, isAbsolute, join, normalize } from "node:path";
import { rm } from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";
import { insist } from "../../packages/community/common.ts";
import {
  privateDirectory,
  processIdentity,
  sameProcess,
  type OperationLease,
  type ProcessIdentity,
} from "./backend-state.ts";
import { openInstalledCommunityDanceRenderer } from "./community-dance-renderer-bootstrap.ts";
import {
  fetchCommunityDanceRendererSocket,
  verifyCommunityDanceRendererSocket,
} from "./community-dance-renderer-socket.ts";
import { linuxCreateRuntimeProfileFrom } from "./create-runtime-profile.ts";
import {
  canonicalDigest,
  readPrivateJSON,
  verifyRecord,
  type SignedRecord,
  type TrustAnchor,
} from "./installed-records.ts";
import {
  optionalWeb2Record,
  retainWeb2Record,
  type Web2RuntimeBindingPolicy,
} from "./web2-runtime-binding.ts";

export interface Web2UpgradeDanceRenderer {
  close(): Promise<void>;
}
export type OpenWeb2UpgradeDanceRenderer = (
  policy: SignedRecord<Web2RuntimeBindingPolicy>,
) => Promise<Web2UpgradeDanceRenderer>;

const OWNER_RECORD = "web2-upgrade-renderer";

export function usesHostDanceRenderer(policy: Web2RuntimeBindingPolicy) {
  const dance = (policy.privatePractice ?? policy.privatePracticeTemplate)?.dance;
  return Boolean(dance && !dance.rendererUpstreamUrl);
}

async function rendererHealthy(readbackKeyFile: string) {
  try {
    const response = await fetchCommunityDanceRendererSocket(
      await verifyCommunityDanceRendererSocket(readbackKeyFile),
      new Request("https://community-dance-renderer.internal/health"),
      5_000,
    );
    const health = (await response.json()) as {
      ok?: boolean;
      ffmpeg?: { ffmpegVersion?: string };
    };
    return response.ok && health.ok === true && Boolean(health.ffmpeg?.ffmpegVersion);
  } catch {
    return false;
  }
}

/** Own at most one renderer for the duration of one operation. Without an
 * opener, a headless deployment must already be serving a healthy renderer. */
export function web2UpgradeDanceRendererCustody(
  open: OpenWeb2UpgradeDanceRenderer | undefined,
) {
  let held: Web2UpgradeDanceRenderer | undefined;
  return {
    /** Refuses before a container that needs the renderer is stopped or started. */
    async require(record: SignedRecord<Web2RuntimeBindingPolicy>, trust: TrustAnchor) {
      const policy = verifyRecord(record, trust);
      if (!usesHostDanceRenderer(policy)) return;
      if (open) held ??= await open(record);
      insist(
        await rendererHealthy(policy.graph.readbackKeyFile),
        "web2_upgrade_dance_renderer_required",
        409,
      );
    },
    async close() {
      const closing = held;
      held = undefined;
      await closing?.close();
    },
  };
}
export type Web2UpgradeDanceRendererCustody = ReturnType<
  typeof web2UpgradeDanceRendererCustody
>;

/** An operation killed outright leaves its detached renderer behind. Closing
 * that process later would unlink the successor's socket, so end it first. */
async function endAbandonedRenderer(ownerFile: string) {
  const abandoned = await optionalWeb2Record<ProcessIdentity>(ownerFile);
  if (!abandoned) return;
  for (let attempt = 0; ; attempt++) {
    const observed = await processIdentity(abandoned.hostPid);
    if (!sameProcess(abandoned, observed)) break;
    insist(attempt < 50, "web2_upgrade_dance_renderer_abandoned", 409);
    try {
      process.kill(-abandoned.hostPid, "SIGKILL");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
    }
    await delay(100);
  }
  await rm(ownerFile, { force: true });
}

/** Opens the same supervised renderer, in the same private state directory, as
 * the control service selected by the persisted service boot entry. */
export function installedWeb2UpgradeDanceRenderer(input: {
  serviceConfigurationFile: string;
  installationId: string;
  trust: TrustAnchor;
  lease: OperationLease;
}): OpenWeb2UpgradeDanceRenderer {
  return async (policy) => {
    const { serviceConfigurationFile, installationId, trust, lease } = input;
    await privateDirectory(dirname(serviceConfigurationFile));
    const entry = await readPrivateJSON<{
      schema: string;
      trust: TrustAnchor;
      runtimeProfileFile: string;
    }>(serviceConfigurationFile, 16 * 1024 ** 2);
    insist(
      entry.schema === "pirate.web2-local-installation/1" &&
        canonicalDigest(entry.trust) === canonicalDigest(trust) &&
        typeof entry.runtimeProfileFile === "string" &&
        isAbsolute(entry.runtimeProfileFile) &&
        normalize(entry.runtimeProfileFile) === entry.runtimeProfileFile,
      "web2_upgrade_service_boot_entry_mismatch",
      409,
    );
    const runtime = linuxCreateRuntimeProfileFrom({
      ...(await readPrivateJSON<Record<string, unknown>>(entry.runtimeProfileFile)),
      schema: "pirate.linux-create-runtime/1",
    });
    insist(
      runtime.installationId === installationId,
      "web2_upgrade_service_boot_entry_mismatch",
      409,
    );
    const stateDirectory = join(runtime.wizardDirectory, "dance-renderer"),
      ownerFile = join(stateDirectory, OWNER_RECORD + ".json");
    await endAbandonedRenderer(ownerFile);
    const renderer = await openInstalledCommunityDanceRenderer(
      runtime.wizardDirectory,
      { policy, trust, lease },
    );
    try {
      const pid = renderer.childPid(),
        owner = pid === null ? null : await processIdentity(pid);
      insist(owner, "web2_upgrade_dance_renderer_required", 409);
      await retainWeb2Record(stateDirectory, OWNER_RECORD, owner);
    } catch (error) {
      await renderer.close();
      throw error;
    }
    return {
      async close() {
        await renderer.close();
        await rm(ownerFile, { force: true });
      },
    };
  };
}
