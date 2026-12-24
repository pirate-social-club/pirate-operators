import type { Hex, PublicClient } from "viem";
import { insist } from "../packages/community/common.ts";
import { configurationLogPages } from "../packages/community/directory-log-pages.ts";
import type { parseWeb2ProfileDocument } from "../packages/community/web2-directory.ts";
import type { Web2InstallPlan } from "../deploy/linux/web2-profile-authority.ts";

export interface RegistrationAnchor {
  blockNumber: bigint;
  blockHash: Hex;
  transactionHash: Hex;
}

/** Where the registration of this first installation is now. It only narrows a
 * search: the Directory reader proves revision one from the chain again. */
export async function installedRegistration(
  client: PublicClient,
  profile: ReturnType<typeof parseWeb2ProfileDocument>,
  plan: Pick<Web2InstallPlan, "draft" | "enrollment">,
): Promise<RegistrationAnchor | undefined> {
  const registration = plan.enrollment;
  const hash = registration.schema === "pirate.linux-web2-enrollment-evidence/1"
    ? registration.transactionHash
    : plan.draft.enrollment.operations.find(op => op.kind === "registration")?.transactionHash;
  if (hash) {
    // Look up the present block. The network may have moved the registration.
    const receipt = await client.getTransactionReceipt({ hash }).catch(() => null);
    insist(receipt && receipt.transactionHash === hash && receipt.status === "success",
      "installation_readback_unavailable", 503);
    return { blockNumber: receipt.blockNumber, blockHash: receipt.blockHash, transactionHash: hash };
  }
  // The owner approved this installation before the registration was sent.
  const [height, approvedHash] = "includedBlock" in registration
    ? [registration.includedBlock, registration.includedBlockHash]
    : [registration.safeBlock, registration.safeBlockHash];
  const [approvedAt, head] = await Promise.all([
    client.getBlock({ blockNumber: BigInt(height) }).catch(() => null), client.getBlock({ blockTag: "latest" })]);
  if (approvedAt?.hash === approvedHash && typeof head.number === "bigint")
    for await (const page of configurationLogPages(client, profile, BigInt(height), head.number))
      for (const log of page) if (log.args.revision === 1n)
        return { blockNumber: log.blockNumber, blockHash: log.blockHash, transactionHash: log.transactionHash };
}
