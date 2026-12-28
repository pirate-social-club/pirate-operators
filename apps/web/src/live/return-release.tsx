import { createSignal, For, onCleanup, onSettled, Show } from "solid-js";
import {
  Button,
  Modal,
  ModalContent,
  ModalDescription,
  ModalFooter,
  ModalHeader,
  ModalTitle,
  Type,
} from "../design-system.ts";
import { liveStatusLocale, liveStatusLocaleAttrs } from "../live-status-locale.ts";
import { CommunityRequestError, get, post } from "./api.ts";

type Work = "broadcasts" | "comments" | "payouts" | "drawings";
interface Returned {
  held: Work[];
  drawings: {
    offerId: string;
    cutoffAt: number | null;
    entries: { accountId: string; wallet: string }[] | null;
  }[];
  /** When the copy was made. Older copies do not say it. */
  copiedAt?: string;
  /** The copy had Rewards, and this server has not switched it on yet. */
  rewardsOff?: true;
  /** Interrupted orders from this or an earlier return. */
  lostLives?: { payer: string; paid: boolean; orderRef: string; lateTx?: string; spent?: true }[];
}
const path = "/api/operator/return", unconfirmedHold = "community_return_hold_unconfirmed";
const words: Record<Work, { name: string; start: string; before: string }> = {
  broadcasts: {
    name: "Live broadcasts",
    start: "Start broadcasts",
    before: "Members can go live again. A broadcast that was running when the old server was lost has ended.",
  },
  comments: {
    name: "Comments and votes",
    start: "Start comments",
    before: "", // It names the time of the copy, see `comments` below.
  },
  payouts: {
    name: "Prize payouts",
    start: "Start payouts",
    before: "First check every wallet that was used to pay prizes. A prize paid after the copy was made is not recorded here. If it was paid from another wallet than the payout wallet, it could be paid twice.",
  },
  drawings: {
    name: "Drawings",
    start: "Start drawings",
    before: "Drawings can be opened and finished again.",
  },
};

/** What a community that came back from a copy holds until its owner starts it.
 * Mounted for the owner only. The server decides who the owner is. */
