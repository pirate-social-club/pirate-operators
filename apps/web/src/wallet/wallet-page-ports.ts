import type { RewardWalletView } from "../../../../packages/rewards/contracts.ts";
import type { CommunityCoinCapability } from "../api-contract.ts";
import type { LocaleCode } from "../locale.ts";
import type { RewardsData } from "../live/rewards-data.ts";
import type {
  CoinSendApprover,
  CoinSendStorageLike,
} from "./coin-send-model.ts";
import type { WalletSendAdapterV1 } from "./contracts.ts";
import type { WalletIdentityPresentation } from "./wallet-portfolio-view.ts";

export interface LiveRewardWalletProps {
  csrf: string;
  onExit: () => void;
  data?: RewardsData;
  send?: (view: RewardWalletView) => Promise<void>;
  sendAdapter?: WalletSendAdapterV1;
  onAccountChanged?: () => void;
  /** Asks who is signed in now. Another tab may have signed in as someone else. */
  checkSession?: () => Promise<void>;
  accountInDoubt?: boolean;
  /** Optional existing session presentation, accepted only for this exact MOSS address. */
  identity?: WalletIdentityPresentation;
  /** Optional explicit locale override (defaults to `?lang=ar` in the live app). */
  locale?: LocaleCode;
  /** Live community coin capability, when active on this site. */
  coin?: CommunityCoinCapability | null;
  coinFetcher?: typeof fetch;
  coinSendApprover?: CoinSendApprover;
  coinSendStorage?: CoinSendStorageLike | null;
  coinSendPollMs?: number;
  coinSendNowMs?: () => number;
}
