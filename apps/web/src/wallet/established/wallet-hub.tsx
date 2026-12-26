// Independently ported 2026-11-11; exact source/blob and adaptations: docs/archive/lanes/v1/v1-wallet-owner-parity-20261111.md.
import { createEffect, createMemo, createSignal, For, onCleanup, Show } from "solid-js";

import {
  Button,
  Card,
  CardContent,
  CardHeader,
  FlatTabBar,
  FlatTabButton,
  IconArrowCounterClockwise,
  IconArrowDown,
  IconArrowUp,
  IconButton,
  IconWallet,
  toast,
  Type,
} from "../../design-system.ts";
import { liveStatusLocaleAttrs } from "../../live-status-locale.ts";
import { coinWalletMessage, type CoinWalletKey } from "./coin-wallet-locale.ts";
import { ActivityRows, CoinTokenIcon } from "./coin-wallet-view.tsx";
import { buildWalletHubView } from "./wallet-hub-view-model.ts";
import type { WalletHubChainSection, WalletHubProps } from "./wallet-hub.types";
import { TokenChainIcon } from "./wallet-visuals.tsx";

function ChainSection(props: {
  fiatByTokenId: Record<string, string | null>;
  section: WalletHubChainSection;
  renderAssetSupplement?: WalletHubProps["renderAssetSupplement"];
}) {
  return (
    <section aria-label={props.section.title} class="flex flex-col gap-2">
      <div class="flex items-baseline justify-between gap-2">
        <Type variant="overline">{props.section.title}</Type>
        <Show when={props.section.availability === "later"}>
          <Type variant="caption">
            {props.section.note ?? "Available later"}
          </Type>
        </Show>
      </div>
      <Show when={props.section.availability === "ready"}>
        <ul class="flex flex-col divide-y divide-border-soft">
          <For each={props.section.tokens}>
            {(token) => {
              const fiatValue = () =>
                props.fiatByTokenId[`${props.section.chainId}:${token.id}`];
              return (
                <li class="flex flex-col gap-2 py-3">
                  <div class="flex items-center justify-between gap-3">
                    <div class="flex min-w-0 items-center gap-3">
                      <TokenChainIcon
                        chainId={props.section.chainId}
                        chainLabel={props.section.title}
                        showChainBadge
                        token={token}
                        size="sm"
                      />
                      <div class="flex min-w-0 flex-col">
                        <Type variant="body-strong">{token.symbol}</Type>
                        <Type variant="caption" class="truncate">
                          {token.name}
                        </Type>
                      </div>
                    </div>
                    <div class="flex shrink-0 flex-col items-end">
                      <Type variant="body-strong">
                        {token.balance ??
                          (props.section.balancesUnavailable
                            ? "Unavailable"
                            : "0")}
                      </Type>
                      <Show when={fiatValue()}>
                        {(value) => <Type variant="caption">{value()}</Type>}
                      </Show>
                    </div>
                  </div>
                  {props.renderAssetSupplement?.(props.section.chainId, token)}
                </li>
              );
            }}
          </For>
        </ul>
      </Show>
    </section>
  );
}

