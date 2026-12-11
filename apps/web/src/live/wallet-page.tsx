// The addresses that belong to a member's wallet rather than to the community.
import type { JSX } from "@solidjs/web";
import { createMemo, lazy, Show } from "solid-js";
import { Button, Card, CardContent, Type } from "../design-system.ts";
import { DeferredFeatureBoundary } from "../ui/deferred-feature-boundary.tsx";

const LazyRewardWallet = lazy(() => import("./rewards.tsx"), {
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
  readonly status: string;
  readonly canSignIn: boolean;
  readonly busy: boolean;
  readonly onSignIn: () => void;
}

/** Holds the page still while its answer, or its code, is on the way. */
function Notice(props: { children: JSX.Element }) {
  return (
    <main class="px-4 py-6 md:py-8">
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
    <Type as="p" role="status">
      Loading wallet…
    </Type>
  </Notice>
);

export function WalletPage(props: WalletPageProps) {
  const operator = () => props.pathname === "/operator/rewards";
  // A host that could not say keeps its rewards wallet, which reports failure
  // itself: a member must not be told that they have none.
  const rewards = createMemo(() =>
    operator() || props.rewards !== null
      ? operator() || props.rewards === true
      : props.rewardsReady
        ? true
        : null,
  );
  return (
    <Show when={props.ready} fallback={<Loading />}>
      <Show
        when={props.session}
        fallback={
          <Notice>
            <Card>
              <CardContent class="flex flex-col items-start gap-4 p-6">
                <Type as="p">Sign in to view your wallet.</Type>
                <Show when={props.canSignIn}>
                  <Button
                    disabled={props.busy}
                    aria-busy={props.busy ? "true" : undefined}
                    onClick={() => props.onSignIn()}
                  >
                    Sign in
                  </Button>
                </Show>
              </CardContent>
            </Card>
            <Show when={props.status}>
              <Type as="p" role="status">
                {props.status}
              </Type>
            </Show>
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
                fallback={<LazyMemberWallet address={session().mossAddress} />}
              >
                <Show
                  when={operator()}
                  fallback={
                    <div class="px-4 py-6 md:py-8">
                      <LazyRewardWallet
                        csrf={session().csrf}
                        onExit={() => location.assign("/")}
                      />
                    </div>
                  }
                >
                  <LazyRewardOperator
                    csrf={session().csrf}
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
