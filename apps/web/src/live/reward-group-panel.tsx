// Operator controls for the shared drawing that the service holds and sends.
// The server decides every step. This page shows one state and one next step,
// and offers that step only while its last answer is still current.
import { createMemo, createSignal, For, onCleanup, onSettled, Show, untrack } from "solid-js";
import { Button, Card, CardContent, CardHeader, Type } from "../design-system.ts";
import { liveStatusLocale, liveStatusLocaleAttrs, wordsAttrs } from "../live-status-locale.ts";
import { CommunityRequestError } from "./api.ts";
import type {
  DrawingAction,
  DrawingsData,
  DrawingStatus,
  RewardOperatorView,
} from "./rewards-data.ts";

const field =
  "w-full rounded border border-border-soft bg-transparent p-2 text-foreground";
const localTime = (ms: number) =>
  new Date(ms - new Date(ms).getTimezoneOffset() * 60000)
    .toISOString()
    .slice(0, 16);
const time = (ms: number | undefined) =>
  ms === undefined
    ? "an unknown time"
    : new Date(ms).toLocaleString(undefined, {
        dateStyle: "medium",
        timeStyle: "short",
      });

const MINIMUM_LEAD_MS = 30 * 60000;
const FRESH_MS = 90000;

type Terms = Omit<Extract<DrawingAction, { action: "open" }>, "action">;

const panelCopy = {
  en: {
    openFeeCeiling:
      "Network fees are above 0.03 gwei, so a new drawing can’t open yet. Try again when fees fall.",
    openingReplaceFeeCeiling:
      "Network fees are above 0.3 gwei, so the drawing opening is waiting to go through. Try again when fees fall.",
    missFeeCeiling:
      "Network fees are above 0.3 gwei, so finishing this drawing is waiting. If no seal went through in time, the round pays nobody and the prize stays with the community.",
    sealFeeCeiling: (deadline: string | undefined) =>
      deadline
        ? `Network fees are above 0.3 gwei, so the seal is waiting. It must go through before ${deadline}; if the deadline passes, the round pays nobody and the prize stays with the community.`
        : "Network fees are above 0.3 gwei, so the seal is waiting. It must go through before the seal deadline; if the deadline passes, the round pays nobody and the prize stays with the community.",
    sealingBeforeDeadline: (deadline: string) =>
      `Sealing the entries. The deadline is ${deadline}.`,
    sealingAfterDeadline:
      "The seal deadline passed. Checking the chain for the result.",
    sealOnChain:
      "The chain already has a seal for this drawing, so the round is waiting and was not ended. New drawings wait until your server operator resolves it.",
  },
  ar: {
    openFeeCeiling:
      "رسوم الشبكة أعلى من 0.03 gwei، لذا لا يمكن فتح سحب جديد الآن. حاول مجدداً عندما تنخفض الرسوم.",
    openingReplaceFeeCeiling:
      "رسوم الشبكة أعلى من 0.3 gwei، لذا ينتظر فتح السحب إتمامه على السلسلة. حاول مجدداً عندما تنخفض الرسوم.",
    missFeeCeiling:
      "رسوم الشبكة أعلى من 0.3 gwei، لذا ينتظر إنهاء هذا السحب. إذا لم يُسجَّل ختم في الوقت المحدد، لا تدفع الجولة لأحد وتبقى الجائزة لدى المجتمع.",
    sealFeeCeiling: (deadline: string | undefined) =>
      deadline
        ? `رسوم الشبكة أعلى من 0.3 gwei، لذا ينتظر الختم. يجب أن يكتمل قبل ${deadline}؛ وإذا فات الموعد لا تدفع الجولة لأحد وتبقى الجائزة لدى المجتمع.`
        : "رسوم الشبكة أعلى من 0.3 gwei، لذا ينتظر الختم. يجب أن يكتمل قبل موعد انتهاء الختم؛ وإذا فات الموعد لا تدفع الجولة لأحد وتبقى الجائزة لدى المجتمع.",
    sealingBeforeDeadline: (deadline: string) =>
      `جارٍ ختم المشاركات. آخر موعد هو ${deadline}.`,
    sealingAfterDeadline:
      "فات موعد الختم. جارٍ التحقق من النتيجة على السلسلة.",
    sealOnChain:
      "تحمل السلسلة ختماً لهذا السحب بالفعل، لذا تنتظر الجولة ولم تُنهَ. تنتظر السحوبات الجديدة حتى يعالج مشغّل الخادم الأمر.",
  },
} as const;