export function WalletHub(props: WalletHubProps) {
  const view = createMemo(() => buildWalletHubView(props));
  // The controlled identity effect closes sheets when the wallet or network changes.
  const [receiveOpen, setReceiveOpen] = createSignal(false, {
    ownedWrite: true,
  });
  const [sendOpen, setSendOpen] = createSignal(false, { ownedWrite: true });
  const [coinTab, setCoinTab] = createSignal<"tokens" | "activity">("tokens", {
    ownedWrite: true,
  });
  const locale = () => props.locale ?? "en";
  const localeAttrs = () =>
    props.locale ? liveStatusLocaleAttrs(props.locale) : undefined;
  const t = (key: CoinWalletKey) => coinWalletMessage(locale(), key);

  // An effect runs again for an equal value, and each new balance gives one: the
  // memo keeps that from closing a send that is under way.
  const identity = createMemo(
    () =>
      `${props.walletAddress ?? ""}:${props.chainSections.map((section) => section.title).join(",")}`,
  );
  createEffect(identity, () => {
    setReceiveOpen(false);
    setSendOpen(false);
    setCoinTab("tokens");
  });
  createEffect(() => props.accountInDoubt, (doubt) => {
    if (!doubt || !receiveOpen()) return;
    setReceiveOpen(false);
    toast.error("Your account may have changed.");
  });

  // Another account replaces this whole hub, and then nothing opens. Without an
  // answer the last known account stays, and the sheet opens after a while.
  let asking = false, gone = false;
  onCleanup(() => { gone = true; });
  const checked = (open: () => void) => {
    if (!props.beforeOpen) return open();
    if (asking) return;
    asking = true;
    let limit: ReturnType<typeof setTimeout> | undefined;
    void Promise.race([
      props.beforeOpen(),
      new Promise<void>((resolve) => { limit = setTimeout(resolve, 5_000); }),
    ])
      .catch(() => {})
      // The new account is drawn before this looks whether the hub is gone.
      .then(() => new Promise((resolve) => setTimeout(resolve)))
      .then(() => {
        clearTimeout(limit);
        asking = false;
        if (gone) return;
        if (props.accountInDoubt) toast.error("Couldn’t check your account");
        else open();
      });
  };
  const openReceive = () => checked(() => {
    if (props.renderReceiveSheet) setReceiveOpen(true);
    view().actions.receive.onSelect?.();
  });
  const openSend = () => checked(() => {
    if (props.renderSendSheet) setSendOpen(true);
    view().actions.send.onSelect?.();
  });
  const receiveSheet = createMemo(() =>
    props.renderReceiveSheet?.({
      open: receiveOpen(),
      onOpenChange: setReceiveOpen,
    }),
  );
  const sendSheet = createMemo(() =>
    props.renderSendSheet?.({ open: sendOpen(), onOpenChange: setSendOpen }),
  );

  return (
    <div
      class="mx-auto flex w-full max-w-[640px] flex-col gap-4"
      data-variant={props.variant ?? "route"}
      data-wallet-hub
      dir={localeAttrs()?.dir}
      lang={localeAttrs()?.lang}
    >
      <header class="flex flex-wrap items-center justify-between gap-3">
        <Type variant="h2" as="h1">
          {props.locale ? t("wallet") : view().title}
        </Type>
        <div class="flex items-center gap-2">
          <Show when={props.variant !== "pilot"}>
            <span class="inline-flex items-center gap-1.5 text-base text-muted-foreground">
              <IconWallet class="size-[18px]" />
              {view().walletLabel}
            </span>
          </Show>
          <Show when={props.onRefresh}>
            <IconButton
              variant="ghost"
              class="-me-2 text-muted-foreground"
              aria-label={props.locale ? t("refresh") : "Refresh balances"}
              loading={props.walletActionsPending}
              disabled={!props.walletAddress}
              onClick={() => props.onRefresh?.()}
            >
              {/* Turned around, so that the arrow runs clockwise. */}
              <IconArrowCounterClockwise class="size-5 -scale-x-100" />
            </IconButton>
          </Show>
          <Show when={props.showChangeWalletAction !== false}>
            <Button
              variant="ghost"
              size="sm"
              disabled={view().actions.changeWallet.disabled}
              loading={view().actions.changeWallet.pending}
              onClick={() => view().actions.changeWallet.onSelect?.()}
            >
              {props.changeWalletLabel ?? view().actions.changeWallet.label}
            </Button>
          </Show>
        </div>
      </header>

      <Card>
        <CardHeader>
          <span class="sr-only">Balance</span>
          <Type variant="display" as="p" class="break-all">
            <span dir="ltr">{view().totalBalanceLabel ?? "—"}</span>
          </Type>
        </CardHeader>
        <CardContent class="flex gap-3">
          <Button
            class="flex-1"
            variant="outline"
            leadingIcon={<IconArrowDown class="size-[18px]" />}
            disabled={view().actions.receive.disabled}
            onClick={openReceive}
          >
            {props.locale ? t("receive") : view().actions.receive.label}
          </Button>
          <Show when={props.onSend || props.renderSendSheet}>
            <Button
              class="flex-1"
              variant="outline"
              leadingIcon={<IconArrowUp class="size-[18px]" />}
              disabled={view().actions.send.disabled}
              onClick={openSend}
            >
              {props.locale ? t("send") : view().actions.send.label}
            </Button>
          </Show>
        </CardContent>
      </Card>

      <Show when={props.tokenRows !== undefined}>
        <section aria-label={t("tokens")} class="flex flex-col gap-3">
          <FlatTabBar class="w-full" columns={2}>
            <FlatTabButton
              active={coinTab() === "tokens"}
              onClick={() => setCoinTab("tokens")}
            >
              {t("tokens")}
            </FlatTabButton>
            <FlatTabButton
              active={coinTab() === "activity"}
              onClick={() => setCoinTab("activity")}
            >
              {t("activity")}
            </FlatTabButton>
          </FlatTabBar>
          <Show
            when={coinTab() === "tokens"}
            fallback={
              <ActivityRows
                emptyMessage={props.activityEmptyMessage ?? t("noActivityYet")}
                items={props.activityItems ?? []}
                locale={locale()}
              />
            }
          >
            <Show
              when={(props.tokenRows?.length ?? 0) > 0}
              fallback={
                <p class="py-4 text-sm text-muted-foreground">
                  {props.tokensEmptyMessage ?? t("noTokensYet")}
                </p>
              }
            >
              <ul class="flex w-full flex-col">
                <For each={props.tokenRows}>
                  {(token) => {
                    const rowContent = () => (
                      <>
                        <CoinTokenIcon
                          fallbackSymbol={token.symbol}
                          kind={token.kind}
                          size="md"
                          src={token.iconSrc}
                        />
                        <span class="flex min-w-0 flex-1 flex-col">
                          <span class="font-semibold leading-6 text-foreground">
                            {token.symbol}
                          </span>
                          <span class="truncate text-sm leading-5 text-muted-foreground">
                            {token.name}
                          </span>
                        </span>
                        <span class="flex shrink-0 flex-col items-end tabular-nums">
                          <span class="font-semibold leading-6 text-foreground" dir="ltr">
                            {token.amount}
                          </span>
                          <span class="text-sm leading-5 text-muted-foreground" dir="ltr">
                            {token.usdValue}
                          </span>
                        </span>
                      </>
                    );
                    return (
                      <li>
                        <Show
                          when={token.kind === "coin" && props.onSelectToken}
                          fallback={
                            <div class="flex min-h-16 w-full items-center gap-3 py-3 text-start">
                              {rowContent()}
                            </div>
                          }
                        >
                          <button
                            class="flex min-h-16 w-full items-center gap-3 rounded-lg py-3 text-start transition-colors hover:bg-muted/30 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                            onClick={() => props.onSelectToken?.(token)}
                            type="button"
                          >
                            {rowContent()}
                          </button>
                        </Show>
                      </li>
                    );
                  }}
                </For>
              </ul>
            </Show>
          </Show>
        </section>
      </Show>

      <Show when={view().claim}>
        {(claim) => (
          <Card>
            <CardContent class="flex items-center justify-between gap-3 p-6">
              <div class="flex min-w-0 flex-col">
                <Type variant="overline">Claimable royalties</Type>
                <Type variant="body-strong">{claim().amountLabel}</Type>
                <Show when={claim().supportingLabel}>
                  {(supporting) => (
                    <Type variant="caption">{supporting()}</Type>
                  )}
                </Show>
              </div>
              <Button
                disabled={claim().action.disabled}
                loading={claim().action.pending}
                onClick={() => claim().action.onSelect?.()}
              >
                {claim().action.label}
              </Button>
            </CardContent>
          </Card>
        )}
      </Show>

      <Show when={props.variant !== "pilot"}>
        <Card>
          <CardHeader>
            <Type as="h2" variant="h3">
              Assets
            </Type>
          </CardHeader>
          <CardContent class="flex flex-col gap-4">
            <Show
              when={!view().isEmpty}
              fallback={
                <Type variant="caption">
                  {props.assetsUnavailable
                    ? "Balances aren’t showing. You can still receive."
                    : view().connected
                      ? "No assets yet. Receive tokens to get started."
                      : "Connect a wallet to see your assets."}
                </Type>
              }
            >
              <For each={view().readySections}>
                {(section) => (
                  <ChainSection
                    section={section}
                    fiatByTokenId={view().fiatByTokenId}
                    renderAssetSupplement={props.renderAssetSupplement}
                  />
                )}
              </For>
            </Show>
            <For each={view().laterSections}>
              {(section) => (
                <ChainSection
                  section={section}
                  fiatByTokenId={view().fiatByTokenId}
                  renderAssetSupplement={props.renderAssetSupplement}
                />
              )}
            </For>
          </CardContent>
        </Card>
      </Show>

      {receiveSheet()}
      {sendSheet()}
    </div>
  );
}
