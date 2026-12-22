// The owner's Management pages: moderation, rewards, and the setup
// wizard's choices kept editable.
import type { JSX } from "@solidjs/web";
import { createMemo, createSignal, Match, Show, Switch } from "solid-js";
import {
  DanceAlreadyReviewed,
  DanceQueue,
  DanceVerdict,
  type DanceQueueProps,
  type QueuedDance,
} from "./dance-queue.tsx";
import type { CommunitySettings, CommunitySettingsActions, ConnectionId } from "./community-settings.ts";
import { ManagementShell, type ManagementGroup, type ManagementSection } from "./management-shell.tsx";
import { RewardPayment, type RewardPaymentProps } from "./reward-payment.tsx";
import type { RewardOutcome, RewardSong, RewardTask, RewardWinner } from "./reward-tasks.ts";
import { RewardRows, RewardsHome, RewardWinners, type RewardsHomeProps } from "./rewards-section.tsx";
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

export interface CommunityManagementProps {
  readonly communityId: string;
  readonly settings: CommunitySettings;
  readonly actions: CommunitySettingsActions;
  readonly section: ManagementSection | null;
  readonly dances: readonly QueuedDance[];
  readonly queue?: Pick<DanceQueueProps, "state" | "someGone" | "onRetry" | "onLoadMore">;
  readonly tasks: readonly RewardTask[];
  readonly songs: readonly RewardSong[];
  readonly rewards: Pick<RewardsHomeProps, "drawing" | "past" | "state" | "onRetry">;
  /** Money in these rewards is not real. */
  readonly testMoney?: boolean;
  readonly payments: Pick<RewardPaymentProps, "accounts" | "onPay" | "onCheck" | "onResend" | "onCancel">;
  readonly renderDance: (id: string) => JSX.Element;
  readonly renderReference?: (id: string) => JSX.Element;
  readonly onSection: (section: ManagementSection | null) => void;
  readonly onVerdict: (
    id: string,
    verdict: "pass" | "not_passed",
  ) => Promise<"already_reviewed" | void>;
  readonly onExit: () => void;
}

/**
 * One winner of a payment that cannot cover everyone. It keeps the task's id:
 * nothing else in that task may be paid while this payment is unclear.
 */
function payOne(
  task: Extract<RewardTask, { kind: "winners" }>,
  winner: RewardWinner,
): RewardTask {
  return {
    ...task,
    amount: winner.amount,
    winners: [winner],
    rows: [
      { label: "Person", value: winner.name },
      { label: "Amount", value: winner.amount },
      ...task.rows.filter((row) => row.label === "From"),
    ],
  };
}

