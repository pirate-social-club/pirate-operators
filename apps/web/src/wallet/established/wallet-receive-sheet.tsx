// Independently ported 2026-11-11; exact source/blob and adaptations: docs/archive/lanes/v1/v1-wallet-owner-parity-20261111.md.
import { createEffect, createMemo, createSignal, For, Show, untrack } from "solid-js";
import QRCode from "qrcode";

import {
  Button,
  cn,
  IconCheck,
  IconCopy,
  Modal,
  ModalContent,
  ModalHeader,
  ModalTitle,
  Type,
} from "../../design-system.ts";
import {
  buildWalletReceiveSheetView,
  resolveReceiveChainId,
} from "./wallet-receive-sheet-view-model.ts";
import { liveStatusLocale, liveStatusLocaleAttrs } from "../../live-status-locale.ts";
import { walletStatusMessage } from "../wallet-status-locale.ts";
import type { WalletReceiveSheetProps } from "./wallet-receive-sheet.types";
import type { WalletHubChainId } from "./wallet-hub.types";
import { ChainIcon } from "./wallet-visuals.tsx";

export function WalletReceiveSheet(props: WalletReceiveSheetProps) {
  const [selectedChainId, setSelectedChainId] = createSignal<
    WalletHubChainId | undefined
  >(untrack(() => resolveReceiveChainId(props)));
  const [copied, setCopied] = createSignal(false);
  const locale = liveStatusLocale();

  let wasOpen = false;
  // Initial snapshots only; the effect below resynchronizes on open and address change.
  let lastWalletAddress = untrack(() => props.walletAddress);
  createEffect(
    () => ({
      chainSections: props.chainSections,
      open: props.open,
      walletAddress: props.walletAddress,
    }),
    (next) => {
      const reset = !wasOpen || next.walletAddress !== lastWalletAddress;
      wasOpen = next.open;
      lastWalletAddress = next.walletAddress;
      if (!next.open) return;
      setSelectedChainId(
        resolveReceiveChainId(props, reset ? undefined : selectedChainId()),
      );
      setCopied(false);
    },
  );

  const view = createMemo(() =>
    buildWalletReceiveSheetView(props, selectedChainId()),
  );
  const [qrDataUrl, setQrDataUrl] = createSignal("");
  createEffect(
    () => view().address,
    (address) => {
      if (!address) {
        setQrDataUrl("");
        return;
      }
      let active = true;
      void QRCode.toDataURL(address, { width: 160, margin: 1 })
        .then((url) => { if (active) setQrDataUrl(url); })
        .catch(() => { if (active) setQrDataUrl(""); });
      // Solid 2 runs effect callbacks without an owner; return the cleanup.
      return () => { active = false; };
    },
  );
  const shortAddress = () => {
    const address = view().address;
    return address ? address.slice(0, 8) + "…" + address.slice(-6) : "";
  };

  const selectChain = (chainId: WalletHubChainId) => {
    setCopied(false);
    setSelectedChainId(chainId);
  };

  const copyAddress = async () => {
    const address = view().address;
    if (!address || typeof navigator === "undefined" || !navigator.clipboard)
      return;
    try {
      await navigator.clipboard.writeText(address);
      // A late clipboard response for the old account cannot confirm the new address.
      if (props.open && view().address === address) setCopied(true);
    } catch {
      setCopied(false);
    }
  };

  // Owner-approved pilot receive surface: QR plus a one-line shortened address
  // and compact copy action. The chain picker appears only when it is real.
  return (
    <Modal
      forceMobile={props.forceMobile}
      open={props.open}
      onOpenChange={props.onOpenChange}
    >
      <ModalContent
        class="flex max-h-[88dvh] min-h-0 flex-col gap-4 overflow-y-auto md:w-[min(100%-2rem,480px)] md:max-w-[480px]"
        aria-label="Receive tokens"
        mobileSide="bottom"
      >
        <ModalHeader>
          <ModalTitle>Receive</ModalTitle>
        </ModalHeader>

        <Show when={view().chains.length > 1}>
          <ul class="flex flex-col gap-1" aria-label="Chains">
            <For each={view().chains}>
              {(chain) => (
                <li>
                  <button
                    type="button"
                    class={cn(
                      "flex w-full items-center justify-between gap-3 rounded-[var(--radius-md)] px-3 py-2 text-start transition-colors",
                      chain.selected
                        ? "bg-primary-subtle text-primary-text"
                        : "hover:bg-muted",
                      chain.disabled && "cursor-not-allowed opacity-50",
                    )}
                    disabled={chain.disabled}
                    aria-pressed={chain.selected ? "true" : "false"}
                    onClick={() => selectChain(chain.chainId)}
                  >
                    <span class="flex min-w-0 items-center gap-3">
                      <ChainIcon chainId={chain.chainId} class="size-8" />
                      <span class="flex min-w-0 flex-col">
                        <Type variant="body-strong">{chain.title}</Type>
                        <Show when={chain.note}>
                          {(note) => <Type variant="caption">{note()}</Type>}
                        </Show>
                      </span>
                    </span>
                    <Type variant="caption" class="shrink-0">
                      {chain.fiatLabel}
                    </Type>
                  </button>
                </li>
              )}
            </For>
          </ul>
        </Show>

        <Show
          when={view().address}
          fallback={
            <Type variant="caption">
              {view().chains.some((chain) => !chain.disabled)
                ? "Choose a network to see its receive address."
                : "No address is available for the supported chains yet."}
            </Type>
          }
        >
          <div class="flex flex-col items-center gap-3">
            <Show when={qrDataUrl()}>
              {(url) => (
                <img
                  src={url()}
                  alt="Receive address QR code"
                  width="160"
                  height="160"
                  class="size-46 rounded-[var(--radius-xl)] bg-white p-3"
                />
              )}
            </Show>
            <Show
              when={view().tokenSymbol}
              fallback={<Type variant="caption">{view().selectedTitle} address</Type>}
            >
              {(token) => (
                <Type variant="caption" {...liveStatusLocaleAttrs(locale)}>
                  {walletStatusMessage(locale, "receiveToken", { token: token() })}
                </Type>
              )}
            </Show>
            <div class="flex w-full items-center gap-2 rounded-[var(--radius-lg)] border border-border-soft bg-background py-2 pe-2 ps-3.5">
              <Type
                variant="body"
                class="min-w-0 flex-1 truncate font-mono"
                title={view().address ?? undefined}
              >
                {shortAddress()}
              </Type>
              <span class="sr-only">{view().address}</span>
              <Button
                variant="outline"
                size="icon"
                aria-label={copied() ? "Address copied" : "Copy address"}
                title={copied() ? "Copied" : "Copy address"}
                leadingIcon={
                  copied() ? (
                    <IconCheck class="size-4" />
                  ) : (
                    <IconCopy class="size-4" />
                  )
                }
                onClick={() => void copyAddress()}
              />
            </div>
          </div>
        </Show>

        <Show when={copied()}>
          <Type aria-live="polite" class="sr-only" variant="caption">
            Address copied
          </Type>
        </Show>
      </ModalContent>
    </Modal>
  );
}
