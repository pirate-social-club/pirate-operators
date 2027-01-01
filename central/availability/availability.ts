import { bytes32, exact, integer, object } from "../../packages/community/common.ts";
import type { HostedPolicy } from "../../packages/community/hosted-enrollment.ts";
import type { Web2BootstrapRelease } from "../../deploy/linux/installed-release.ts";
import type { HostedCommunityEnv } from "../../services/hosted-community-runtime.ts";
import { CENTRAL_DEFAULT_SERVICE_INTERFACE_SHA256, selectedNetwork } from "../network.ts";

// SHA-256 of the VPS v1 service-interface.json including its final newline.
// Pin the supported protocol independently of release approvals and health.
const supported = CENTRAL_DEFAULT_SERVICE_INTERFACE_SHA256;
// Published snapshots remain valid for up to 90 seconds (or any earlier
// validUntil / registrar cutoff) so an ordinary 60-second scheduled tick with
// multi-second live probes never creates a 503 gap while a missed tick still
// fails closed by second 90. Incoming observation freshness stays strict (< 60s).
export const PUBLISHED_AVAILABILITY_MAX_AGE_SECONDS = 90;

export interface InstallAvailability {
  env: Pick<HostedCommunityEnv, "HOSTED_COMMUNITY_CONFIGURATION_SHA256" | "HOSTED_REGISTRAR_UNTIL"> &
    { NETWORK: string };
  policy: Pick<HostedPolicy, "serviceOrigin"> & { deployment: Pick<HostedPolicy["deployment"], "chainId"> };
  now: () => number;
  approved: ReadonlyMap<string, Pick<Web2BootstrapRelease, "sourceHead" | "files">>;
  // Synchronous local read of one authenticated deployment snapshot. No
  // request data, probe, fallback to an earlier success or slot allocation.
  readEvidence: () => unknown;
}

function available({ env, policy, now, readEvidence }: InstallAvailability): number | null {
  const network = selectedNetwork(env.NETWORK);
  const until = env.HOSTED_REGISTRAR_UNTIL;
  if (policy.deployment.chainId !== network.chainId ||
      typeof until !== "string" || !/^[1-9][0-9]{9}$/.test(until)) return null;
  const configuration = bytes32(env.HOSTED_COMMUNITY_CONFIGURATION_SHA256);
  const evidence = object(readEvidence());
  exact(evidence, [
    "schema", "serviceOrigin", "chainId", "configurationSha256", "serviceInterfaceSha256",
    "oldestObservation", "validUntil", "registration", "availableSlots", "signing", "publishing", "recognition",
  ]);
  const time = integer(now(), 1, Number.MAX_SAFE_INTEGER);
  const oldest = integer(evidence.oldestObservation, 1, time);
  integer(evidence.validUntil, time + 1, Number(until));
  integer(evidence.availableSlots, 1, Number.MAX_SAFE_INTEGER);
  const ok = time - oldest < PUBLISHED_AVAILABILITY_MAX_AGE_SECONDS &&
    evidence.schema === "pirate.install-availability/1" &&
    evidence.serviceOrigin === policy.serviceOrigin && evidence.chainId === network.chainId &&
    evidence.configurationSha256 === configuration && evidence.serviceInterfaceSha256 === supported &&
    evidence.registration === "open" && evidence.signing === true &&
    evidence.publishing === true && evidence.recognition === true;
  return ok ? network.chainId : null;
}

const headers = { "cache-control": "no-store" };

export function fetchInstallAvailability(request: Request, input: InstallAvailability): Response {
  try {
    const url = new URL(request.url);
    const head = /^\/install\/v1\/([0-9a-f]{40})$/.exec(url.pathname)?.[1];
    if (!head || request.method !== "GET" || url.protocol !== "https:" ||
        url.origin !== input.policy.serviceOrigin || request.url !== url.origin + url.pathname ||
        (request.headers.has("host") && request.headers.get("host") !== url.host) ||
        request.headers.has("cookie") || request.headers.has("authorization")) {
      return new Response(null, { status: 404, headers });
    }

    const release = input.approved.get(head);
    const chainId = release?.sourceHead === head && Object.hasOwn(release.files, "service-interface.json") &&
      release.files["service-interface.json"] === supported ? available(input) : null;
    if (release && chainId !== null) {
      return Response.json({
        ready: true, chainId, sourceHead: release.sourceHead, serviceInterfaceSha256: supported,
      }, { headers });
    }
  } catch {
    // Malformed or unavailable private inputs must never become diagnostics.
  }
  return new Response(null, { status: 503, headers });
}