export function CommunityManagement(props: CommunityManagementProps) {
  const [danceId, setDanceId] = createSignal<string | null>(null);
  const [songId, setSongId] = createSignal<string | null>(null);
  const [winners, setWinners] = createSignal<Extract<RewardTask, { kind: "winners" }> | null>(null);
  /** A link being edited ("new" for an added one), or a key being replaced. */
  const [linkId, setLinkId] = createSignal<string | null>(null);
  const [replacing, setReplacing] = createSignal(false);
  // Held apart from the list: a finished task leaves the list while its
  // result is still on screen.
  const [paying, setPaying] = createSignal<RewardTask | null>(null);
  // Payments that went out, or may have. The server's `checking` covers a
  // reload; this covers the time before its list catches up.
  const [locked, setLocked] = createSignal<ReadonlySet<string>>(new Set());
  const tasks = createMemo(() =>
    props.tasks.map((task) => (locked().has(task.id) ? { ...task, checking: true } : task)),
  );
  const [savingId, setSavingId] = createSignal<string | null>(null);
  const [failedId, setFailedId] = createSignal<string | null>(null);
  const [reviewed, setReviewed] = createSignal(false);
  // Signal writes are batched, so a plain set stops a second press.
  const saving = new Set<string>();
  const dance = () => props.dances.find((item) => item.id === danceId()) ?? null;
  const song = () => props.songs.find((item) => item.id === songId()) ?? null;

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
          { id: "rewards", label: "Rewards", count: props.tasks.length },
        ],
      },
      {
        label: "Connections",
        items: [
          { id: "elevenlabs", label: "ElevenLabs", value: state(connections.elevenlabs) },
          { id: "storage", label: "Storage", value: state(connections.storage) },
          { id: "telegram", label: "Telegram", value: connections.telegram ?? state(false) },
        ],
      },
    ];
  };
  /** Names the page inside a section; undefined on the section itself. */
  const pageTitle = () => {
    if (props.section === "rewards") return winners() ? "Pay winners" : song()?.title;
    if (props.section === "links" && linkId()) return linkId() === "new" ? "Add a link" : "Link";
    const id = connection();
    return id && replacing() ? keyPageTitle(id) : undefined;
  };

  function leavePages() {
    setDanceId(null);
    setSongId(null);
    setWinners(null);
    setLinkId(null);
    setReplacing(false);
  }
  /** Holds a task while its payment is out, or may be. */
  async function send(
    task: RewardTask,
    work: (task: RewardTask) => Promise<RewardOutcome>,
  ): Promise<RewardOutcome> {
    setLocked((ids) => new Set(ids).add(task.id));
    const outcome = await work(task);
    if (outcome === "cancelled" || outcome === "wrong_account" || outcome === "not_enough")
      setLocked((ids) => new Set([...ids].filter((id) => id !== task.id)));
    return outcome;
  }
  const release = (id: string) =>
    setLocked((ids) => new Set([...ids].filter((item) => item !== id)));
  async function checkPayment(task: RewardTask): Promise<RewardOutcome> {
    const outcome = await props.payments.onCheck!(task);
    if (outcome === "done" || outcome === "cancelled") release(task.id);
    return outcome;
  }
  async function resendPayment(task: RewardTask): Promise<RewardOutcome> {
    const outcome = await props.payments.onResend!(task);
    if (outcome === "done") release(task.id);
    return outcome;
  }
  async function cancelPayment(task: RewardTask) {
    await props.payments.onCancel!(task);
    release(task.id);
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
          <div class={paying() ? "contents max-md:hidden" : "contents"}>
          <ManagementShell
            communityId={props.communityId}
            communityName={props.settings.profile.name}
            communityAvatarSrc={props.settings.profile.avatarSrc}
            groups={groups()}
            active={props.section}
            title={pageTitle()}
            badge={
              props.testMoney && props.section === "rewards" && !pageTitle() ? "Test money" : undefined
            }
            onSection={(section) => {
              leavePages();
              props.onSection(section);
            }}
            onBack={() => {
              if (pageTitle()) leavePages();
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
              <Match when={winners()}>
                {(task) => (
                  <RewardWinners
                    task={task()}
                    onReview={() => setPaying(task())}
                    onPayOne={(winner) => setPaying(payOne(task(), winner))}
                  />
                )}
              </Match>
              <Match when={song()}>{(current) => <RewardRows rows={current().facts} />}</Match>
              <Match when={props.section === "rewards"}>
                <RewardsHome
                  {...props.rewards}
                  tasks={tasks()}
                  songs={props.songs}
                  onTask={(task) => {
                    // An unclear payment opens on its check, not on the list to pay from.
                    if (task.kind === "winners" && !task.checking) setWinners(task);
                    else setPaying(task);
                  }}
                  onSong={(item) => setSongId(item.id)}
                />
              </Match>
            </Switch>
          </ManagementShell>
          </div>
          <Show when={paying()}>
            {(task) => (
              <RewardPayment
                task={task()}
                accounts={props.payments.accounts}
                onPay={(item) => send(item, props.payments.onPay)}
                onCheck={props.payments.onCheck ? checkPayment : undefined}
                onResend={props.payments.onResend ? resendPayment : undefined}
                onCancel={props.payments.onCancel ? cancelPayment : undefined}
                onClose={() => {
                  setPaying(null);
                  leavePages();
                }}
              />
            )}
          </Show>
        </>
      }
    >
      {(current) => (
        <DanceVerdict
          dance={current()}
          video={props.renderDance(current().id)}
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
