// The owner's Management pages at launch: Queue and Rewards.
import type { JSX } from "@solidjs/web";
import { createMemo, createSignal, Match, Show, Switch } from "solid-js";
import { DanceQueue, DanceVerdict, type QueuedDance } from "./dance-queue.tsx";
import { ManagementShell, type ManagementSection } from "./management-shell.tsx";
import { RewardPayment } from "./reward-payment.tsx";
import type { RewardOutcome, RewardSong, RewardTask } from "./reward-tasks.ts";
import { RewardRows, RewardsHome, RewardWinners } from "./rewards-section.tsx";

export interface CommunityManagementProps {
  readonly communityId: string;
  readonly communityName: string;
  readonly communityAvatarSrc?: string | null;
  readonly section: ManagementSection | null;
  readonly dances: readonly QueuedDance[];
  readonly tasks: readonly RewardTask[];
  readonly songs: readonly RewardSong[];
  readonly renderDance: (id: string) => JSX.Element;
  readonly renderReference?: (id: string) => JSX.Element;
  readonly onSection: (section: ManagementSection | null) => void;
  readonly onVerdict: (id: string, verdict: "pass" | "not_passed") => Promise<void>;
  readonly onPay: (task: RewardTask) => Promise<RewardOutcome>;
  readonly onAddFunds: () => void;
  readonly onExit: () => void;
}

export function CommunityManagement(props: CommunityManagementProps) {
  const [danceId, setDanceId] = createSignal<string | null>(null);
  const [songId, setSongId] = createSignal<string | null>(null);
  const [winners, setWinners] = createSignal<Extract<RewardTask, { kind: "winners" }> | null>(null);
  // Held apart from the list: a finished task leaves the list while its
  // result is still on screen.
  const [paying, setPaying] = createSignal<RewardTask | null>(null);
  // Payments that went out, or may have. The server's `checking` covers a
  // reload; this covers the time before its list catches up.
  const [locked, setLocked] = createSignal<ReadonlySet<string>>(new Set());
  const tasks = createMemo(() =>
    props.tasks.map((task) => (locked().has(task.id) ? { ...task, checking: true } : task)),
  );
  const [deciding, setDeciding] = createSignal(false);
  const dance = () => props.dances.find((item) => item.id === danceId()) ?? null;
  const song = () => props.songs.find((item) => item.id === songId()) ?? null;

  function leavePages() {
    setDanceId(null);
    setSongId(null);
    setWinners(null);
  }
  async function pay(task: RewardTask): Promise<RewardOutcome> {
    setLocked((ids) => new Set(ids).add(task.id));
    const outcome = await props.onPay(task);
    if (outcome === "cancelled" || outcome === "not_enough")
      setLocked((ids) => new Set([...ids].filter((id) => id !== task.id)));
    return outcome;
  }
  async function decide(id: string, verdict: "pass" | "not_passed") {
    if (deciding()) return;
    setDeciding(true);
    try {
      await props.onVerdict(id, verdict);
      setDanceId(null);
    } finally {
      setDeciding(false);
    }
  }
  return (
    <Show
      when={dance()}
      fallback={
        <>
          {/* A phone's payment covers the page, so the page beneath leaves the document. */}
          <div class={paying() ? "contents max-md:hidden" : "contents"}>
          <ManagementShell
            communityId={props.communityId}
            communityName={props.communityName}
            communityAvatarSrc={props.communityAvatarSrc}
            sections={[
              { id: "queue", label: "Queue", count: props.dances.length },
              { id: "rewards", label: "Rewards", count: props.tasks.length },
            ]}
            active={props.section}
            title={
              props.section === "rewards"
                ? winners()
                  ? "Pay winners"
                  : song()?.title
                : undefined
            }
            onSection={(section) => {
              leavePages();
              props.onSection(section);
            }}
            onBack={() => {
              if (winners() || song()) leavePages();
              else props.onSection(null);
            }}
            onExit={props.onExit}
          >
            <Switch>
              <Match when={props.section === "queue"}>
                <DanceQueue dances={props.dances} onOpen={setDanceId} />
              </Match>
              <Match when={winners()}>
                {(task) => <RewardWinners task={task()} onNext={() => setPaying(task())} />}
              </Match>
              <Match when={song()}>{(current) => <RewardRows rows={current().facts} />}</Match>
              <Match when={props.section === "rewards"}>
                <RewardsHome
                  tasks={tasks()}
                  songs={props.songs}
                  onTask={(task) => {
                    if (task.kind === "winners") setWinners(task);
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
                onPay={pay}
                onAddFunds={props.onAddFunds}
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
          busy={deciding()}
          onVerdict={(verdict) => void decide(current().id, verdict)}
          onBack={() => setDanceId(null)}
        />
      )}
    </Show>
  );
}
