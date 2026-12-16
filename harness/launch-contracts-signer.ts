// The only way to a signature: one pinned Infisical reference, read through the
// operator's existing CLI login. There is no key option, key file or provider write.
import { keccak256, serializeTransaction, type Address, type Hex } from "viem";
import { insist } from "../packages/community/common.ts";
import { managedDigest, requireDedicatedManagedSigner } from "../packages/release/managed-publishing-admission.ts";
import { fixed, type launchTransaction } from "./launch-contracts-plan.ts";
import { openInfisicalCli, type SecretLocator } from "./launch-deploy.ts";
import { isFixturePrivateKey } from "./megaeth/deploy-community-activation.ts";

/** The same site that the stock deploy launcher requires. */
const SITE = "https://app.infisical.com";

export interface LaunchSigner {
  address: Address;
  signTransaction(tx: ReturnType<typeof launchTransaction>): Promise<Hex>;
}
export type OpenLaunchSigner = (request: { key: SecretLocator; rpcUrl: string; unsignedHash: Hex }) => Promise<LaunchSigner>;
type OpenStore = (site: string) => Promise<(at: SecretLocator) => Promise<string>>;

/** Opens the pinned key for one reviewed unsigned hash. Errors never carry provider text. */
export const launchSigner = (open: OpenStore = (site) => openInfisicalCli(site, process.env)): OpenLaunchSigner =>
  async ({ key, rpcUrl, unsignedHash }) => {
    const secret = await fixed("launch_contract_signer_unavailable", async () => (await open(SITE))(key));
    const account = await fixed("launch_contract_signer_key", () => {
      const value = managedDigest(secret);
      insist(!isFixturePrivateKey(value), "launch_contract_signer_key");
      return requireDedicatedManagedSigner(value, rpcUrl);
    });
    let used = false;
    return {
      address: account.address.toLowerCase() as Address,
      async signTransaction(tx) {
        insist(!used && keccak256(serializeTransaction(tx)) === unsignedHash, "launch_contract_signer_request");
        used = true;
        return account.signTransaction(tx);
      },
    };
  };
