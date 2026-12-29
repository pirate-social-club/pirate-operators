import { createSignal, onCleanup, onSettled, Show } from "solid-js";
import type { PublicProfile } from "../../../../../packages/community-profile/contracts.ts";
import { Button, toast, Type } from "../../design-system.ts";
import { memberFetch } from "../../live/member-service.ts";
import { recheckSessionOn401 } from "../../live/session-recheck.ts";
import type { ProfileClient } from "./client.ts";

type Slot = "avatar" | "cover";
type MediaRefs = Pick<PublicProfile, "authorId" | "revision" | "avatarRef" | "coverRef">;

// Public profiles can also contain other local media paths. Only a version
// belonging to this author and this slot is a removal target.
function target(profile: MediaRefs, slot: Slot) {
  const ref = profile[`${slot}Ref`];
  const prefix = `/api/public/authors/${profile.authorId}/media/${slot}/`;
  return profile.revision > 0 &&
    profile.revision < Number.MAX_SAFE_INTEGER &&
    ref?.startsWith(prefix) &&
    /^[0-9a-f]{64}\.png$/.test(ref.slice(prefix.length))
    ? ref
    : null;
}
function hiddenRefs(authorId: string, body: Record<string, unknown>): MediaRefs | undefined {
  const { revision, avatarRef, coverRef } = body;
  return typeof revision === "number" && Number.isSafeInteger(revision) && revision >= 0 &&
    (avatarRef === null || typeof avatarRef === "string") && (coverRef === null || typeof coverRef === "string")
    ? { authorId, revision, avatarRef, coverRef }
    : undefined;
}

/** Keyed by the signed-in viewer and the public profile under review.
 * Session operator is display-only; every operator route checks current
 * controller authority live on the server. */
