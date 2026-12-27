// The owner's Management pages: moderation, rewards, and the setup
// wizard's choices kept editable.
import type { JSX } from "@solidjs/web";
import { createSignal, Match, Show, Switch } from "solid-js";
import {
  DanceAlreadyReviewed,
  DanceQueue,
  DanceVerdict,
  type DanceQueueProps,
  type QueuedDance,
} from "./dance-queue.tsx";
import type { CommunitySettings, CommunitySettingsActions, ConnectionId } from "./community-settings.ts";
import { ManagementShell, type ManagementGroup, type ManagementSection } from "./management-shell.tsx";
import type { OwnerProviders } from "./provider-access.ts";
import { onProviderRevoked, providerLabel } from "./provider-flow.ts";
import { ProviderPage, type DisconnectQuestion } from "./provider-screen.tsx";
import { TriviaSettings, triviaSidebar, type TriviaConnection } from "./trivia-settings.tsx";
import { createRewardsPages, type RewardsPagesProps } from "./rewards-pages.tsx";
import {
  AddressPage,
  ConnectionPage,
  HiddenPostsPage,
  KeyPage,
  keyPageTitle,
  LinkPage,
  LinksPage,
  ProfilePage,
} from "./settings-pages.tsx";

export interface CommunityManagementProps extends RewardsPagesProps {
  readonly communityId: string;
  readonly settings: CommunitySettings;
  /** Only the owner host may supply these page capabilities. */
  readonly providers?: OwnerProviders;
  /** Legacy preview only. */
  readonly trivia?: TriviaConnection;
  readonly actions: CommunitySettingsActions;
  readonly section: ManagementSection | null;
  readonly dances: readonly QueuedDance[];
  readonly queue?: Pick<DanceQueueProps, "state" | "someGone" | "onRetry" | "onLoadMore">;
  /** Money in these rewards is not real. */
  readonly testMoney?: boolean;
  readonly renderDance: (id: string) => JSX.Element;
  readonly renderReference?: (id: string) => JSX.Element;
  readonly onSection: (section: ManagementSection | null) => void;
  readonly onVerdict: (
    id: string,
    verdict: "pass" | "not_passed",
  ) => Promise<"already_reviewed" | void>;
  readonly onExit: () => void;
}

