// Isolated local preview entrypoint connecting ManageNames (#821) and UsernamesSetup (#880)
// to real C1a, C1b, and C2 HTTP handlers on a local disposable Anvil V5 stack.
import { render } from "@solidjs/web";
import { For, Show, createEffect, createMemo, createSignal } from "solid-js";
import {
  buildC2EntranceProbeChanges,
  buildC2GiftChanges,
  buildC2PremiumChanges,
  buildC2PricingChanges,
  buildC2ReservedChanges,
  buildC2ReviewPin,
  buildC2SalesToggleChanges,
  formatRoyaltyPercent,
  mapGiftRecipientResponse,
  mapOperatorRecordsToManage,
  mapOperatorRecordsToSetup,
  mapOperatorTldToManage,
  mapOperatorTldToSetup,
  mapOverridesToManage,
  mapPolicyToLengthPrices,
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
  chainId: number;
  registry: string;
  communityId: string;
  operator: string;
  entranceLabel: string;
  sampleMember: { handle: string; wallet: string };
  extraTestWallet: string;
  lightsHsdMode: "wrong" | "missing" | "unknown" | "ok";
}

interface PendingTxModal {
  tld: string;
  surface: Surface;
  title: string;
  httpStatus: number;
  response: OperatorWritePreviewResponseJson;
  txHistory: Array<{ method: string; hash: string; blockNumber: string }>;
  busy: boolean;
  executionError?: string;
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
  const [surface, setSurface] = createSignal<Surface>("manage");
  const [viewport, setViewport] = createSignal<ViewportMode>("desktop");
  const [info, setInfo] = createSignal<PreviewInfo | null>(null);
  const [rawTlds, setRawTlds] = createSignal<readonly OperatorTldSummaryJson[]>([]);
  const [recordsByTld, setRecordsByTld] = createSignal<Record<string, OperatorTldRecordsJson>>({});
  const [policyByTld, setPolicyByTld] = createSignal<Record<string, OperatorPolicyJson>>({});
  const [overridesByTld, setOverridesByTld] = createSignal<Record<string, OperatorOverridesJson>>({});
  const [loading, setLoading] = createSignal(true);
  const [banner, setBanner] = createSignal<string | null>(null);

  // Manage navigation
  const [managePage, setManagePage] = createSignal<ManagePage>("list");
  const [openWireTld, setOpenWireTld] = createSignal("harbor");

  // Setup navigation
  const [setupPage, setSetupPage] = createSignal<SetupPage>("list");
  const [setupDraftPrices, setSetupDraftPrices] = createSignal<readonly SetupNamePrice[]>([]);
  const [setupEditingLength, setSetupEditingLength] = createSignal(0);
  const [setupAddedTld, setSetupAddedTld] = createSignal("");

  // Live gift lookup cache
  const [lookupCache, setLookupCache] = createSignal<
    Record<string, Recipient | "checking" | "unavailable" | null>
  >({});

  // C2 unsigned transaction preview / execution modal
  const [txModal, setTxModal] = createSignal<PendingTxModal | null>(null);

  const manageTlds = createMemo<readonly PreviewUsernameTld[]>(() =>
    rawTlds().map((item) => mapOperatorTldToManage(item)),
  );
  const setupTlds = createMemo(() => rawTlds().map((item) => mapOperatorTldToSetup(item)));

  const activeSummary = createMemo(() =>
    manageTlds().find((t) => t.wireTld === openWireTld()) ?? manageTlds()[0],
  );
  const activePolicy = createMemo(() => policyByTld()[openWireTld()]);
  const activeOverrides = createMemo(() => overridesByTld()[openWireTld()]);
  const activeRecords = createMemo(() => recordsByTld()[openWireTld()]);

  const activePrices = createMemo<LengthPrices>(() => {
    const policy = activePolicy();
    return policy ? mapPolicyToLengthPrices(policy) : [];
  });
  const activeMappedOverrides = createMemo(() => {
    const overrides = activeOverrides();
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
    }
    if (overridesRes.status === 200) {
      setOverridesByTld((prev) => ({ ...prev, [wireTld]: overridesRes.data }));
    }
  }