const refusals: Record<string, string> = {
  drawing_balance_low: "Add money for fees to the drawing account, then try again.",
  reward_drawing_lead: "Choose an opening time at least 30 minutes from now.",
  reward_drawing_too_far: "Entries must close within 14 days. Check the closing date.",
  reward_anchor_busy: "Another drawing is still in progress. Finish it first.",
  reward_window_invalid:
    "Entries must open at least 30 minutes from now and close after they open.",
  reward_attachment_late: "The opening time has passed. Choose a later one.",
  reward_duplicate_group_draw:
    "This song already has a drawing for that result. Choose another closing time.",
  reward_song_not_published: "This song is no longer published.",
  reward_group_close_late: "The seal deadline has passed.",
  reward_cutoff_not_reached: "Entries are still open.",
  reward_cutoff_not_confirmed:
    "Still working. Try again in a few minutes.",
  reward_round_unavailable: "The random result is not public yet.",
  reward_relay_unavailable: "No public source has given the random value yet.",
  reward_unsafe_round:
    "Still working. Try again in a few minutes.",
};
function explain(error: unknown, action: DrawingAction["action"], status: DrawingStatus, at: number) {
  const copy = panelCopy[liveStatusLocale()];
  if (error instanceof CommunityRequestError) {
    if (error.code === "drawing_fee_ceiling") {
      if (action === "open") return copy.openFeeCeiling;
      const pastDeadline = status.sealBeforeMs !== undefined && at >= status.sealBeforeMs;
      if (pastDeadline || status.phase === "missed") return copy.missFeeCeiling;
      if (status.phase === "opening") return copy.openingReplaceFeeCeiling;
      return copy.sealFeeCeiling(
        status.sealBeforeMs !== undefined ? time(status.sealBeforeMs) : undefined,
      );
    }
    if (error.code === "reward_seal_found_on_chain") return copy.sealOnChain;
    return refusals[error.code ?? ""] ?? error.message;
  }
  return "Can’t connect. Check your connection.";
}