export function ProfileModeration(props: {
  session: { csrf: string; operator?: boolean };
  member: PublicProfile;
  client: ProfileClient;
  refresh: () => void;
}) {
  const [allowed, setAllowed] = createSignal(props.session.operator === true);
  const [pending, setPending] = createSignal(false);
  const [selection, setSelection] = createSignal<{
    slot: Slot;
    mediaRef: string;
    expectedRevision: number;
  }>();
  // Unknown until the server has said it, and for an account it never blocks.
  const [blocked, setBlocked] = createSignal<boolean>();
  const [hidden, setHidden] = createSignal<MediaRefs>();
  const subject = () => (blocked() ? hidden() : undefined) ?? props.member;
  const abort = new AbortController();
  const { signal } = abort;
  onCleanup(() => abort.abort());

  // Signal updates are batched. Lock before a second click can dispatch.
  let busy = false;
  function setBusy(value: boolean) {
    busy = value;
    setPending(value);
  }

  async function block(value?: boolean) {
    const response = await memberFetch(
      `/api/profile/operator/block/${props.member.authorId}`,
      {
        method: value === undefined ? "GET" : "POST",
        cache: "no-store",
        credentials: "same-origin",
        redirect: "error",
        signal,
        ...(value === undefined
          ? {}
          : {
              headers: {
                "content-type": "application/json",
                "x-csrf-token": props.session.csrf,
              },
              body: JSON.stringify({ blocked: value }),
            }),
      },
    );
    if (response.status === 401) void recheckSessionOn401();
    const raw: unknown = response.ok ? await response.json() : undefined;
    const body = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : undefined;
    const state = body?.blocked;
    if (typeof state !== "boolean" || (value !== undefined && state !== value))
      throw Error("account_block_unconfirmed");
    return { blocked: state, media: state && body ? hiddenRefs(props.member.authorId, body) : undefined };
  }

  onSettled(() => {
    if (!allowed()) return;
    void block()
      .then((state) => {
        if (signal.aborted) return;
        setBlocked(state.blocked);
        setHidden(state.media);
      })
      .catch(() => undefined);
  });

  async function toggleBlock() {
    const state = blocked();
    if (signal.aborted || !allowed() || busy || state === undefined) return;
    setBusy(true);
    try {
      await block(!state);
    } catch {
      if (signal.aborted) return;
      toast.error("Couldn’t confirm it");
    }
    if (!signal.aborted) props.refresh();
  }

  function changed() {
    toast.info("The images changed");
    props.refresh();
  }

  async function review(slot: Slot) {
    if (signal.aborted || !allowed() || busy || selection()) return;
    setBusy(true);
    try {
      const shown = subject();
      const fresh = blocked()
        ? await block().then((state) => (state.blocked ? state.media : undefined))
        : await props.client.public(shown.authorId, signal);
      if (signal.aborted) return;
      const ref = fresh && target(fresh, slot);
      if (
        !fresh ||
        fresh.revision !== shown.revision ||
        !ref ||
        ref !== target(shown, slot)
      )
        return changed();
      setSelection({ slot, mediaRef: ref, expectedRevision: fresh.revision });
    } catch {
      if (!signal.aborted) toast.error("Couldn’t check this image");
    } finally {
      if (!signal.aborted) setBusy(false);
    }
  }

  async function remove() {
    const chosen = selection();
    if (signal.aborted || !allowed() || busy || !chosen) return;
    const { slot, mediaRef, expectedRevision } = chosen;
    setBusy(true);
    try {
      const response = await memberFetch("/api/profile/operator/remove-media", {
        method: "POST",
        credentials: "same-origin",
        redirect: "error",
        signal,
        headers: {
          "content-type": "application/json",
          "x-csrf-token": props.session.csrf,
        },
        body: JSON.stringify({ mediaRef, expectedRevision }),
      });
      if (signal.aborted) return;
      if (response.status === 401 || response.status === 403) {
        if (response.status === 401) void recheckSessionOn401();
        setAllowed(false);
        toast.error("You can’t do this.");
        return;
      }
      if (response.status === 409) return changed();
      if (
        !response.ok ||
        (await response.json()).revision !== expectedRevision + 1
      )
        throw Error("profile_removal_unconfirmed");
      if (signal.aborted) return;
      toast.success(slot === "avatar" ? "Avatar removed." : "Cover removed.");
    } catch {
      if (signal.aborted) return;
      toast.error("Couldn’t confirm it");
    }
    props.refresh();
  }

  return (
    <Show
      when={
        allowed() &&
        (blocked() !== undefined ||
          target(subject(), "avatar") ||
          target(subject(), "cover"))
      }
    >
      <section
        aria-label="Profile moderation"
        class="flex w-full flex-col gap-3"
      >
        <Type as="h2" variant="body-strong">
          Profile moderation
        </Type>
        <Show
          when={selection()}
          fallback={
            <div class="flex flex-wrap gap-3">
              <Show when={target(subject(), "avatar")}>
                <Button
                  variant="outline"
                  disabled={pending()}
                  onClick={() => void review("avatar")}
                >
                  Remove avatar
                </Button>
              </Show>
              <Show when={target(subject(), "cover")}>
                <Button
                  variant="outline"
                  disabled={pending()}
                  onClick={() => void review("cover")}
                >
                  Remove cover
                </Button>
              </Show>
              <Show when={blocked() !== undefined}>
                <Button
                  variant="outline"
                  disabled={pending()}
                  onClick={() => void toggleBlock()}
                >
                  {blocked() ? "Unblock" : "Block"}
                </Button>
              </Show>
            </div>
          }
        >
          <Type as="p">
            Remove this member’s {selection()?.slot} from this community? This version
            will no longer be public here.
          </Type>
          <div class="flex flex-wrap gap-3">
            <Button
              variant="ghost"
              disabled={pending()}
              onClick={() => setSelection(undefined)}
            >
              Cancel
            </Button>
            <Button
              variant="destructive"
              loading={pending()}
              onClick={() => void remove()}
            >
              Confirm removal
            </Button>
          </div>
        </Show>
      </section>
    </Show>
  );
}