  async function refreshAll() {
    setLoading(true);
    setBanner(null);
    try {
      const [infoRes, tldsRes] = await Promise.all([
        fetchJson<PreviewInfo>("/api/preview/info"),
        fetchJson<{ tlds: OperatorTldSummaryJson[] }>("/api/pirate-names/operator/tlds"),
      ]);
      if (infoRes.status === 200) setInfo(infoRes.data);
      if (tldsRes.status === 200) {
        setRawTlds(tldsRes.data.tlds);
        await Promise.all(tldsRes.data.tlds.map((item) => refreshTldDetail(item.tld)));
      }
    } catch (error) {
      setBanner(error instanceof Error ? error.message : "Failed to load local preview state");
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

  async function startC2Write(wireTld: string, writeSurface: Surface, title: string, changes: C2WriteChanges) {
    const policy = policyByTld()[wireTld];
    if (!policy) {
      setBanner("Policy snapshot unavailable; refresh first.");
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
      setTxModal({
        tld: wireTld,
        surface: writeSurface,
        title,
        httpStatus: status,
        response: data,
        txHistory: [],
        busy: false,
      });
    } catch (error) {
      setBanner(error instanceof Error ? error.message : "Failed to preview write");
    }
  }

  async function executeCurrentStep() {
    const current = txModal();
    if (!current || !current.response.call || !current.response.planId || current.busy) return;
    setTxModal({ ...current, busy: true, executionError: undefined });
    try {
      const signRes = await fetchJson<{
        transactionHash?: string;
        blockNumber?: string;
        method?: string;
        error?: string;
      }>("/api/preview/sign", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ tld: current.tld, call: current.response.call }),
      });
      if (signRes.status !== 200 || !signRes.data.transactionHash) {
        setTxModal({
          ...current,
          busy: false,
          executionError: signRes.data.error ?? `Local sign failed (${signRes.status})`,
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
          blockNumber: signRes.data.blockNumber ?? "?",
        },
      ];
      setTxModal({
        ...current,
        httpStatus: resumeRes.status,
        response: resumeRes.data,
        txHistory: nextHistory,
        busy: false,
      });
      await refreshAll();
    } catch (error) {
      setTxModal({
        ...current,
        busy: false,
        executionError: error instanceof Error ? error.message : "Execution failed",
      });
    }
  }