export function RewardGroupPanel(props: {
  songs: RewardOperatorView["songs"];
  offers: RewardOperatorView["offers"];
  drawings: DrawingsData;
  onChange: () => void;
}) {
  const [reading, setReading] = createSignal<{
      value: DrawingStatus;
      at: number;
    } | null>(null),
    [problem, setProblem] = createSignal<"" | "unavailable" | "denied">(""),
    [error, setError] = createSignal(""),
    [working, setWorking] = createSignal(false),
    [now, setNow] = createSignal(Date.now());

  // Plain values: a signal written in this tick still reads as its old value,
  // which would let a second click through.
  let locked = false,
    stopped = false,
    polling = false,
    turn = 0,
    latest: { value: DrawingStatus; at: number } | null = null,
    attempt: Terms | null = null,
    poll: ReturnType<typeof setTimeout> | undefined;

  /** An answer expires with age and whenever one of its own times passes. */
  function current(reading: { value: DrawingStatus; at: number }, at: number) {
    const { opensAt, cutoffAt, sealBeforeMs } = reading.value;
    return (
      at >= reading.at && at - reading.at < FRESH_MS &&
      ![opensAt, cutoffAt, sealBeforeMs].some(
        (edge) => edge !== undefined && reading.at < edge && edge <= at,
      )
    );
  }
  function schedule() {
    clearTimeout(poll);
    if (stopped || !latest) return;
    const wait = latest.value.retryAfterMs ?? 15000;
    poll = setTimeout(() => {
      if (!locked) void read();
    }, Math.min(60000, Math.max(2000, wait)));
  }
  function accept(value: DrawingStatus) {
    const before = latest?.value;
    latest = { value, at: Date.now() };
    if (attempt?.offerId === value.offerId) attempt = null;
    setReading(latest);
    setNow(latest.at);
    setProblem("");
    if (before && !same(before, value)) {
      setError("");
      props.onChange();
    }
  }
  function same(a: DrawingStatus, b: DrawingStatus) {
    return a.phase === b.phase && a.next === b.next && a.offerId === b.offerId && a.reason === b.reason;
  }
  /** Another account must not keep seeing this drawing. */
  function denied(cause: unknown) {
    if (
      !(cause instanceof CommunityRequestError) ||
      (cause.status !== 401 && cause.status !== 403)
    )
      return false;
    latest = null;
    setReading(null);
    setError("");
    setProblem("denied");
    return true;
  }
  async function read(): Promise<DrawingStatus | null> {
    const mine = ++turn;
    polling = true;
    clearTimeout(poll);
    try {
      const value = await props.drawings.current();
      if (stopped || mine !== turn) return null;
      accept(value);
      return value;
    } catch (cause) {
      if (!stopped && mine === turn && !denied(cause)) setProblem("unavailable");
      return null;
    } finally {
      if (mine === turn) {
        polling = false;
        schedule();
      }
    }
  }
  async function exclusive(work: () => Promise<unknown>) {
    if (locked) return;
    locked = true;
    setWorking(true);
    setError("");
    try {
      await work();
    } finally {
      locked = false;
      if (!stopped) {
        setWorking(false);
        schedule();
      }
    }
  }
  const act = (body: DrawingAction) =>
    exclusive(async () => {
      const before = latest?.value;
      ++turn; // Any read already in flight is now older than this step.
      polling = false;
      clearTimeout(poll);
      try {
        const value = await props.drawings.act(body);
        if (!stopped) accept(value);
      } catch (cause) {
        if (stopped || denied(cause)) return;
        // The step may have happened. Only the server can say.
        const after = await read();
        if (
          after &&
          (body.action === "open" && before?.offerId !== body.offerId
            ? after.offerId !== body.offerId
            : before && same(before, after))
        )
          setError(explain(cause, body.action, after, Date.now()));
      }
    });

  const tick = () => {
    const at = Date.now();
    setNow(at);
    if (latest && !locked && !polling && !current(latest, at) && !untrack(problem))
      void read();
  };
  const clock = setInterval(tick, 1000);
  document.addEventListener("visibilitychange", tick);
  onCleanup(() => {
    stopped = true;
    clearInterval(clock);
    clearTimeout(poll);
    document.removeEventListener("visibilitychange", tick);
  });
  onSettled(() => {
    void Promise.resolve().then(() => read());
  });

  const status = () => reading()?.value ?? null;
  const ready = () => {
    const value = reading();
    return !!value && !working() && !problem() && current(value, now());
  };
  // Only the managed testnet profile on 6343 has a refill address.
  const refill = () => {
    const gas = status()?.gas;
    return gas && gas.remaining !== null && gas.remaining <= 50
      ? { address: gas.address, remaining: gas.remaining }
      : null;
  };
  const canOpen = () => {
    const value = status();
    return (
      value?.next === "open" && ["idle", "settled", "missed"].includes(value.phase)
    );
  };
  const step = (): { label: string; body: DrawingAction } | null => {
    const value = status(),
      offerId = value?.offerId;
    if (!value || !offerId) return null;
    // A seal is final. Whatever the reply says, only its settlement can follow.
    if (value.next === "settle")
      return { label: "Settle drawing", body: { action: "settle", offerId } };
    if (value.phase === "sealed") return null;
    if (value.next === "close")
      return { label: "Close entries", body: { action: "close", offerId } };
    if (value.next === "recover")
      return {
        label:
          value.phase === "missed"
            ? "Record missed drawing"
            : value.phase === "opening"
              ? "Continue opening"
              : value.phase === "sealing"
                ? "Continue sealing"
                : "Continue drawing",
        body: { action: "recover", offerId },
      };
    const { songKey, opensAt, cutoffAt } = value;
    if (
      value.next === "open" && value.phase === "opening" &&
      songKey !== undefined && opensAt !== undefined && cutoffAt !== undefined
    )
      return {
        label: "Continue opening",
        body: { action: "open", offerId, songKey, opensAt, cutoffAt },
      };
    return null;
  };
  const text = () => {
    if (problem() === "denied")
      return "Sign in with the operator account to manage drawings.";
    if (problem()) return "Couldn’t load the drawing.";
    const value = status();
    if (!value) return "Checking the drawing…";
    const { phase, next, opensAt, cutoffAt, sealBeforeMs } = value;
    if (phase === "idle") return "No drawing is open.";
    if (phase === "opening") return "Opening the drawing on chain.";
    if (phase === "open") {
      if (next === "close") return `Close entries before ${time(sealBeforeMs)}.`;
      if (opensAt !== undefined && now() < opensAt)
        return `Entries open at ${time(opensAt)}.`;
      if (cutoffAt !== undefined && now() < cutoffAt)
        return `Entries close at ${time(cutoffAt)}.`;
      return "Waiting for the closing time to be confirmed.";
    }
    if (phase === "sealing") {
      const copy = panelCopy[liveStatusLocale()];
      return sealBeforeMs !== undefined && now() >= sealBeforeMs
        ? copy.sealingAfterDeadline
        : copy.sealingBeforeDeadline(time(sealBeforeMs));
    }
    if (phase === "sealed")
      return next === "settle"
        ? "The drawing is waiting for the random value. The site keeps trying by itself."
        : "Entries are closed. Waiting for the result.";
    if (phase === "missed")
      return "The seal deadline passed. This drawing pays nobody.";
    if (phase === "blocked")
      return value.reason === "seal_on_chain"
        ? panelCopy[liveStatusLocale()].sealOnChain
        : "The drawing can’t continue yet.";
    const record = props.offers.find((o) => o.offerId === value.offerId);
    return record?.state === "no_prize"
      ? "The drawing is settled with no prize."
      : record?.state === "settled"
        ? "The drawing is settled and the prize is awarded."
        : "The drawing is settled.";
  };
  const songTitle = () => {
    const key = status()?.songKey;
    return key && (props.songs.find((s) => s.songKey === key)?.title ?? key);
  };

  function open(terms: Omit<Terms, "offerId">) {
    if (locked || !canOpen() || latest?.value.gas?.remaining === 0) return;
    if (!latest || !current(latest, Date.now())) {
      tick();
      return;
    }
    const again =
      attempt?.songKey === terms.songKey &&
      attempt.opensAt === terms.opensAt &&
      attempt.cutoffAt === terms.cutoffAt;
    // The same terms are the same drawing, so an earlier request that did
    // arrive is never doubled and is not held to a new lead time.
    if (!again) {
      if (!(terms.opensAt >= Date.now() + MINIMUM_LEAD_MS))
        return void setError("Entries must open at least 30 minutes from now.");
      if (!(terms.cutoffAt > terms.opensAt))
        return void setError("Entries must close after they open.");
      attempt = { offerId: crypto.randomUUID(), ...terms };
    }
    void act({ action: "open", ...attempt! });
  }

  return (
    <div data-reward-drawing>
      <Card>
        <CardHeader>
          <Type as="h2" variant="h3">
            Drawing
          </Type>
        </CardHeader>
        <CardContent class="flex flex-col gap-3">
          <Show when={songTitle()}>
            <Type as="p">{songTitle()}</Type>
          </Show>
          <Type as="p" role="status" {...wordsAttrs(text())}>
            {text()}
          </Type>
          <Show when={refill()}>
            {(gas) => (
              <Type as="p" class="break-words">
                {gas().remaining > 0
                  ? `Gas for about ${gas().remaining} ${gas().remaining === 1 ? "drawing" : "drawings"}. `
                  : ""}
                Add 0.01 test ETH on chain 6343 to{" "}
                <code class="break-all">{gas().address}</code>
              </Type>
            )}
          </Show>
          <Show when={error()}>
            <Type as="p" role="alert" {...wordsAttrs(error())}>
              {error()}
            </Type>
          </Show>
          <Show when={problem()}>
            <Button disabled={working()} onClick={() => void exclusive(read)}>
              Check again
            </Button>
          </Show>
          <Show when={!problem() && step()}>
            {(value) => (
              <Button
                disabled={!ready()}
                onClick={() => {
                  const { body } = value();
                  // The clock on screen can be a second behind this click.
                  if (latest && current(latest, Date.now())) void act(body);
                  else tick();
                }}
              >
                {value().label}
              </Button>
            )}
          </Show>
          <Show when={canOpen()}>
            <OpenForm
              songs={props.songs}
              ready={ready() && status()?.gas?.remaining !== 0}
              onOpen={open}
            />
          </Show>
        </CardContent>
      </Card>
    </div>
  );
}

