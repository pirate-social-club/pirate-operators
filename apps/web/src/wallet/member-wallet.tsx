// A member's own MOSS wallet in a community without rewards. Nothing here can
// read a balance or move funds; the hub shows its unknown balance as "—".
import { WalletHub } from "./established/wallet-hub.tsx";
import type { WalletHubChainSection } from "./established/wallet-hub.types.ts";
import { WalletReceiveSheet } from "./established/wallet-receive-sheet.tsx";

export function MemberWallet(props: { address: string; checkSession?: () => Promise<void>; accountInDoubt?: boolean }) {
  const chainSections = (): WalletHubChainSection[] => [
    {
      chainId: "megaeth",
      title: "MegaETH testnet",
      availability: "ready",
      walletAddress: props.address,
      tokens: [],
      balancesUnavailable: true,
    },
  ];
  return (
    <main class="px-4 py-6 md:py-8" data-member-wallet>
      <WalletHub
        variant="pilot"
        walletAddress={props.address}
        beforeOpen={props.checkSession}
        accountInDoubt={props.accountInDoubt}
        showChangeWalletAction={false}
        chainSections={chainSections()}
        renderReceiveSheet={(controls) => (
          <WalletReceiveSheet
            {...controls}
            chainSections={chainSections()}
            walletAddress={props.address}
          />
        )}
      />
    </main>
  );
}
