// Isolated local preview entrypoint connecting ManageNames and UsernamesSetup
// to real C1a, C1b, and C2 HTTP handlers on a local disposable V5 stack.
import { render } from "@solidjs/web";
import { For, Show, createEffect, createMemo, createSignal } from "solid-js";
import {
  buildC2GiftChanges,
  buildC2PremiumChanges,
  buildC2PricingChanges,
  buildC2ReservedChanges,
  buildC2ReviewPin,
  buildC2SalesToggleChanges,
  formatGiftLockedTerms,
  formatRoyaltyPercent,
  hasConfiguredPaidPrices,
  mapGiftRecipientResponse,
  mapOperatorRecordsToManage,
  mapOperatorRecordsToSetup,
  mapOperatorTldToManage,
  mapOperatorTldToSetup,
  mapOverridesToManage,
  mapPolicyToLengthPrices,
  quoteGiftRenewalUsdm,
  type C2WriteChanges,
  type OperatorGiftRecipientJson,
  type OperatorOverridesJson,
  type OperatorPolicyJson,
  type OperatorTldRecordsJson,
  type OperatorTldSummaryJson,
  type OperatorWritePreviewResponseJson,
  type PreviewNamePrice,
  type PreviewUsernameTld,
} from "../../../../../packages/community-names/operator-preview-adapter.ts";
import {
  AddUsernameTldPage,
  ConnectUsernameTldPage,
  SwitchUsernameTldPage,
  UsernameLengthPage,
  UsernamePricePage,
  UsernameReservedPage,
  UsernameTldPage,
  UsernamesPage,
  setupPriceRange,
  type SetupNamePrice,
} from "../../../../community-wizard/src/setup/usernames-pages.tsx";
import { Button, Modal, ModalContent, ModalTitle, cn } from "../../design-system.ts";
import { ManagementShell, type ManagementSection } from "../management/management-shell.tsx";
import {
  GiftNamePage,
  NoTld,
  PremiumNamesPage,
  PricePage,
  RecordsPage,
  ReservedNamesPage,
  TldList,
  TldPage,
} from "./manage-names.tsx";
import { priceRange, type LengthPrices, type PremiumName } from "./names-model.ts";
import type { FindRecipient, Recipient } from "./names-parts.tsx";
import "./preview.css";

type Surface = "manage" | "setup";
type ViewportMode = "desktop" | "mobile";
type ManagePage = "list" | "tld" | "price" | "premium" | "reserved" | "gift" | "records";
type SetupPage = "list" | "tld" | "price" | "length" | "reserved" | "add" | "connect" | "switch";

interface PreviewInfo {
  lightsHsdMode: "wrong" | "missing" | "unknown" | "ok";
}

interface PendingConfirmSheet {
  tld: string;
  surface: Surface;
  title: string;
  summary: string;
  postClaimsEnabled?: boolean;
  httpStatus: number;
  response: OperatorWritePreviewResponseJson;
  txHistory: Array<{ method: string; hash: string; blockNumber: string }>;
  busy: boolean;
  executionError?: string;
}

interface SetupPriceDraft {
  readonly tld: string;
  readonly revision: string;
  readonly prices: readonly SetupNamePrice[];
  readonly dirty: boolean;
}

function policyRevisionKey(policy: OperatorPolicyJson | undefined): string {
  if (!policy) return "";
  return `${policy.policyRevision ?? "0"}:${policy.safeBlockHash ?? ""}`;
}

const USERNAMES = "usernames" as ManagementSection;
const GROUPS = [
  {
    label: "Community",
    items: [
      { id: "profile", label: "Profile" },
      { id: "address", label: "Address" },
      { id: USERNAMES, label: "Usernames" },
      { id: "links", label: "Links" },
      { id: "rewards", label: "Rewards" },
    ],
  },
] as const;

const MANAGE_TITLES: Partial<Record<ManagePage, string>> = {
  price: "Price",
  premium: "Premium names",
  reserved: "Reserved names",
  gift: "Gift a name",
  records: "Handshake records",
};

async function fetchJson<T>(path: string, init?: RequestInit): Promise<{ status: number; data: T }> {
  const res = await fetch(path, init);
  const data = (await res.json()) as T;
  return { status: res.status, data };
}

