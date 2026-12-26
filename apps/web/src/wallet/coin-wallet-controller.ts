// Reactive Wallet controller for community coin balances, activity, and lazy
// outgoing transfer reads. Makes zero requests when the community has no coin.
import { createEffect, createMemo, createSignal, onCleanup } from "solid-js";
import type {
  CoinTransferEntry,
  CommunityCoinCapability,
} from "../api-contract.ts";
import { liveStatusLocale } from "../live-status-locale.ts";
import type { LocaleCode } from "../locale.ts";
import {
  buildCoinWalletPresentation,
  fetchCoinTransfers,
  fetchCoinWallet,
  type LiveCoinWalletData,
} from "./coin-wallet-model.ts";

export type CoinWalletSubview = "hub" | "coin" | "streak";

export interface CoinWalletControllerOptions {
  readonly coin: () => CommunityCoinCapability | null | undefined;
  readonly address: () => string | null | undefined;
  readonly locale?: () => LocaleCode;
  readonly fetcher?: typeof fetch;
}

export function createCoinWalletController(
  options: CoinWalletControllerOptions,
) {
  const [subview, setSubview] = createSignal<CoinWalletSubview>("hub", {
    ownedWrite: true,
  });
  const [wallet, setWallet] = createSignal<LiveCoinWalletData | null>(null, {
    ownedWrite: true,
  });
  const [transfers, setTransfers] = createSignal<readonly CoinTransferEntry[]>(
    [],
    { ownedWrite: true },
  );
  const [loading, setLoading] = createSignal(false, { ownedWrite: true });
  const [failed, setFailed] = createSignal(false, { ownedWrite: true });
  const [loaded, setLoaded] = createSignal(false, { ownedWrite: true });

  let generation = 0;
  let walletRequest: AbortController | undefined;
  let transfersRequest: AbortController | undefined;
  let transfersLoadedForGen = -1;
  let disposed = false;

  const locale = (): LocaleCode => options.locale?.() ?? liveStatusLocale();
  const active = () => Boolean(options.coin() && options.address());

  const identity = createMemo(() => {
    const coin = options.coin();
    const address = options.address();
    return coin && address
      ? `${address.toLowerCase()}\u0000${coin.symbol}\u0000${coin.pictureHash}`
      : null;
  });

  function loadWallet(gen: number, address: string) {
    walletRequest?.abort();
    const request = new AbortController();
    walletRequest = request;
    setLoading(true);
    setFailed(false);
    void fetchCoinWallet({
      account: address,
      signal: request.signal,
      fetcher: options.fetcher,
    }).then((result) => {
      if (disposed || gen !== generation || request.signal.aborted) return;
      setLoading(false);
      setLoaded(true);
      if (!result.ok) {
        setFailed(true);
        return;
      }
      if (!result.data.live) {
        setWallet(null);
        setSubview("hub");
        return;
      }
      setWallet(result.data);
      if (subview() === "coin") {
        loadTransfersIfNeeded(gen, address);
      }
    });
  }

  function loadTransfersIfNeeded(gen: number, address: string) {
    if (transfersLoadedForGen === gen) return;
    transfersLoadedForGen = gen;
    transfersRequest?.abort();
    const request = new AbortController();
    transfersRequest = request;
    void fetchCoinTransfers({
      account: address,
      signal: request.signal,
      fetcher: options.fetcher,
    }).then((items) => {
      if (disposed || gen !== generation || request.signal.aborted) return;
      if (items !== null) {
        setTransfers(items);
      } else if (transfersLoadedForGen === gen) {
        // Allow retry on next open or refresh without wiping earned history.
        transfersLoadedForGen = -1;
      }
    });
  }

  createEffect(identity, (key) => {
    const gen = ++generation;
    walletRequest?.abort();
    transfersRequest?.abort();
    transfersLoadedForGen = -1;
    setSubview("hub");
    setWallet(null);
    setTransfers([]);
    setFailed(false);
    setLoaded(false);
    if (!key) {
      setLoading(false);
      return;
    }
    const address = options.address();
    if (!address) {
      setLoading(false);
      return;
    }
    loadWallet(gen, address);
  });

  onCleanup(() => {
    disposed = true;
    generation += 1;
    walletRequest?.abort();
    transfersRequest?.abort();
  });

  const presentation = createMemo(() => {
    const data = wallet();
    return data
      ? buildCoinWalletPresentation(data, transfers(), locale())
      : null;
  });

  const refresh = () => {
    const address = options.address();
    if (!active() || !address) return;
    const gen = ++generation;
    transfersLoadedForGen = -1;
    loadWallet(gen, address);
  };

  const openCoinDetail = () => {
    const address = options.address();
    if (!wallet() || !address) return;
    setSubview("coin");
    loadTransfersIfNeeded(generation, address);
  };

  const openStreak = () => {
    if (!wallet()) return;
    setSubview("streak");
  };

  return {
    active,
    locale,
    subview,
    wallet,
    presentation,
    loading,
    failed,
    loaded,
    refresh,
    openCoinDetail,
    openStreak,
    backToHub: () => setSubview("hub"),
    backToCoin: () => setSubview("coin"),
  };
}

export type CoinWalletController = ReturnType<typeof createCoinWalletController>;