export function ReturnRelease(props: { csrf: string }) {
  const locale = liveStatusLocale(), ar = locale === "ar";
  const purchase = ar ? "المعاملة" : "Transaction", reservation = ar ? "الحجز" : "Reservation";
  const warning = ar
    ? "قد تكون طلبات البث المباشر التي أُجريت بعد إنشاء هذه النسخة مفقودة. لا تطلب من أحد الدفع مرة أخرى."
    : "Live orders placed after this copy may be missing. Don’t ask anyone to pay again.";
  const lost = ar
    ? "عاد هذا المجتمع من نسخة، لكن سجل ما هو متوقف مفقود أو غير مطابق. يبقى البث والتعليقات ودفع الجوائز والسحوبات متوقفة."
    : "This community came back from a copy, but the record of what is on hold is missing or doesn’t match. Broadcasts, comments, prize payouts and drawings stay on hold.";
  const comments = () => {
    const at = view()?.copiedAt, time = at ? ` (${new Date(at).toLocaleString(ar ? "ar" : undefined)})` : "";
    return ar
      ? `تعود التعليقات والأصوات كما كانت في آخر نسخة${time}. يظهر من جديد كل ما حُذف وكل من حُظر بعد ذلك. راجع هذا أولًا. إلى أن تبدأها، أنت وحدك ترى التعليقات، ويمكنك إزالتها وحظر الأشخاص.`
      : `Comments and votes come back as they were at the last copy${time}. Anything deleted or anyone blocked after that shows again. Check this first. Until you start them, only you see the comments, and you can remove them and block people.`;
  };
  const [view, setView] = createSignal<Returned | null>(null),
    [unread, setUnread] = createSignal(false),
    [unconfirmed, setUnconfirmed] = createSignal(false),
    [asked, setAsked] = createSignal<Work | null>(null),
    [pending, setPending] = createSignal(false),
    [error, setError] = createSignal("");
  let active = true;
  onCleanup(() => {
    active = false;
  });
  async function load() {
    setUnread(false);
    try {
      const next = await get<Returned>(path, { timeoutMs: 15000 });
      if (active) setView(next);
    } catch (failure) {
      const known = failure instanceof CommunityRequestError ? failure : null;
      if (!active || known?.status === 404) return;
      setUnconfirmed(known?.code === unconfirmedHold);
      // What was shown before cannot be started any more.
      if (known?.code === unconfirmedHold) setView(null);
      setUnread(true);
    }
  }
  onSettled(() => {
    void load();
  });
  async function release(work: Work) {
    if (pending()) return;
    setPending(true);
    setError("");
    try {
      const next = await post<Returned>(
        path + "/release",
        work === "drawings" ? { work, offerIds: view()?.drawings.map((drawing) => drawing.offerId) ?? [] } : { work },
        props.csrf,
        undefined,
        30000,
      );
      if (!active) return;
      setView(next);
      setAsked(null);
    } catch (failure) {
      if (!active) return;
      const known = failure instanceof CommunityRequestError ? failure : null;
      if (known?.code === "community_return_rewards_off" || known?.code === unconfirmedHold) {
        await load();
        if (active) setAsked(null);
      } else if (known?.code === "community_return_drawing_changed") {
        await load();
        setError("The drawings changed. Look at them again before you start them.");
      } else
        setError(
          known?.status === 403
            ? "Only the owner can start this. Reload and try again."
            : known?.status === 401
              ? "Sign in again, then start it."
              : "That didn’t work. Try again.",
        );
    } finally {
      if (active) setPending(false);
    }
  }
  const drawings = () => (asked() === "drawings" ? (view()?.drawings ?? []) : []);
  return (
    <>
      <Show when={unread()}>
        <div class="flex items-center justify-between gap-3 py-3">
          <Show
            when={unconfirmed()}
            fallback={<Type class="text-muted-foreground">Couldn’t check what is on hold.</Type>}
          >
            <p {...liveStatusLocaleAttrs(locale)} class="text-muted-foreground">{lost}</p>
          </Show>
          <Button variant="outline" onClick={() => void load()}>
            Check again
          </Button>
        </div>
      </Show>
      <Show when={view()?.held.length}>
        <section aria-label="On hold" class="flex flex-col gap-3 py-3">
          <Type class="text-muted-foreground">
            This community came back from a copy. These wait until you start them, because the old
            server may have done some of it after the copy.
          </Type>
          <Show when={view()?.held.includes("broadcasts")}>
            <p {...liveStatusLocaleAttrs(locale)}>{warning}</p>
          </Show>
          <For each={view()?.held ?? []}>
            {(work) => (
              <div class="flex items-center justify-between gap-3">
                <span>{words[work].name}</span>
                <Show
                  when={work !== "drawings" || !view()?.rewardsOff}
                  fallback={<Type class="text-muted-foreground">Wait until Rewards is on again.</Type>}
                >
                  <Button
                    variant="outline"
                    onClick={() => {
                      setError("");
                      setAsked(work);
                    }}
                  >
                    {words[work].start}
                  </Button>
                </Show>
              </div>
            )}
          </For>
        </section>
      </Show>
      <Show when={view()?.lostLives?.length}>
        <section
          aria-label={ar ? "طلبات البث المباشر" : "Live orders"}
          {...liveStatusLocaleAttrs(locale)}
          class="flex min-w-0 flex-col gap-3 py-3 text-muted-foreground"
        >
          <Type>
            {ar
              ? "قد تشمل القائمة طلبات بث مباشر من عمليات استعادة سابقة. راجع سجلاتك. لا تطلب من أحد الدفع مرة أخرى."
              : "This list can include Live orders from earlier returns. Check your records. Don’t ask anyone to pay again."}
          </Type>
          <For each={view()?.lostLives ?? []}>
            {(live) => (
              <Type as="p">
                <span class="block">
                  {live.paid ? purchase : reservation}{" "}
                  <bdi dir="ltr" class="break-all">{live.orderRef}</bdi>
                </span>
                <Show when={live.lateTx}>
                  <span class="block">
                    {ar ? "دُفعة سُجّلت لاحقًا" : "Payment recorded later"}{" "}
                    <bdi dir="ltr" class="break-all">{live.lateTx}</bdi>
                  </span>
                </Show>
                {ar
                  ? live.paid ? "لم يعد بالإمكان بدء البث الذي دفع تكلفته " : "لم يعد بالإمكان بدء البث الذي حجزه "
                  : "A Live that "}
                <bdi dir="ltr" class="break-all">{live.payer}</bdi>
                {ar
                  ? live.paid || live.lateTx
                    ? ". لا يمكن لهذا الموقع رد المبلغ. لن تطلب الروابط القديمة الدفع مرة أخرى."
                    : ". لا تؤكد النسخة ما إذا تم الدفع. لن تطلب الروابط القديمة أي دفع."
                  : live.paid || live.lateTx
                    ? ` ${live.paid ? "paid for" : "reserved"} can’t start any more. This site can’t give the payment back. Its old links ask nobody to pay again.`
                    : " reserved can’t start any more. The copy doesn’t confirm whether they paid. Its old links ask nobody to pay."}
                {" "}
                {ar
                  ? live.spent ? "تم تأكيد النشر." : "لا توضح النسخة ما إذا استُخدم هذا التخزين."
                  : live.spent ? "Publication was confirmed." : "The copy can’t show whether this storage was used."}
              </Type>
            )}
          </For>
        </section>
      </Show>
      <Show when={asked()} keyed>
        {(work) => (
          <Modal
            open
            onOpenChange={(open) => {
              if (!open && !pending()) setAsked(null);
            }}
          >
            <ModalContent closeButtonDisabled={pending()}>
              <ModalHeader>
                <ModalTitle>{words[work].start}</ModalTitle>
                <ModalDescription>
                  <Show when={work === "comments"} fallback={words[work].before}>
                    <span {...liveStatusLocaleAttrs(locale)}>{comments()}</span>
                  </Show>
                  <Show when={work === "broadcasts"}>
                    <span class="block" {...liveStatusLocaleAttrs(locale)}>{warning}</span>
                  </Show>
                </ModalDescription>
              </ModalHeader>
              <For each={drawings()}>
                {(open) => (
                  <div class="flex flex-col gap-2">
                    <Type>
                      {`An unfinished drawing goes on: ${open.offerId}. `}
                      {open.cutoffAt === null
                        ? ""
                        : `Its entries end ${new Date(open.cutoffAt!).toLocaleString()}. `}
                      A drawing that missed its deadline cannot be completed any more and ends
                      without a prize.
                    </Type>
                    <Show
                      when={open.entries}
                      fallback={
                        <Type class="text-muted-foreground">
                          Its entries are not final, so they can’t be shown yet.
                        </Type>
                      }
                    >
                      {(entries) => (
                        <>
                          <Type>{`Entries: ${entries().length}`}</Type>
                          <ul class="max-h-40 overflow-y-auto text-sm" aria-label="Entries">
                            <For each={entries()}>{(entry) => <li class="break-all">{entry.wallet}</li>}</For>
                          </ul>
                        </>
                      )}
                    </Show>
                  </div>
                )}
              </For>
              <Show when={error()}>
                <Type role="alert" class="text-destructive-text">
                  {error()}
                </Type>
              </Show>
              <ModalFooter>
                <Button variant="outline" disabled={pending()} onClick={() => setAsked(null)}>
                  Not yet
                </Button>
                <Button loading={pending()} disabled={pending()} onClick={() => void release(work)}>
                  {words[work].start}
                </Button>
              </ModalFooter>
            </ModalContent>
          </Modal>
        )}
      </Show>
    </>
  );
}
