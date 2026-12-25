import { createSignal, Show } from "solid-js";
import { ApprovalPage, CodePage, ConnectWalletPage, NamePage } from "../setup/setup-pages.tsx";
import { SetupNav, type RailStep } from "../setup/setup-shell.tsx";
import { SettingsGroup, SettingsPage, SettingsRow } from "../setup/settings-page.tsx";
import { StatusPage, WaitPage } from "../setup/setup-states.tsx";
import { activateTerms, publishTerms } from "../setup/setup-story-fixtures.ts";
import { botName } from "../setup/settings-values.ts";
import { DomainPreview, domainDraft } from "./domains.tsx";
import { LaunchTelegram, WindowPreview } from "./launch.tsx";
import { defaults, example, EditPrices, Pricing, Renewal, ReviewPrices } from "./pricing.tsx";
import { bot, BotPreview, KeyPreview } from "./service-pages.tsx";
import { ReserveName, UsernameChoice, VerifyUsernames } from "./usernames.tsx";
import { isDomain, type Screen } from "./screens.ts";

const steps: RailStep[] = ["name", "storage", "addresses", "usernames", "speech", "telegram", "approve"];
const destination: Partial<Record<RailStep, Screen>> = {
  name: "name",
  storage: "storage",
  addresses: "domains",
  usernames: "usernames",
  speech: "speech",
  telegram: "telegram",
  approve: "connect-wallet",
};