  async function changeLightsMode(mode: PreviewInfo["lightsHsdMode"]) {
    await fetch("/api/preview/hsd-mode", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ mode }),
    });
    await refreshAll();
  }

  const openManageTldByDisplay = (displayName: string) => {
    const match = manageTlds().find((t) => t.name === displayName);
    if (!match) return;
    setOpenWireTld(match.wireTld);
    setManagePage("tld");
  };

  const openSetupTldByDisplay = (displayName: string) => {
    const match = manageTlds().find((t) => t.name === displayName);
    if (!match) return;
    setOpenWireTld(match.wireTld);
    setSetupDraftPrices(mapPolicyToLengthPrices(policyByTld()[match.wireTld]!));
    setSetupPage(match.needsSwitch ? "switch" : "tld");
  };

  const manageBack = () => setManagePage((now) => (now === "tld" || now === "list" ? "list" : "tld"));

  return (
    <div class="flex min-h-dvh flex-col bg-background text-foreground">
      <header class="sticky top-0 z-40 flex flex-wrap items-center justify-between gap-3 border-b border-border bg-card/95 px-4 py-2.5 text-sm backdrop-blur">
        <div class="flex flex-wrap items-center gap-2">
          <span class="font-semibold">Local Member Names Preview</span>
          <div class="flex items-center rounded-lg border border-border p-0.5">
            <button
              type="button"
              class={cn(
                "rounded-md px-2.5 py-1 text-xs font-medium",
                surface() === "manage" ? "bg-primary text-primary-foreground" : "text-muted-foreground hover:text-foreground",
              )}
              onClick={() => setSurface("manage")}
            >
              Manage (#821)
            </button>
            <button
              type="button"
              class={cn(
                "rounded-md px-2.5 py-1 text-xs font-medium",
                surface() === "setup" ? "bg-primary text-primary-foreground" : "text-muted-foreground hover:text-foreground",
              )}
              onClick={() => setSurface("setup")}
            >
              Setup (#880)
            </button>
          </div>
          <div class="flex items-center rounded-lg border border-border p-0.5">
            <button
              type="button"
              class={cn(
                "rounded-md px-2.5 py-1 text-xs font-medium",
                viewport() === "desktop" ? "bg-muted text-foreground" : "text-muted-foreground hover:text-foreground",
              )}
              onClick={() => setViewport("desktop")}
            >
              Desktop
            </button>
            <button
              type="button"
              class={cn(
                "rounded-md px-2.5 py-1 text-xs font-medium",
                viewport() === "mobile" ? "bg-muted text-foreground" : "text-muted-foreground hover:text-foreground",
              )}
              onClick={() => setViewport("mobile")}
            >
              Mobile (390px)
            </button>
          </div>
        </div>
        <div class="flex flex-wrap items-center gap-2 text-xs">
          <label class="flex items-center gap-1.5 text-muted-foreground">
            <span>.lights DNS:</span>
            <select
              aria-label=".lights Handshake record simulation"
              class="rounded-md border border-input bg-background px-2 py-1 text-xs text-foreground"
              value={info()?.lightsHsdMode ?? "wrong"}
              onChange={(e) => void changeLightsMode(e.currentTarget.value as PreviewInfo["lightsHsdMode"])}
            >
              <option value="wrong">Wrong + Switch</option>
              <option value="missing">Missing</option>
              <option value="unknown">Unreachable</option>
              <option value="ok">Valid</option>
            </select>
          </label>
          <Button
            size="sm"
            variant="outline"
            onClick={() =>
              void startC2Write(
                openWireTld(),
                surface(),
                `Entrance guard check (club.${openWireTld()})`,
                buildC2EntranceProbeChanges(info()?.entranceLabel ?? "club"),
              )
            }
          >
            Test club.{openWireTld()} guard
          </Button>
          <Button size="sm" variant="ghost" onClick={() => void refreshAll()}>
            {loading() ? "Refreshing…" : "Refresh"}
          </Button>
        </div>
      </header>

      <Show when={info()}>
        {(meta) => (
          <div class="flex flex-wrap items-center justify-between gap-2 border-b border-border-soft bg-muted/30 px-4 py-1.5 text-xs text-muted-foreground">
            <span>
              Anvil chain {meta().chainId} · operator <code class="font-mono">{meta().operator.slice(0, 10)}…</code>
            </span>
            <span>
              Seeded member handle: <code class="font-mono">{meta().sampleMember.handle}</code> (
              <code class="font-mono">{meta().sampleMember.wallet}</code>)
            </span>
          </div>
        )}
      </Show>

      <Show when={banner()}>
        {(msg) => (
          <div role="alert" class="border-b border-destructive/40 bg-destructive/10 px-4 py-2 text-sm text-destructive-text">
            {msg()}
          </div>
        )}
      </Show>

      <div
        class={cn(
          "flex-1",
          viewport() === "mobile" && "mx-auto my-6 w-[390px] overflow-hidden rounded-3xl border border-border shadow-2xl",
        )}
      >
        <Show
          when={surface() === "manage"}
          fallback={
            <Show
              when={setupPage() !== "list"}
              fallback={
                <UsernamesPage
                  tlds={setupTlds()}
                  onOpen={openSetupTldByDisplay}
                  onAdd={() => setSetupPage("add")}
                  onContinue={() => setSurface("manage")}
                  onSkip={() => setSurface("manage")}
                />
              }
            >
              <Show when={setupPage() === "switch" && activeSummary()}>
                {(tld) => (
                  <SwitchUsernameTldPage
                    name={tld().name}
                    own={activeMappedOverrides().own}
                    onBack={() => setSetupPage("list")}
                    onOther={() => setSetupPage("list")}
                    onContinue={() => setSetupPage("tld")}
                  />
                )}
              </Show>
              <Show when={setupPage() === "tld" && activeSummary()}>
                {(tld) => (
                  <UsernameTldPage
                    name={tld().name}
                    claims={tld().claims}
                    price={setupPriceRange(setupDraftPrices().length ? setupDraftPrices() : activePrices())}
                    reserved={activeMappedOverrides().reserved.length + 1}
                    onBack={() => setSetupPage("list")}
                    onClaims={(on) =>
                      void startC2Write(tld().wireTld, "setup", `Set sales ${on ? "on" : "off"} (.${tld().name})`, buildC2SalesToggleChanges(on))
                    }
                    onPrice={() => {
                      setSetupDraftPrices(activePrices());
                      setSetupPage("price");
                    }}
                    onReserved={() => setSetupPage("reserved")}
                    onDone={() => setSetupPage("list")}
                  />
                )}
              </Show>
              <Show when={setupPage() === "price"}>
                <UsernamePricePage
                  prices={setupDraftPrices()}
                  onBack={() => setSetupPage("tld")}
                  onOpen={(index) => {
                    setSetupEditingLength(index);
                    setSetupPage("length");
                  }}
                  onSave={() => {
                    const policy = activePolicy();
                    if (!policy) return;
                    void startC2Write(
                      openWireTld(),
                      "setup",
                      `Save length prices (.${openWireTld()})`,
                      buildC2PricingChanges(policy, setupDraftPrices()),
                    );
                  }}
                />
              </Show>
              <Show when={setupPage() === "length"}>
                <UsernameLengthPage
                  length={setupEditingLength()}
                  price={setupDraftPrices()[setupEditingLength()] ?? { first: "0" }}
                  onBack={() => setSetupPage("price")}
                  onDone={(nextPrice) => {
                    setSetupDraftPrices((list) =>
                      list.map((one, idx) => (idx === setupEditingLength() ? nextPrice : one)),
                    );
                    setSetupPage("price");
                  }}
                />
              </Show>
              <Show when={setupPage() === "reserved" && activeSummary()}>
                {(tld) => (
                  <UsernameReservedPage
                    tld={tld().name}
                    own={activeMappedOverrides().own}
                    names={activeMappedOverrides().reserved}
                    onBack={() => setSetupPage("tld")}
                    onDone={() => setSetupPage("tld")}
                    onChange={(nextNames) => {
                      const overrides = activeOverrides();
                      if (!overrides) return;
                      const changes = buildC2ReservedChanges(overrides, nextNames);
                      if (Object.keys(changes).length > 0) {
                        void startC2Write(tld().wireTld, "setup", `Update reserved names (.${tld().name})`, changes);
                      }
                    }}
                  />
                )}
              </Show>
              <Show when={setupPage() === "add"}>
                <AddUsernameTldPage
                  value={setupAddedTld()}
                  onInput={setSetupAddedTld}
                  onBack={() => setSetupPage("list")}
                  onContinue={() => setSetupPage("connect")}
                />
              </Show>
              <Show when={setupPage() === "connect"}>
                <ConnectUsernameTldPage
                  name={setupAddedTld().trim().replace(/^\./u, "") || openWireTld()}
                  records={
                    activeRecords() ? mapOperatorRecordsToSetup(activeRecords()!) : []
                  }
                  onBack={() => setSetupPage("add")}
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
            title={managePage() === "list" ? undefined : MANAGE_TITLES[managePage()] ?? `.${activeSummary()?.name ?? openWireTld()}`}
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
              <Show when={managePage() === "tld" && activeSummary()}>
                {(tld) => (
                  <TldPage
                    tld={tld()}
                    price={priceRange(activePrices())}
                    premium={activeMappedOverrides().premiums.length}
                    reserved={activeMappedOverrides().reserved.length + 1}
                    onClaims={(on) =>
                      void startC2Write(tld().wireTld, "manage", `Set sales ${on ? "on" : "off"} (.${tld().name})`, buildC2SalesToggleChanges(on))
                    }
                    onPrice={() => setManagePage("price")}
                    onPremium={() => setManagePage("premium")}
                    onReserved={() => setManagePage("reserved")}
                    onGift={() => setManagePage("gift")}
                    onRecords={() => setManagePage("records")}
                  />
                )}
              </Show>
              <Show when={managePage() === "price" && activePolicy()}>
                {(policy) => (
                  <PricePage
                    prices={activePrices()}
                    percents={{ discount: "0", royalty: formatRoyaltyPercent(policy().royaltyBps) }}
                    forceMobile={viewport() === "mobile"}
                    onSave={(nextPrices: LengthPrices, nextPercents) => {
                      const changes = buildC2PricingChanges(policy(), nextPrices as readonly PreviewNamePrice[], nextPercents.royalty);
                      void startC2Write(openWireTld(), "manage", `Save pricing & royalty (.${openWireTld()})`, changes);
                    }}
                  />
                )}
              </Show>
              <Show when={managePage() === "premium" && activeSummary()}>
                {(tld) => (
                  <PremiumNamesPage
                    tld={tld().name}
                    names={activeMappedOverrides().premiums}
                    forceMobile={viewport() === "mobile"}
                    onSave={(nextNames: readonly PremiumName[]) => {
                      const overrides = activeOverrides();
                      if (!overrides) return;
                      const changes = buildC2PremiumChanges(overrides, nextNames);
                      if (changes.premiums && changes.premiums.length > 0) {
                        void startC2Write(tld().wireTld, "manage", `Save premium names (.${tld().name})`, changes);
                      } else {
                        setManagePage("tld");
                      }
                    }}
                  />
                )}
              </Show>
              <Show when={managePage() === "reserved" && activeSummary()}>
                {(tld) => (
                  <ReservedNamesPage
                    tld={tld().name}
                    own={activeMappedOverrides().own}
                    names={activeMappedOverrides().reserved}
                    onChange={(nextNames) => {
                      const overrides = activeOverrides();
                      if (!overrides) return;
                      const changes = buildC2ReservedChanges(overrides, nextNames);
                      if (Object.keys(changes).length > 0) {
                        void startC2Write(tld().wireTld, "manage", `Update reserved names (.${tld().name})`, changes);
                      }
                    }}
                  />
                )}
              </Show>
              <Show when={managePage() === "gift" && activeSummary()}>
                {(tld) => (
                  <GiftNamePage
                    tld={tld().name}
                    find={findRecipient}
                    after={(label) => {
                      const clean = label.trim().toLowerCase();
                      if (!clean) return undefined;
                      const prem = activeMappedOverrides().premiums.find((one) => one.label.toLowerCase() === clean);
                      const price = prem?.price ?? activePrices()[Math.max(0, 8 - [...clean].length)];
                      return price ? price.after ?? price.first : undefined;
                    }}
                    onGift={(label, to) => {
                      void startC2Write(tld().wireTld, "manage", `Gift ${label}.${tld().name}`, buildC2GiftChanges(label, to));
                    }}
                  />
                )}
              </Show>
              <Show when={managePage() === "records" && activeRecords()}>
                {(rec) => (
                  <RecordsPage
                    records={mapOperatorRecordsToManage(rec())}
                    onCheck={() => void refreshTldDetail(openWireTld())}
                  />
                )}
              </Show>
            </Show>
          </ManagementShell>
        </Show>
      </div>

      <Modal open={txModal() !== null} onOpenChange={(open) => { if (!open) setTxModal(null); }}>
        <ModalContent class="flex w-full max-w-[560px] flex-col gap-4 p-6">
          <Show when={txModal()}>
            {(modal) => (
              <>
                <ModalTitle class="text-lg font-semibold">{modal().title}</ModalTitle>
                <div class="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
                  <span class="rounded border border-border px-2 py-0.5 font-mono">HTTP {modal().httpStatus}</span>
                  <span class="rounded border border-border px-2 py-0.5 font-mono">
                    status: {modal().response.status ?? "error"}
                  </span>
                  <span class="rounded border border-border px-2 py-0.5 font-mono">surface: {modal().surface}</span>
                </div>

                <Show when={modal().response.error}>
                  {(err) => (
                    <div role="alert" class="rounded-lg border border-destructive/40 bg-destructive/10 p-3 text-sm text-destructive-text">
                      C2 refused write: <code class="font-mono">{err()}</code>
                      <Show when={err() === "protected_entrance"}>
                        <p class="mt-1 text-xs">
                          The community entrance (<code class="font-mono">club.{modal().tld}</code>) cannot be unblocked, reserved away, or gifted.
                        </p>
                      </Show>
                    </div>
                  )}
                </Show>

                <Show when={modal().executionError}>
                  {(err) => (
                    <div role="alert" class="rounded-lg border border-destructive/40 bg-destructive/10 p-3 text-sm text-destructive-text">
                      {err()}
                    </div>
                  )}
                </Show>

                <Show when={modal().response.call}>
                  {(call) => (
                    <div class="flex flex-col gap-2 rounded-lg border border-border bg-muted/30 p-3 text-xs">
                      <div class="flex items-center justify-between">
                        <span class="font-medium">Unsigned C2 Transaction ({call().method})</span>
                        <span class="font-mono text-muted-foreground">chain {call().chainId}</span>
                      </div>
                      <div class="grid grid-cols-[64px_1fr] gap-1 font-mono text-[11px] break-all">
                        <span class="text-muted-foreground">from</span>
                        <span>{call().from}</span>
                        <span class="text-muted-foreground">to</span>
                        <span>{call().to}</span>
                        <span class="text-muted-foreground">data</span>
                        <span class="max-h-24 overflow-y-auto">{call().data}</span>
                      </div>
                    </div>
                  )}
                </Show>

                <Show when={modal().response.effects?.length}>
                  <div class="flex flex-col gap-1 text-xs">
                    <span class="font-medium text-muted-foreground">
                      Planned effects ({modal().response.completed ?? 0}/{modal().response.effects!.length} confirmed)
                    </span>
                    <ul class="flex flex-col gap-1 font-mono text-[11px]">
                      <For each={modal().response.effects}>
                        {(effect, idx) => (
                          <li class="rounded border border-border-soft px-2 py-1">
                            #{idx() + 1} {effect.method} (policy rev {effect.policyRevision})
                          </li>
                        )}
                      </For>
                    </ul>
                  </div>
                </Show>

                <Show when={modal().txHistory.length > 0}>
                  <div class="flex flex-col gap-1 text-xs">
                    <span class="font-medium text-success">Executed on local Anvil</span>
                    <For each={modal().txHistory}>
                      {(tx) => (
                        <div class="font-mono text-[11px] text-muted-foreground break-all">
                          {tx.method} · block {tx.blockNumber} · {tx.hash}
                        </div>
                      )}
                    </For>
                  </div>
                </Show>

                <div class="flex justify-end gap-2 pt-2">
                  <Button variant="outline" onClick={() => setTxModal(null)}>
                    Close
                  </Button>
                  <Show when={modal().response.status === "ready" && modal().response.call}>
                    <Button disabled={modal().busy} onClick={() => void executeCurrentStep()}>
                      {modal().busy ? "Signing & confirming…" : "Sign & execute on local Anvil"}
                    </Button>
                  </Show>
                </div>
              </>
            )}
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
