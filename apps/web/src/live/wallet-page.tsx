// The addresses that belong to a member's wallet rather than to the community.
import type { JSX } from "@solidjs/web";
import { createMemo, lazy, Show } from "solid-js";
import type { CommunityCoinCapability } from "../api-contract.ts";
import { Type } from "../design-system.ts";
import { DeferredFeatureBoundary } from "../ui/deferred-feature-boundary.tsx";
import { loadOnce } from "./load-once.ts";
import { SignedOut } from "../ui/page-states.tsx";
import { WalletSkeleton } from "../ui/wallet-skeleton.tsx";

export const loadRewardWallet = loadOnce(() => import("./rewards.tsx"));
const LazyRewardWallet = lazy(loadRewardWallet, {
  export: "LiveRewardWallet",
});
const LazyRewardOperator = lazy(() => import("./reward-operator.tsx"), {
  export: "LiveRewardOperator",
});
const LazyMemberWallet = lazy(() => import("../wallet/member-wallet.tsx"), {
  export: "MemberWallet",
});

export const isWalletPage = (pathname: string) =>
  ["/wallet", "/verify/very", "/operator/rewards"].includes(pathname);

export interface WalletPageProps {
  readonly pathname: string;
  readonly session: { readonly csrf: string; readonly mossAddress: string } | null;
  /** False until it is known who is signed in. */
  readonly ready: boolean;
  /** Null while the community has not answered, or could not. */
  readonly rewards: boolean | null;
  /** False until the community has answered, or could not. */
  readonly rewardsReady: boolean;
  /** Unused: a page speaks through its own state. Stories still pass it. */
  readonly status?: string;
  readonly canSignIn: boolean;
  readonly busy: boolean;
  readonly onSignIn: () => void;
  readonly checkSession?: () => Promise<void>;
  readonly accountInDoubt?: boolean;
  readonly coin?: CommunityCoinCapability | null;
}

/** Holds the page still while its answer, or its code, is on the way. */
function Notice(props: { children: JSX.Element }) {
  return (
    <main class="px-4 py-6 md:py-8 [--state-above:calc(var(--shell-above,0rem)_+_4.5rem)] [--state-below:calc(var(--shell-below,0rem)_+_1.5rem)] md:[--state-above:5rem]">
      <div class="mx-auto flex w-full max-w-[640px] flex-col gap-4">
        <Type variant="h2" as="h1">
          Wallet
        </Type>
        {props.children}
      </div>
    </main>
  );
}
const Loading = () => (
  <Notice>
    <WalletSkeleton label="Loading wallet…" />
  </Notice>
);

export function WalletPage(props: WalletPageProps) {
  const operator = () => props.pathname === "/operator/rewards";
  // A host that could not say keeps its rewards wallet, which reports failure
  // itself: a member must not be told that they have none.
  // Once the community has said that it has rewards, no later answer takes the
  // wallet away: a Send may be open in it, and its result needs this page.
  const said = createMemo<boolean>((before) => before === true || props.rewards === true);
  const rewards = createMemo(() =>
    operator() || said()
      ? true
      : props.rewards !== null
        ? false
        : props.rewardsReady
          ? true
          : null,
  );
  // A new session starts the wallet over: nothing of the old account stays.
  const csrf = createMemo(() => props.session?.csrf ?? null);
  return (
    <Show when={props.ready} fallback={<Loading />}>
      <Show
        when={csrf()}
        keyed
        fallback={
          <Notice>
            <SignedOut
              page="wallet"
              busy={props.busy}
              onSignIn={props.canSignIn ? () => props.onSignIn() : undefined}
            />
          </Notice>
        }
      >
        {(session) => (
          <Show when={rewards() !== null} fallback={<Loading />}>
            <DeferredFeatureBoundary
              feature={operator() ? "Reward controls" : "Wallet"}
              asMain
              loadingFallback={<Loading />}
              exitLabel={operator() ? "Back to wallet" : "Back to community"}
              exitHref={operator() ? "/wallet" : "/"}
              class="live-main"
            >
              <Show
                when={rewards()}
                fallback={
                  <LazyMemberWallet
                    address={props.session?.mossAddress ?? ""}
                    csrf={session}
                    checkSession={props.checkSession}
                    accountInDoubt={props.accountInDoubt}
                    coin={props.coin}
                  />
                }
              >
                <Show
                  when={operator()}
                  fallback={
                    <div class="px-4 py-6 md:py-8">
                      <LazyRewardWallet
                        csrf={session}
                        onExit={() => location.assign("/")}
                        checkSession={props.checkSession}
                        accountInDoubt={props.accountInDoubt}
                        coin={props.coin}
                      />
                    </div>
                  }
                >
                  <LazyRewardOperator
                    csrf={session}
                    onExit={() => location.assign("/wallet")}
                  />
                </Show>
              </Show>
            </DeferredFeatureBoundary>
          </Show>
        )}
      </Show>
    </Show>
  );
}