// Storybook only. All state belongs to one preview. No runner, wallet or provider sessions.
export function CommunityPreview(props: { start: Screen }) {
  const initial = props.start;
  const [screen, setScreen] = createSignal(initial);
  function go(key: Screen) {
    setScreen(key);
    window.scrollTo(0, 0);
  }
  const [name, setName] = createSignal(initial === "name-empty" ? "" : "Harbor Lights");
  const [empty, setEmpty] = createSignal(initial === "name-empty");
  const d = domainDraft(initial);
  const home = () => d.addresses().find((a) => a.kind === d.home())?.name ?? "";
  const hns = () => d.addresses().find((a) => a.kind === "hns");
  const [ending, setEnding] = createSignal(".lights");
  const [skipNames, setSkipNames] = createSignal(false);
  const [skipBot, setSkipBot] = createSignal(initial === "review-telegram-skipped");
  const [bands, setBands] = createSignal(
    initial === "review-paid-usernames" || initial === "edit-first-year-prices" ? example : defaults,
  );
  const [draft, setDraft] = createSignal(
    initial === "invalid-length-price"
      ? [example[0], { ...example[1], end: "12" }, { ...example[0], end: "63" }]
      : bands(),
  );
  const [renewal, setRenewal] = createSignal("$0.10");
  const [reserved, setReserved] = createSignal("");
  const pricing = () => go("username-pricing");
  const edit = () => go("edit-first-year-prices");
  const usernames = () => go("usernames");
  const speech = () => go("speech");
  const telegram = () => go("telegram");
  const wallet = () => go("connect-wallet");
  const community = () => [
    { label: "Community", value: name() },
    { label: "Home address", value: home() },
  ];

  function render(key: Screen) {
    if (isDomain(key)) return <DomainPreview screen={key} draft={d} go={go} />;
    switch (key) {
      case "code":
      case "code-wrong":
      case "code-locked":
      case "code-expired": {
        const [value, input] = createSignal("8492 3104");
        return (
          <CodePage
            value={value()}
            onInput={input}
            onContinue={() => go("name")}
            error={
              key === "code-wrong"
                ? "wrong"
                : key === "code-locked"
                  ? "locked"
                  : key === "code-expired"
                    ? "expired"
                    : undefined
            }
          />
        );
      }
      case "name":
      case "name-empty":
        return (
          <NamePage
            value={name()}
            error={empty() ? "empty" : undefined}
            onInput={(v) => {
              setName(v);
              setEmpty(false);
            }}
            onContinue={() => (name().trim() ? go("storage") : setEmpty(true))}
          />
        );
      case "usernames":
      case "usernames-need-handshake":
        return (
          <UsernameChoice
            available={hns() ? "." + d.tld() : undefined}
            ending={ending()}
            back={() => go("domains")}
            add={() => go("handshake-home")}
            skip={() => {
              setSkipNames(true);
              speech();
            }}
            next={(value) => {
              setEnding(value);
              setSkipNames(false);
              go(value === "." + d.tld() ? "username-pricing" : "verify-usernames");
            }}
          />
        );
      case "verify-usernames":
      case "usernames-proof-mismatch":
      case "usernames-awaiting-approval":
        return <VerifyUsernames state={key} ending={ending()} back={usernames} next={pricing} />;
      case "username-pricing":
        return (
          <Pricing
            bands={bands()}
            ending={ending()}
            renewal={renewal()}
            reserved={reserved()}
            back={usernames}
            edit={() => {
              setDraft(bands());
              edit();
            }}
            renew={() => go("edit-renewal")}
            reserve={() => go("reserve-usernames")}
            next={speech}
          />
        );
      case "edit-first-year-prices":
      case "invalid-length-price":
        return (
          <EditPrices
            bands={draft()}
            back={pricing}
            review={(rows) => {
              setDraft(rows);
              if (rows.some((b) => b.offer === "Fixed price")) go("review-paid-usernames");
              else {
                setBands(rows);
                pricing();
              }
            }}
          />
        );
      case "review-paid-usernames":
        return (
          <ReviewPrices
            bands={draft()}
            ending={ending()}
            renewal={renewal()}
            edit={edit}
            save={() => {
              setBands(draft());
              pricing();
            }}
          />
        );
      case "edit-renewal":
        return (
          <Renewal
            price={renewal()}
            back={pricing}
            save={(v) => {
              setRenewal(v);
              pricing();
            }}
          />
        );
      case "reserve-usernames":
        return (
          <ReserveName
            ending={ending()}
            back={pricing}
            reserve={(v) => {
              setReserved(v);
              pricing();
            }}
          />
        );
      case "storage":
      case "key-rejected":
      case "storage-not-checked":
      case "storage-saved-not-checked":
      case "speech":
      case "speech-key-rejected":
      case "speech-key-missing-permissions":
      case "speech-key-no-credits":
      case "speech-not-checked":
      case "speech-save-unconfirmed":
      case "speech-key-revoked":
      case "speech-saved-not-checked":
        return <KeyPreview screen={key} go={go} back={skipNames() ? usernames : pricing} />;
      case "telegram":
      case "telegram-token-rejected":
      case "telegram-not-reached":
      case "telegram-save-unconfirmed":
        return (
          <LaunchTelegram
            state={key}
            back={speech}
            finish={(skip) => {
              setSkipBot(skip);
              wallet();
            }}
          />
        );
      case "connect-wallet":
        return (
          <ConnectWalletPage
            onBack={telegram}
            onConnect={() => go(skipBot() ? "review-telegram-skipped" : "register")}
          />
        );
      case "moss-window":
        return <WindowPreview cancel={wallet} />;
      case "register":
      case "review-telegram-skipped":
      case "approval-not-finished":
      case "popup-blocked":
      case "wrong-wallet":
        return (
          <ApprovalPage
            kind="register"
            onBack={wallet}
            error={
              key === "approval-not-finished"
                ? "not-finished"
                : key === "popup-blocked" || key === "wrong-wallet"
                  ? key
                  : undefined
            }
            rows={[
              ...community(),
              ...(key === "wrong-wallet"
                ? [{ label: "Wallet", value: "0x4C82…7B31" }]
                : [
                    {
                      label: "Usernames",
                      value: skipNames() ? "Skipped" : "name" + ending() + " · Pending approval",
                    },
                    { label: "Telegram", value: skipBot() ? "Skipped" : bot + " · Connects at launch" },
                  ]),
            ]}
            onApprove={() => go(hns()?.confirmed === false ? "confirm-home" : "install-preparing")}
          />
        );
      case "install-preparing":
        return <WaitPage kind="preparing" />;
      case "install-approve":
        return (
          <ApprovalPage
            kind="install"
            rows={[...community(), { label: "Server", value: "This server" }]}
            onApprove={() => go("installing")}
          />
        );
      case "installing":
        return (
          <WaitPage
            kind={key}
            elapsed="1:42"
            progress={{
              steps: [
                "Setting up the app",
                "Starting it",
                "Catching up with the network",
                "Opening " + home(),
              ],
              current: 2,
            }}
          />
        );
      case "registering":
        return (
          <WaitPage
            kind={key}
            elapsed="3:10"
            progress={{
              steps: [
                "Checking " + home(),
                "Recording your community",
                "Waiting for the network to confirm",
                "Topping up network fees",
              ],
              current: 2,
            }}
          />
        );
      case "publish-approve":
      case "publish-approval-expired":
        return (
          <ApprovalPage
            kind="publish"
            rows={[{ label: "Publisher", value: "This server" }]}
            terms={publishTerms}
            error={key === "publish-approval-expired" ? "expired" : undefined}
            onApprove={() => go("activating")}
          />
        );
      // A separate installation with optional activities enabled has four approvals.
      case "activate-approve":
        return <ApprovalPage kind="activate" total={4} rows={community()} terms={activateTerms} onApprove={() => go("live")} />;
      case "activating":
        return (
          <WaitPage
            kind={key}
            elapsed="0:48"
            progress={{
              steps: ["Saving your approval", "Restarting your community", "Checking publishing works"],
              current: 1,
            }}
          />
        );
      case "live":
        return (
          <StatusPage
            kind="live"
            domain={home() + " · songs.example.com"}
            href="#preview"
            onSettings={() => go("settings")}
          />
        );
      case "settings":
      case "settings-telegram-skipped":
        return (
          <SettingsPage onBack={() => go("live")}>
            <SettingsGroup label="Connections">
              <SettingsRow
                name="Telegram"
                onOpen={() => go(key === "settings" ? "telegram-bot" : "connect-telegram")}
                value={{ text: key === "settings" ? botName(bot) : "Not connected" }}
              />
            </SettingsGroup>
          </SettingsPage>
        );
      case "telegram-bot":
      case "connect-telegram":
      case "telegram-not-confirmed":
      case "telegram-reply-lost":
      case "telegram-refused":
      case "telegram-disconnect-error":
      case "telegram-cleanup-pending":
        return <BotPreview screen={key} go={go} />;
      case "resuming":
        return <WaitPage kind={key} />;
      case "stopped":
      case "connection-lost":
      case "session-ended":
      case "cant-continue":
      case "transaction-failed":
        return <StatusPage kind={key} onAction={() => go("resuming")} />;
      default:
        return key satisfies never;
    }
  }
  return (
    <SetupNav
      value={{
        steps,
        labels: { addresses: "Domains" },
        revisit: (step) => {
          const target = destination[step];
          if (target) go(target);
        },
      }}
    >
      <div class="community-preview">
        <Show when={screen()} keyed>
          {render}
        </Show>
      </div>
    </SetupNav>
  );
}