function PreviewApp() {
  const initialParams = new URLSearchParams(location.search);
  const embedded = initialParams.get("embed") === "1";
  const initialSurface: Surface = initialParams.get("view") === "setup" ? "setup" : "manage";

  const [surface, setSurface] = createSignal<Surface>(initialSurface);
  const [viewport, setViewport] = createSignal<ViewportMode>("desktop");
  const [embedNonce, setEmbedNonce] = createSignal(0);
  const [lightsMode, setLightsMode] = createSignal<PreviewInfo["lightsHsdMode"]>("wrong");
  const [rawTlds, setRawTlds] = createSignal<readonly OperatorTldSummaryJson[]>([]);
  const [recordsByTld, setRecordsByTld] = createSignal<Record<string, OperatorTldRecordsJson>>({});
  const [policyByTld, setPolicyByTld] = createSignal<Record<string, OperatorPolicyJson>>({});
  const [overridesByTld, setOverridesByTld] = createSignal<Record<string, OperatorOverridesJson>>({});
  const [loading, setLoading] = createSignal(true);
  const [notice, setNotice] = createSignal<string | null>(null);

  // Manage navigation (isolated from Setup TLD state)
  const [managePage, setManagePage] = createSignal<ManagePage>("list");
  const [manageWireTld, setManageWireTld] = createSignal("harbor");
  const [managePriceBaselineRev, setManagePriceBaselineRev] = createSignal("");

  // Setup navigation (isolated from Manage TLD state)
  const [setupPage, setSetupPage] = createSignal<SetupPage>("list");
  const [setupWireTld, setSetupWireTld] = createSignal("harbor");
  const [setupPriceDraft, setSetupPriceDraft] = createSignal<SetupPriceDraft | null>(null);
  const [setupEditingLength, setSetupEditingLength] = createSignal(0);
  const [setupToggleKey, setSetupToggleKey] = createSignal(0);
  const [setupAddedTld, setSetupAddedTld] = createSignal("");
  const [setupConnectName, setSetupConnectName] = createSignal("dock");
  const [setupConnectRecords, setSetupConnectRecords] = createSignal<OperatorTldRecordsJson | null>(null);
  const [setupConnectFrom, setSetupConnectFrom] = createSignal<"list" | "add">("list");

  // Live gift lookup cache
  const [lookupCache, setLookupCache] = createSignal<
    Record<string, Recipient | "checking" | "unavailable" | null>
  >({});

  // Confirmation sheet for on-chain changes
  const [sheet, setSheet] = createSignal<PendingConfirmSheet | null>(null);

  const manageTlds = createMemo<readonly PreviewUsernameTld[]>(() =>
    rawTlds().map((item) => mapOperatorTldToManage(item)),
  );
  const setupTlds = createMemo(() => rawTlds().map((item) => mapOperatorTldToSetup(item)));

  const manageSummary = createMemo(() =>
    manageTlds().find((t) => t.wireTld === manageWireTld()) ?? manageTlds()[0],
  );
  const managePolicy = createMemo(() => policyByTld()[manageWireTld()]);
  const manageOverrides = createMemo(() => overridesByTld()[manageWireTld()]);
  const manageRecords = createMemo(() => recordsByTld()[manageWireTld()]);
  const managePrices = createMemo<LengthPrices>(() => {
    const policy = managePolicy();
    return policy ? mapPolicyToLengthPrices(policy) : [];
  });
  const manageMappedOverrides = createMemo(() => {
    const overrides = manageOverrides();
    return overrides
      ? mapOverridesToManage(overrides)
      : { own: "club", premiums: [], reserved: [], countsKnown: false, totalOverrides: null, pricedCount: null, reservedCount: null };
  });

  const setupSummary = createMemo(() =>
    manageTlds().find((t) => t.wireTld === setupWireTld()) ?? manageTlds()[0],
  );
  const setupPolicy = createMemo(() => policyByTld()[setupWireTld()]);
  const setupOverrides = createMemo(() => overridesByTld()[setupWireTld()]);
  const setupPrices = createMemo<LengthPrices>(() => {
    const policy = setupPolicy();
    return policy ? mapPolicyToLengthPrices(policy) : [];
  });
  const setupMappedOverrides = createMemo(() => {
    const overrides = setupOverrides();
    return overrides
      ? mapOverridesToManage(overrides)
      : { own: "club", premiums: [], reserved: [], countsKnown: false, totalOverrides: null, pricedCount: null, reservedCount: null };
  });

  async function refreshTldDetail(wireTld: string) {
    const enc = encodeURIComponent(wireTld);
    const [recordsRes, policyRes, overridesRes] = await Promise.all([
      fetchJson<OperatorTldRecordsJson>(`/api/pirate-names/operator/tlds/${enc}/records`),
      fetchJson<OperatorPolicyJson>(`/api/pirate-names/operator/tlds/${enc}/policy`),
      fetchJson<OperatorOverridesJson>(`/api/pirate-names/operator/tlds/${enc}/overrides`),
    ]);
    if (recordsRes.status === 200) {
      setRecordsByTld((prev) => ({ ...prev, [wireTld]: recordsRes.data }));
    }
    if (policyRes.status === 200) {
      setPolicyByTld((prev) => ({ ...prev, [wireTld]: policyRes.data }));
      const draft = setupPriceDraft();
      const nextRev = policyRevisionKey(policyRes.data);
      if (draft && draft.tld === wireTld && !draft.dirty && draft.revision !== nextRev) {
        setSetupPriceDraft({
          tld: wireTld,
          revision: nextRev,
          prices: mapPolicyToLengthPrices(policyRes.data),
          dirty: false,
        });
      }
    }
    if (overridesRes.status === 200) {
      setOverridesByTld((prev) => ({ ...prev, [wireTld]: overridesRes.data }));
    }
  }

  async function refreshAll() {
    setLoading(true);
    setNotice(null);
    try {
      const [infoRes, tldsRes] = await Promise.all([
        fetchJson<PreviewInfo>("/api/preview/info"),
        fetchJson<{ tlds: OperatorTldSummaryJson[] }>("/api/pirate-names/operator/tlds"),
      ]);
      if (infoRes.status === 200) setLightsMode(infoRes.data.lightsHsdMode);
      if (tldsRes.status === 200) {
        setRawTlds(tldsRes.data.tlds);
        await Promise.all(tldsRes.data.tlds.map((item) => refreshTldDetail(item.tld)));
      }
    } catch {
      setNotice("Couldn’t load.");
    } finally {
      setLoading(false);
    }
  }

  createEffect(
    () => true,
    () => {
      void refreshAll();
    },
  );

  const findRecipient: FindRecipient = (typed: string) => {
    const query = typed.trim();
    if (!query) return undefined;
    if (query.startsWith("0x") && query.length < 42) return undefined;
    if (!query.startsWith("0x") && !query.includes(".")) return undefined;
    const cached = lookupCache()[query];
    if (cached !== undefined) return cached;
    setLookupCache((prev) => ({ ...prev, [query]: "checking" }));
    void fetchJson<OperatorGiftRecipientJson>("/api/pirate-names/operator/gift-recipient", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ query }),
    })
      .then(({ status, data }) => {
        const mapped = status === 200 ? mapGiftRecipientResponse(data) : "unavailable";
        setLookupCache((prev) => ({
          ...prev,
          [query]: mapped === undefined ? "unavailable" : mapped,
        }));
      })
      .catch(() => {
        setLookupCache((prev) => ({ ...prev, [query]: "unavailable" }));
      });
    return "checking";
  };

  async function startWrite(
    wireTld: string,
    writeSurface: Surface,
    title: string,
    summary: string,
    changes: C2WriteChanges,
    postClaimsEnabled?: boolean,
  ) {
    const policy = policyByTld()[wireTld];
    if (!policy) {
      setNotice("Couldn’t check.");
      return;
    }
    try {
      const review = buildC2ReviewPin(policy);
      const { status, data } = await fetchJson<OperatorWritePreviewResponseJson>(
        `/api/pirate-names/operator/tlds/${encodeURIComponent(wireTld)}/write-preview`,
        {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "x-preview-surface": writeSurface,
          },
          body: JSON.stringify({ review, changes }),
        },
      );
      setSheet({
        tld: wireTld,
        surface: writeSurface,
        title,
        summary,
        postClaimsEnabled,
        httpStatus: status,
        response: data,
        txHistory: [],
        busy: false,
      });
    } catch {
      setNotice("Couldn’t save.");
    }
  }

  async function applyClaimsEnabled(wireTld: string, claimsEnabled: boolean): Promise<boolean> {
    const res = await fetchJson<{ tld?: string; claimsEnabled?: boolean }>(
      `/api/preview/tlds/${encodeURIComponent(wireTld)}/claims-enabled`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ claimsEnabled }),
      },
    );
    return res.status === 200;
  }

  async function handleClaimsToggle(tld: PreviewUsernameTld, on: boolean, toggleSurface: Surface) {
    setNotice(null);
    if (!on) {
      if (tld.salesEnabled === true) {
        await startWrite(
          tld.wireTld,
          toggleSurface,
          "Stop claims",
          `Stop claims and paid sales on .${tld.name}.`,
          buildC2SalesToggleChanges(false),
          false,
        );
        return;
      }
      if (!(await applyClaimsEnabled(tld.wireTld, false))) {
        setNotice("Couldn’t update.");
        return;
      }
      await refreshAll();
      return;
    }

    const policy = policyByTld()[tld.wireTld];
    const overrides = overridesByTld()[tld.wireTld];
    if (tld.salesEnabled === false && hasConfiguredPaidPrices(policy, overrides)) {
      await startWrite(
        tld.wireTld,
        toggleSurface,
        "Open claims",
        `Open claims and paid sales on .${tld.name}.`,
        buildC2SalesToggleChanges(true),
        true,
      );
      return;
    }
    if (!(await applyClaimsEnabled(tld.wireTld, true))) {
      setNotice("Couldn’t update.");
      return;
    }
    await refreshAll();
  }

  async function confirmCurrentStep() {
    const current = sheet();
    if (!current || !current.response.call || !current.response.planId || current.busy) return;
    setSheet({ ...current, busy: true, executionError: undefined });
    try {
      const signRes = await fetchJson<{
        transactionHash?: string;
        blockNumber?: string;
        method?: string;
        error?: string;
      }>("/api/preview/sign", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          tld: current.tld,
          call: current.response.call,
          ...(current.postClaimsEnabled !== undefined
            ? { setClaimsEnabled: current.postClaimsEnabled }
            : {}),
        }),
      });
      if (signRes.status !== 200 || !signRes.data.transactionHash) {
        setSheet({
          ...current,
          busy: false,
          executionError: "Couldn’t confirm.",
        });
        return;
      }

      const resumeRes = await fetchJson<OperatorWritePreviewResponseJson>(
        `/api/pirate-names/operator/tlds/${encodeURIComponent(current.tld)}/write-resume`,
        {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "x-preview-surface": current.surface,
          },
          body: JSON.stringify({
            planId: current.response.planId,
            transactionHash: signRes.data.transactionHash,
          }),
        },
      );

      const nextHistory = [
        ...current.txHistory,
        {
          method: signRes.data.method ?? current.response.call.method,
          hash: signRes.data.transactionHash,
          blockNumber: signRes.data.blockNumber ?? "",
        },
      ];
      setSheet({
        ...current,
        httpStatus: resumeRes.status,
        response: resumeRes.data,
        txHistory: nextHistory,
        busy: false,
      });
      await refreshAll();
    } catch {
      setSheet({
        ...current,
        busy: false,
        executionError: "Couldn’t confirm.",
      });
    }
  }

  function cancelSheet() {
    const current = sheet();
    setSheet(null);
    if (current?.postClaimsEnabled !== undefined) {
      setSetupToggleKey((k) => k + 1);
    }
  }

  function finishSheet() {
    const current = sheet();
    setSheet(null);
    if (!current) return;
    if (current.surface === "manage") setManagePage("tld");
    else setSetupPage("tld");
  }

  async function changeLightsMode(mode: PreviewInfo["lightsHsdMode"]) {
    await fetch("/api/preview/hsd-mode", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ mode }),
    });
    await refreshAll();
    setEmbedNonce((n) => n + 1);
  }

  const openManageTldByDisplay = (displayName: string) => {
    const match = manageTlds().find((t) => t.name === displayName);
    if (!match) return;
    setManageWireTld(match.wireTld);
    setManagePage("tld");
  };

  const openSetupTldByDisplay = (displayName: string) => {
    const match = manageTlds().find((t) => t.name === displayName);
    if (!match) return;
    setSetupWireTld(match.wireTld);
    setSetupPriceDraft(null);
    setNotice(null);
    if (
      match.recordsStatus === "wrong" ||
      match.recordsStatus === "missing" ||
      match.recordsStatus === "unknown"
    ) {
      setSetupConnectName(match.name);
      setSetupConnectRecords(recordsByTld()[match.wireTld] ?? null);
      setSetupConnectFrom("list");
      setSetupPage("connect");
      return;
    }
    const policy = policyByTld()[match.wireTld];
    if (policy) {
      setSetupPriceDraft({
        tld: match.wireTld,
        revision: policyRevisionKey(policy),
        prices: mapPolicyToLengthPrices(policy),
        dirty: false,
      });
    }
    setSetupPage(match.needsSwitch ? "switch" : "tld");
  };

  async function continueAddTld() {
    const clean = setupAddedTld().trim().replace(/^\./u, "").toLowerCase();
    if (!clean) return;
    setNotice(null);
    const res = await fetchJson<OperatorTldRecordsJson & { error?: string }>(
      `/api/preview/setup-records/${encodeURIComponent(clean)}`,
    );
    if (res.status !== 200) {
      setNotice("Only .dock is available in this preview.");
      return;
    }
    setSetupConnectName(res.data.displayTld);
    setSetupConnectRecords(res.data);
    setSetupConnectFrom("add");
    setSetupPage("connect");
  }

  const manageBack = () => setManagePage((now) => (now === "tld" || now === "list" ? "list" : "tld"));

  return (
    <div class="flex min-h-dvh flex-col bg-background text-foreground">
      <Show when={!embedded}>
        <header class="sticky top-0 z-40 flex flex-wrap items-center justify-between gap-2 border-b border-border bg-card/95 px-4 py-2 text-xs backdrop-blur">
          <div class="flex items-center gap-2">
            <div class="flex items-center rounded-lg border border-border p-0.5">
              <button
                type="button"
                class={cn(
                  "rounded-md px-2.5 py-1 font-medium",
                  surface() === "manage" ? "bg-primary text-primary-foreground" : "text-muted-foreground hover:text-foreground",
                )}
                onClick={() => setSurface("manage")}
              >
                Manage
              </button>
              <button
                type="button"
                class={cn(
                  "rounded-md px-2.5 py-1 font-medium",
                  surface() === "setup" ? "bg-primary text-primary-foreground" : "text-muted-foreground hover:text-foreground",
                )}
                onClick={() => setSurface("setup")}
              >
                Setup
              </button>
            </div>
            <div class="flex items-center rounded-lg border border-border p-0.5">
              <button
                type="button"
                class={cn(
                  "rounded-md px-2.5 py-1 font-medium",
                  viewport() === "desktop" ? "bg-muted text-foreground" : "text-muted-foreground hover:text-foreground",
                )}
                onClick={async () => {
                  if (viewport() === "mobile") {
                    await refreshAll();
                  }
                  setViewport("desktop");
                }}
              >
                Desktop
              </button>
              <button
                type="button"
                class={cn(
                  "rounded-md px-2.5 py-1 font-medium",
                  viewport() === "mobile" ? "bg-muted text-foreground" : "text-muted-foreground hover:text-foreground",
                )}
                onClick={() => setViewport("mobile")}
              >
                Mobile
              </button>
            </div>
          </div>
          <div class="flex items-center gap-2">
            <label class="flex items-center gap-1.5 text-muted-foreground">
              <span>.lights</span>
              <select
                aria-label=".lights records"
                class="rounded-md border border-input bg-background px-2 py-1 text-xs text-foreground"
                value={lightsMode()}
                onChange={(e) => void changeLightsMode(e.currentTarget.value as PreviewInfo["lightsHsdMode"])}
              >
                <option value="wrong">Wrong</option>
                <option value="missing">Missing</option>
                <option value="unknown">Couldn’t check</option>
                <option value="ok">Working</option>
              </select>
            </label>
            <Button
              size="sm"
              variant="ghost"
              onClick={() => {
                void refreshAll();
                setEmbedNonce((n) => n + 1);
              }}
            >
              {loading() ? "Refreshing…" : "Refresh"}
            </Button>
          </div>
        </header>
      </Show>

      <Show when={notice()}>
        {(msg) => (
          <div role="alert" class="border-b border-destructive/40 bg-destructive/10 px-4 py-2 text-sm text-destructive-text">
            {msg()}
          </div>
        )}
      </Show>

      <Show
        when={!embedded && viewport() === "mobile"}
        fallback={
          <div class="flex-1">
        <Show
          when={surface() === "manage"}
          fallback={
            <Show
              when={setupPage() !== "list"}
              fallback={
                <UsernamesPage
                  tlds={setupTlds()}
                  onOpen={openSetupTldByDisplay}
                  onAdd={() => {
                    setNotice(null);
                    setSetupPage("add");
                  }}
                  onContinue={() => setSurface("manage")}
                  onSkip={() => setSurface("manage")}
                />
              }
            >
              <Show when={setupPage() === "switch" && setupSummary()}>
                {(tld) => (
                  <SwitchUsernameTldPage
                    name={tld().name}
                    own={setupMappedOverrides().own}
                    onBack={() => setSetupPage("list")}
                    onOther={() => setSetupPage("list")}
                    onContinue={() => setSetupPage("tld")}
                  />
                )}
              </Show>
              <Show
                when={
                  setupPage() === "tld" && setupSummary()
                    ? { tld: setupSummary()!, key: setupToggleKey() }
                    : undefined
                }
                keyed
              >
                {(entry) => (
                  <UsernameTldPage
                    name={entry.tld.name}
                    claims={entry.tld.claims}
                    price={setupPriceRange(
                      setupPriceDraft()?.tld === entry.tld.wireTld ? setupPriceDraft()!.prices : setupPrices(),
                    )}
                    reserved={setupMappedOverrides().reserved.length + 1}
                    onBack={() => setSetupPage("list")}
                    onClaims={(on) => void handleClaimsToggle(entry.tld, on, "setup")}
                    onPrice={() => {
                      const policy = setupPolicy();
                      if (policy) {
                        setSetupPriceDraft({
                          tld: entry.tld.wireTld,
                          revision: policyRevisionKey(policy),
                          prices: mapPolicyToLengthPrices(policy),
                          dirty: false,
                        });
                      }
                      setSetupPage("price");
                    }}
                    onReserved={() => setSetupPage("reserved")}
                    onDone={() => setSetupPage("list")}
                  />
                )}
              </Show>
              <Show when={setupPage() === "price"}>
                <UsernamePricePage
                  prices={
                    setupPriceDraft()?.tld === setupWireTld() ? setupPriceDraft()!.prices : setupPrices()
                  }
                  onBack={() => setSetupPage("tld")}
                  onOpen={(index) => {
                    setSetupEditingLength(index);
                    setSetupPage("length");
                  }}
                  onSave={() => {
                    const policy = setupPolicy();
                    const draft = setupPriceDraft();
                    if (!policy) return;
                    const currentRev = policyRevisionKey(policy);
                    if (!draft || draft.tld !== setupWireTld() || !draft.dirty) {
                      setSetupPage("tld");
                      return;
                    }
                    if (draft.revision !== currentRev) {
                      setSetupPriceDraft({
                        tld: setupWireTld(),
                        revision: currentRev,
                        prices: mapPolicyToLengthPrices(policy),
                        dirty: false,
                      });
                      setNotice("Prices changed. Review the latest prices before saving.");
                      return;
                    }
                    const changes = buildC2PricingChanges(policy, draft.prices);
                    if (Object.keys(changes).length === 0) {
                      setSetupPage("tld");
                      return;
                    }
                    void startWrite(
                      setupWireTld(),
                      "setup",
                      "Save prices",
                      `Update prices for .${setupSummary()?.name ?? setupWireTld()}.`,
                      changes,
                    );
                  }}
                />
              </Show>
              <Show when={setupPage() === "length"}>
                <UsernameLengthPage
                  length={setupEditingLength()}
                  price={
                    (setupPriceDraft()?.tld === setupWireTld()
                      ? setupPriceDraft()!.prices
                      : setupPrices())[setupEditingLength()] ?? { first: "0" }
                  }
                  onBack={() => setSetupPage("price")}
                  onDone={(nextPrice) => {
                    const policy = setupPolicy();
                    const current = setupPriceDraft();
                    const basePrices =
                      current && current.tld === setupWireTld() ? current.prices : setupPrices();
                    const baseRev =
                      current && current.tld === setupWireTld()
                        ? current.revision
                        : policyRevisionKey(policy);
                    setSetupPriceDraft({
                      tld: setupWireTld(),
                      revision: baseRev,
                      prices: basePrices.map((one, idx) =>
                        idx === setupEditingLength() ? nextPrice : one,
                      ),
                      dirty: true,
                    });
                    setSetupPage("price");
                  }}
                />
              </Show>
              <Show when={setupPage() === "reserved" && setupSummary()}>
                {(tld) => (
                  <UsernameReservedPage
                    tld={tld().name}
                    own={setupMappedOverrides().own}
                    names={setupMappedOverrides().reserved}
                    onBack={() => setSetupPage("tld")}
                    onDone={() => setSetupPage("tld")}
                    onChange={(nextNames) => {
                      const overrides = setupOverrides();
                      if (!overrides) return;
                      const changes = buildC2ReservedChanges(overrides, nextNames);
                      if (Object.keys(changes).length > 0) {
                        void startWrite(
                          tld().wireTld,
                          "setup",
                          "Save reserved names",
                          `Update reserved names on .${tld().name}.`,
                          changes,
                        );
                      }
                    }}
                  />
                )}
              </Show>
              <Show when={setupPage() === "add"}>
                <AddUsernameTldPage
                  value={setupAddedTld()}
                  onInput={setSetupAddedTld}
                  onBack={() => {
                    setNotice(null);
                    setSetupPage("list");
                  }}
                  onContinue={() => void continueAddTld()}
                />
              </Show>
              <Show when={setupPage() === "connect"}>
                <ConnectUsernameTldPage
                  name={setupConnectName()}
                  records={setupConnectRecords() ? mapOperatorRecordsToSetup(setupConnectRecords()!) : []}
                  onBack={() => setSetupPage(setupConnectFrom())}
                  onCheck={() => {
                    void refreshAll();
                    setSetupPage("list");
                  }}
                />
              </Show>
            </Show>
          }
        >
          <ManagementShell
            communityId="harbor-collective"
            communityName="Harbor Collective"
            groups={GROUPS}
            active={USERNAMES}
            title={managePage() === "list" ? undefined : MANAGE_TITLES[managePage()] ?? `.${manageSummary()?.name ?? manageWireTld()}`}
            onSection={() => setManagePage("list")}
            onBack={manageBack}
            onExit={() => setManagePage("list")}
          >
            <Show when={manageTlds().length > 0} fallback={<NoTld onAdd={() => setSurface("setup")} />}>
              <Show when={managePage() === "list"}>
                <TldList
                  tlds={manageTlds()}
                  onOpen={openManageTldByDisplay}
                  onAdd={() => {
                    setSurface("setup");
                    setSetupPage("add");
                  }}
                />
              </Show>
              <Show when={managePage() === "tld" && manageSummary()}>
                {(tld) => (
                  <TldPage
                    tld={tld()}
                    price={priceRange(managePrices())}
                    premium={manageMappedOverrides().premiums.length}
                    reserved={manageMappedOverrides().reserved.length + 1}
                    onClaims={(on) => void handleClaimsToggle(tld(), on, "manage")}
                    onPrice={() => {
                      setManagePriceBaselineRev(policyRevisionKey(managePolicy()));
                      setManagePage("price");
                    }}
                    onPremium={() => setManagePage("premium")}
                    onReserved={() => setManagePage("reserved")}
                    onGift={() => setManagePage("gift")}
                    onRecords={() => setManagePage("records")}
                  />
                )}
              </Show>
              <Show
                when={
                  managePage() === "price" && managePolicy()
                    ? { policy: managePolicy()!, rev: policyRevisionKey(managePolicy()) }
                    : undefined
                }
                keyed
              >
                {(entry) => (
                  <PricePage
                    prices={mapPolicyToLengthPrices(entry.policy)}
                    percents={{ discount: "0", royalty: formatRoyaltyPercent(entry.policy.royaltyBps) }}
                    forceMobile={viewport() === "mobile"}
                    onSave={(nextPrices: LengthPrices, nextPercents) => {
                      const latest = managePolicy();
                      if (!latest) return;
                      const latestRev = policyRevisionKey(latest);
                      if (
                        managePriceBaselineRev() &&
                        managePriceBaselineRev() !== latestRev &&
                        entry.rev !== latestRev
                      ) {
                        setManagePriceBaselineRev(latestRev);
                        setNotice("Prices changed. Review the latest prices before saving.");
                        return;
                      }
                      const changes = buildC2PricingChanges(latest, nextPrices as readonly PreviewNamePrice[], nextPercents.royalty);
                      if (Object.keys(changes).length === 0) {
                        setManagePage("tld");
                        return;
                      }
                      void startWrite(
                        manageWireTld(),
                        "manage",
                        "Save prices",
                        `Update prices for .${manageSummary()?.name ?? manageWireTld()}.`,
                        changes,
                      );
                    }}
                  />
                )}
              </Show>
              <Show when={managePage() === "premium" && manageSummary()}>
                {(tld) => (
                  <PremiumNamesPage
                    tld={tld().name}
                    names={manageMappedOverrides().premiums}
                    forceMobile={viewport() === "mobile"}
                    onSave={(nextNames: readonly PremiumName[]) => {
                      const overrides = manageOverrides();
                      if (!overrides) return;
                      const changes = buildC2PremiumChanges(overrides, nextNames);
                      if (changes.premiums && changes.premiums.length > 0) {
                        void startWrite(
                          tld().wireTld,
                          "manage",
                          "Save premium names",
                          `Update premium names on .${tld().name}.`,
                          changes,
                        );
                      } else {
                        setManagePage("tld");
                      }
                    }}
                  />
                )}
              </Show>
              <Show when={managePage() === "reserved" && manageSummary()}>
                {(tld) => (
                  <ReservedNamesPage
                    tld={tld().name}
                    own={manageMappedOverrides().own}
                    names={manageMappedOverrides().reserved}
                    onChange={(nextNames) => {
                      const overrides = manageOverrides();
                      if (!overrides) return;
                      const changes = buildC2ReservedChanges(overrides, nextNames);
                      if (Object.keys(changes).length > 0) {
                        void startWrite(
                          tld().wireTld,
                          "manage",
                          "Save reserved names",
                          `Update reserved names on .${tld().name}.`,
                          changes,
                        );
                      }
                    }}
                  />
                )}
              </Show>
              <Show when={managePage() === "gift" && manageSummary()}>
                {(tld) => (
                  <GiftNamePage
                    tld={tld().name}
                    find={findRecipient}
                    after={(label) => quoteGiftRenewalUsdm(label, managePolicy(), manageOverrides())}
                    onGift={(label, to) => {
                      void startWrite(
                        tld().wireTld,
                        "manage",
                        "Gift name",
                        `Gift ${label}.${tld().name}.`,
                        buildC2GiftChanges(label, to),
                      );
                    }}
                  />
                )}
              </Show>
              <Show when={managePage() === "records" && manageRecords()}>
                {(rec) => (
                  <RecordsPage
                    records={mapOperatorRecordsToManage(rec())}
                    onCheck={() => void refreshTldDetail(manageWireTld())}
                  />
                )}
              </Show>
            </Show>
          </ManagementShell>
        </Show>
      </div>
        }
      >
        <div class="flex flex-1 items-start justify-center p-6">
          <iframe
            title="Mobile preview"
            src={`/?embed=1&view=${surface()}&rev=${embedNonce()}`}
            class="box-content h-[844px] w-[390px] rounded-3xl border border-border bg-background shadow-2xl"
          />
        </div>
      </Show>

      <Modal
        open={sheet() !== null}
        onOpenChange={(open) => {
          if (!open) {
            const current = sheet();
            if (current && (current.response.status === "complete" || current.response.status === "noop")) {
              finishSheet();
            } else {
              cancelSheet();
            }
          }
        }}
      >
        <ModalContent mobileSide="bottom" class="flex w-full max-w-[440px] flex-col gap-4 p-6 max-md:max-w-none">
          <Show when={sheet()}>
            {(current) => {
              const total = () => current().response.effects?.length ?? 0;
              const completed = () => current().response.completed ?? 0;
              const isDone = () => current().response.status === "complete" || current().response.status === "noop";
              const isReady = () => current().response.status === "ready" && Boolean(current().response.call);
              const giftTerms = () => formatGiftLockedTerms(current().response);
              return (
                <>
                  <ModalTitle class="text-xl font-semibold">
                    {isDone() ? (current().response.status === "noop" ? "No changes" : "Saved") : current().title}
                  </ModalTitle>
                  <p class="text-sm text-muted-foreground">{current().summary}</p>
                  <Show when={giftTerms()}>
                    {(terms) => <p class="text-sm text-muted-foreground">{terms()}</p>}
                  </Show>
                  <Show when={isReady() && total() > 1}>
                    <p class="text-sm text-muted-foreground">{`${completed() + 1} of ${total()}`}</p>
                  </Show>
                  <Show when={current().response.error || current().executionError}>
                    {(err) => (
                      <p role="alert" class="text-sm text-destructive-text">
                        {current().executionError ?? (err() === "protected_entrance" ? "Your community address can’t be changed." : "Couldn’t save.")}
                      </p>
                    )}
                  </Show>
                  <details class="rounded-lg border border-border-soft px-3 py-2 text-xs text-muted-foreground">
                    <summary class="cursor-pointer select-none font-medium text-foreground">Details</summary>
                    <div class="mt-2 flex flex-col gap-2 font-mono text-[11px] break-all">
                      <div>status: {current().response.status ?? "error"} ({current().httpStatus})</div>
                      <Show when={current().response.error}>{(err) => <div>error: {err()}</div>}</Show>
                      <Show when={current().response.call}>
                        {(call) => (
                          <>
                            <div>method: {call().method}</div>
                            <div>chain: {call().chainId}</div>
                            <div>from: {call().from}</div>
                            <div>to: {call().to}</div>
                            <div class="max-h-20 overflow-y-auto">data: {call().data}</div>
                          </>
                        )}
                      </Show>
                      <Show when={current().txHistory.length > 0}>
                        <For each={current().txHistory}>
                          {(tx) => <div>tx: {tx.method} #{tx.blockNumber} {tx.hash}</div>}
                        </For>
                      </Show>
                    </div>
                  </details>
                  <div class="flex flex-col gap-2 pt-1 sm:flex-row sm:justify-end">
                    <Show
                      when={isDone()}
                      fallback={
                        <>
                          <Button variant="outline" onClick={cancelSheet}>Cancel</Button>
                          <Show when={isReady()}>
                            <Button disabled={current().busy} onClick={() => void confirmCurrentStep()}>
                              {current().busy ? "Confirming…" : "Confirm"}
                            </Button>
                          </Show>
                        </>
                      }
                    >
                      <Button onClick={finishSheet}>Done</Button>
                    </Show>
                  </div>
                </>
              );
            }}
          </Show>
        </ModalContent>
      </Modal>
    </div>
  );
}

const mount = document.getElementById("app");
if (mount) {
  render(() => <PreviewApp />, mount);
}