function drawingTime(ms: number) {
  const offset = -new Date(ms).getTimezoneOffset();
  const zone = offset ? (offset > 0 ? "+" : "−") + new Date(Math.abs(offset) * 60000).toISOString().slice(11, 16) : "";
  return localTime(ms).replace("T", " ") + " UTC" + zone;
}

function OpenForm(props: {
  songs: RewardOperatorView["songs"];
  ready: boolean;
  onOpen: (terms: Omit<Terms, "offerId">) => void;
}) {
  const locale = liveStatusLocale(), ar = locale === "ar";
  const [song, setSong] = createSignal(untrack(() => props.songs[0]?.songKey ?? "")),
    [opens, setOpens] = createSignal(localTime(Date.now() + 3600000)),
    [cutoff, setCutoff] = createSignal(localTime(Date.now() + 7200000));
  const selected = () => props.songs.find((s) => s.songKey === song());
  // Keep the displayed offsets and instants together until a time is edited.
  const times = createMemo(() => {
    const opensAt = new Date(opens()).getTime(), cutoffAt = new Date(cutoff()).getTime();
    if (!Number.isFinite(opensAt) || !Number.isFinite(cutoffAt) ||
        localTime(opensAt) !== opens() || localTime(cutoffAt) !== cutoff()) return null;
    return { opensAt, cutoffAt, from: drawingTime(opensAt), to: drawingTime(cutoffAt) };
  });
  return (
    <form
      class="flex flex-col gap-3"
      {...liveStatusLocaleAttrs(locale)}
      onSubmit={(event) => {
        event.preventDefault();
        const fields = new FormData(event.currentTarget), shown = times();
        if (props.ready && selected() && shown && fields.get("song") === song() &&
            fields.get("opens") === opens() && fields.get("cutoff") === cutoff())
          props.onOpen({ songKey: song(), opensAt: shown.opensAt, cutoffAt: shown.cutoffAt });
      }}
    >
      <label class="flex flex-col gap-2">
        {ar ? "الأغنية" : "Song"}
        <select name="song" required class={field} onChange={(e) => setSong(e.currentTarget.value)}>
          <Show when={!selected()}>
            <option value="" disabled selected>{ar ? "اختر أغنية" : "Choose a song"}</option>
          </Show>
          <For each={props.songs}>
            {(s) => (
              // Each refresh rebuilds the options, so each one restates the choice.
              <option value={s.songKey} selected={s.songKey === song()}>
                {s.title}
              </option>
            )}
          </For>
        </select>
      </label>
      <label class="flex flex-col gap-2">
        {ar ? "بدء المشاركة" : "Entries open"}
        <input
          name="opens"
          max="9999-12-31T23:59"
          required
          class={field}
          type="datetime-local"
          value={opens()}
          onInput={(e) => setOpens(e.currentTarget.value)}
          onChange={(e) => setOpens(e.currentTarget.value)}
        />
      </label>
      <label class="flex flex-col gap-2">
        {ar ? "نهاية المشاركة" : "Entries close"}
        <input
          name="cutoff"
          max="9999-12-31T23:59"
          required
          class={field}
          type="datetime-local"
          value={cutoff()}
          onInput={(e) => setCutoff(e.currentTarget.value)}
          onChange={(e) => setCutoff(e.currentTarget.value)}
        />
      </label>
      <div class="flex flex-wrap items-center gap-3">
        <output class="min-w-0 break-words text-sm">
          <Show when={selected() && times()}>
            <bdi>{selected()?.title}</bdi> · {ar ? "من" : "From"} <bdi dir="ltr">{times()?.from}</bdi>
            {" "}{ar ? "إلى" : "to"} <bdi dir="ltr">{times()?.to}</bdi>
          </Show>
        </output>
        <Button disabled={!props.ready || !selected() || !times()} type="submit">
          {ar ? "افتح السحب" : "Open drawing"}
        </Button>
      </div>
    </form>
  );
}
