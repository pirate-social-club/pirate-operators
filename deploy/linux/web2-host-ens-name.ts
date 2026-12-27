/** The ENS name of a first installation. Setup asks Ethereum once where the
 * name points, before anything is signed. A name that already uses an IPNS key
 * keeps that key: the operator must name it, and then no key can be created.
 * This only reads. The owner alone changes the name, in the ENS app. */
import { readEnsContent, type EnsContent } from "../../apps/community-wizard/server/ens-listener.ts";
import {
  canonicalEnsName, validateEnsMirrorConfig, type Web2EnsMirrorConfig,
} from "../../apps/community-wizard/server/web2-ens-mirror-admission.ts";
import { insist } from "../../packages/community/common.ts";

/** PublicNode, by Allnodes. The guide names it, and choices.json can change it. */
export const DEFAULT_ENS_RPC_URL = "https://ethereum-rpc.publicnode.com";

export interface HostEnsNameRequest {
  installationId: string;
  ensName: string;
  /** A key that already exists. Its label is the name it has at Filebase. */
  ensKey?: { label: string; ipns: string };
  ensRpcUrl?: string;
}

export type HostEnsName =
  | { state: "ready"; ensName: string; content: EnsContent["kind"]; config: Web2EnsMirrorConfig }
  /** Public values only. Setup prints them and signs nothing. */
  | { state: "key_not_named" | "key_differs"; ensName: string; ipns: string }
  | { state: "rpc_unavailable"; ensName: string; reason: string };

/** Unique to the site, because one Filebase account can hold several sites. */
export const siteKeyLabel = (installationId: string) => "pirate-" + installationId;

/** Check the same choices before reserving admission and before reading ENS. */
export function validateHostEnsConfig(request: HostEnsNameRequest) {
  const { ensKey } = request;
  const ensName = canonicalEnsName(request.ensName);
  insist(ensName === request.ensName, "host_setup_ens_name_invalid");
  return validateEnsMirrorConfig({
    rpcUrl: request.ensRpcUrl ?? DEFAULT_ENS_RPC_URL,
    keyLabel: ensKey?.label ?? siteKeyLabel(request.installationId),
    ...(ensKey ? { expectedIpns: ensKey.ipns } : {}),
    allowCreate: !ensKey,
    ens: ensName,
  });
}

export async function hostEnsName(
  request: HostEnsNameRequest,
  read: typeof readEnsContent = readEnsContent,
): Promise<HostEnsName> {
  const config = validateHostEnsConfig(request);
  const { ensKey, ensName } = request;
  let content: EnsContent;
  try {
    content = await read({ ens: ensName, rpcUrl: config.rpcUrl });
  } catch (error) {
    // Without an answer the name could have a key, so this never counts as none.
    const reason = error instanceof Error && /^ens_[a-z0-9_]{2,64}$/.test(error.message) ? error.message : "ens_rpc_unavailable";
    return { state: "rpc_unavailable", ensName, reason };
  }
  if (content.kind === "ipns" && content.ipns !== ensKey?.ipns)
    return { state: ensKey ? "key_differs" : "key_not_named", ensName, ipns: content.ipns };
  return { state: "ready", ensName, content: content.kind, config };
}