export function CommunityManagement(props: CommunityManagementProps) {
  const [danceId, setDanceId] = createSignal<string | null>(null);
  const rewards = createRewardsPages(props);
  const [question, setQuestion] = createSignal<DisconnectQuestion>();
  onProviderRevoked(() => props.section, () => props.providers, () => props.onSection(null));
  const [tokenStatus, setTokenStatus] = providerLabel(() => props.providers?.genius, () => props.section === "genius");
  const [keyStatus, setKeyStatus] = providerLabel(() => props.providers?.openrouter, () => props.section === "openrouter");
  /** A link being edited ("new" for an added one), or a key being replaced. */
  const [linkId, setLinkId] = createSignal<string | null>(null);
  const [replacing, setReplacing] = createSignal(false);
  const [savingId, setSavingId] = createSignal<string | null>(null);
  const [failedId, setFailedId] = createSignal<string | null>(null);
  const [reviewed, setReviewed] = createSignal(false);
  // Signal writes are batched, so a plain set stops a second press.
  const saving = new Set<string>();
  const dance = () => props.dances.find((item) => item.id === danceId()) ?? null;

  const link = () => props.settings.links.find((item) => item.id === linkId());
  const connection = (): ConnectionId | null =>
    props.section === "elevenlabs" || props.section === "storage" || props.section === "telegram"
      ? props.section
      : null;
  const groups = (): ManagementGroup[] => {
    const { address, connections, hiddenPosts, links } = props.settings;
    const state = (connected: boolean) => (connected ? "Connected" : "Not connected");
    return [
      {
        label: "Moderation",
        items: [
          { id: "queue", label: "Queue", count: props.dances.length },
          { id: "hidden", label: "Hidden posts", value: hiddenPosts.length ? String(hiddenPosts.length) : undefined },
        ],
      },
      {
        label: "Community",
        items: [
          { id: "profile", label: "Profile" },
          { id: "address", label: "Address", value: address.main },
          { id: "links", label: "Links", value: links.length ? String(links.length) : undefined },
          { id: "rewards", label: "Rewards", count: rewards.waiting() },
        ],
      },
      {
        label: "Connections",
        items: [
          { id: "elevenlabs", label: "ElevenLabs", value: state(connections.elevenlabs) },
          { id: "storage", label: "Storage", value: state(connections.storage) },
          { id: "telegram", label: "Telegram", value: connections.telegram ?? state(false) },
          ...(props.providers?.genius ? [{ id: "genius" as const, label: "Genius", value: tokenStatus() }] : []),
          ...(props.providers?.openrouter ? [{ id: "openrouter" as const, label: "OpenRouter", value: keyStatus() }] : []),
          ...(!props.providers && props.trivia ? [{ id: "trivia" as const, label: "OpenRouter", value: triviaSidebar(props.trivia) }] : []),
        ],
      },
    ];
  };
  /** Names the page inside a section; undefined on the section itself. */
  const pageTitle = () => {
    if (props.section === "rewards") return rewards.title();
    if (props.section === "links" && linkId()) return linkId() === "new" ? "Add a link" : "Link";
    const id = connection();
    return id && replacing() ? keyPageTitle(id) : undefined;
  };

  function leavePages() {
    question()?.cancel();
    setDanceId(null);
    rewards.leave();
    setLinkId(null);
    setReplacing(false);
  }
  function openDance(id: string | null) {
    setFailedId(null);
    setDanceId(id);
  }
  async function decide(id: string, verdict: "pass" | "not_passed") {
    if (saving.has(id)) return;
    saving.add(id);
    setSavingId(id);
    setFailedId(null);
    try {
      const result = await props.onVerdict(id, verdict);
      // The owner may have left this dance while it saved.
      if (danceId() === id) {
        if (result === "already_reviewed") setReviewed(true);
        setDanceId(null);
      }
    } catch {
      setFailedId(id);
    } finally {
      saving.delete(id);
      setSavingId((current) => (current === id ? null : current));
    }
  }
  return (
    <Show when={!reviewed()} fallback={<DanceAlreadyReviewed onBack={() => setReviewed(false)} />}>
    <Show
      when={dance()}
      fallback={
        <>
          {/* A phone's payment covers the page, so the page beneath leaves the document. */}
          <div class={rewards.paying() ? "contents max-md:hidden" : "contents"}>
          <ManagementShell
            communityId={props.communityId}
            communityName={props.settings.profile.name}
            communityAvatarSrc={props.settings.profile.avatarSrc}
            groups={groups()}
            active={props.section}
            title={pageTitle()}
            question={question()?.title}
            badge={
              props.testMoney && props.section === "rewards" && !pageTitle() ? "Test money" : undefined
            }
            onSection={(section) => {
              leavePages();
              props.onSection(section);
            }}
            onBack={() => {
              if (question()) question()!.cancel();
              else if (pageTitle()) leavePages();
              else props.onSection(null);
            }}
            onExit={props.onExit}
          >
            <Switch>
              <Match when={props.section === "queue"}>
                <DanceQueue {...props.queue} dances={props.dances} onOpen={openDance} />
              </Match>
              <Match when={props.section === "hidden"}>
                <HiddenPostsPage
                  posts={props.settings.hiddenPosts}
                  onRestore={props.actions.restorePost}
                />
              </Match>
              <Match when={props.section === "profile"}>
                <ProfilePage
                  communityId={props.communityId}
                  profile={props.settings.profile}
                  onSave={props.actions.saveProfile}
                />
              </Match>
              <Match when={props.section === "address"}>
                <AddressPage address={props.settings.address} onOpen={props.actions.openAddress} />
              </Match>
              <Match when={props.section === "links" && linkId()}>
                <LinkPage
                  link={link()}
                  onSave={props.actions.saveLink}
                  onRemove={props.actions.removeLink}
                  onDone={leavePages}
                />
              </Match>
              <Match when={props.section === "links"}>
                <LinksPage
                  links={props.settings.links}
                  onOpen={(item) => setLinkId(item.id)}
                  onAdd={() => setLinkId("new")}
                />
              </Match>
              <Match when={replacing() && connection()} keyed>
                {(id) => <KeyPage id={id} onSave={props.actions.replaceKey} onDone={leavePages} />}
              </Match>
              <Match when={connection()} keyed>
                {(id) => (
                  <ConnectionPage
                    id={id}
                    connections={props.settings.connections}
                    onCheck={props.actions.checkConnection}
                    onReplace={() => setReplacing(true)}
                    onDisconnectTelegram={props.actions.disconnectTelegram}
                  />
                )}
              </Match>
              <Match when={props.section === "genius" && props.providers?.genius} keyed>
                {port => <ProviderPage port={port} onQuestion={setQuestion} kind="genius" onStatus={setTokenStatus} onLeave={() => props.onSection(null)} />}
              </Match>
              <Match when={props.section === "openrouter" && props.providers?.openrouter} keyed>
                {port => <ProviderPage port={port} onQuestion={setQuestion} kind="openrouter" onStatus={setKeyStatus} onLeave={() => props.onSection(null)} />}
              </Match>
              <Match when={props.section === "trivia" && !props.providers && props.trivia}>
                {connection => <TriviaSettings connection={connection()} />}
              </Match>
              <Match when={props.section === "rewards"}>
                <rewards.Page />
              </Match>
            </Switch>
          </ManagementShell>
          </div>
          <rewards.Payment />
        </>
      }
    >
      {(current) => (
        <DanceVerdict
          dance={current()}
          video={props.renderDance(current().id)}
          videoLoaded
          reference={props.renderReference?.(current().id)}
          saving={savingId() === current().id}
          saveFailed={failedId() === current().id}
          onVerdict={(verdict) => void decide(current().id, verdict)}
          onBack={() => openDance(null)}
        />
      )}
    </Show>
    </Show>
  );
}
