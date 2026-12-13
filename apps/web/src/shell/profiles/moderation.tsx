import { createSignal, onCleanup, onSettled, Show } from "solid-js";
import type { PublicProfile } from "../../../../../packages/community-profile/contracts.ts";
import { Button, toast, Type } from "../../design-system.ts";
import type { ProfileClient } from "./client.ts";

type Slot = "avatar" | "cover";

// Public profiles can also contain other local media paths. Only a version
// belonging to this author and this slot is a removal target.
function target(profile: PublicProfile, slot: Slot) {
  const ref = profile[`${slot}Ref`];
  const prefix = `/api/public/authors/${profile.authorId}/media/${slot}/`;
  return profile.revision > 0 &&
    profile.revision < Number.MAX_SAFE_INTEGER &&
    ref?.startsWith(prefix) &&
    /^[0-9a-f]{64}\.png$/.test(ref.slice(prefix.length))
    ? ref
    : null;
}

// Display only. The write checks fresh controller authority independently.
async function isController(
  communityId: string,
  wallet: string,
  signal: AbortSignal,
) {
  if (
    typeof wallet !== "string" ||
    !/^0x[0-9a-fA-F]{40}$/.test(wallet) ||
    /^0x0{40}$/.test(wallet)
  )
    return false;
  const response = await fetch("/.well-known/pirate-community.json", {
    cache: "no-store",
    credentials: "omit",
    redirect: "error",
    signal,
  });
  if (!response.ok) return false;
  const config = await response.json();
  return (
    typeof config.schema === "string" &&
    /^pirate\.community-config\/[1-4]$/.test(config.schema) &&
    config.communityId === communityId &&
    config.app?.origin === location.origin &&
    typeof config.controller === "string" &&
    config.controller.toLowerCase() === wallet.toLowerCase()
  );
}

/** Keyed by the signed-in viewer and the public profile under review. */
export function ProfileModeration(props: {
  session: { mossAddress: string; csrf: string };
  member: PublicProfile;
  client: ProfileClient;
  refresh: () => void;
}) {
  const [allowed, setAllowed] = createSignal(false);
  const [pending, setPending] = createSignal(false);
  const [selection, setSelection] = createSignal<Slot>();
  const abort = new AbortController();
  const { signal } = abort;
  const checkRole = () =>
    isController(
      props.member.communityId,
      props.session.mossAddress,
      signal,
    ).catch(() => false);
  onCleanup(() => abort.abort());

  // Signal updates are batched. Lock before a second click can dispatch.
  let busy = false;
  function setBusy(value: boolean) {
    busy = value;
    setPending(value);
  }

  onSettled(() => {
    if (!target(props.member, "avatar") && !target(props.member, "cover"))
      return;
    void checkRole().then((ok) => {
      if (!signal.aborted) setAllowed(ok);
    });
  });

  function changed() {
    toast.info(
      "This profile changed. Review the latest images before removing one.",
    );
    props.refresh();
  }

  async function review(slot: Slot) {
    if (signal.aborted || !allowed() || busy || selection()) return;
    setBusy(true);
    try {
      const shown = props.member;
      const [current, fresh] = await Promise.all([
        checkRole(),
        props.client.public(shown.authorId, signal),
      ]);
      if (signal.aborted) return;
      if (!current) {
        setAllowed(false);
        toast.error("Couldn’t verify access to remove profile images.");
        return;
      }
      const ref = target(fresh, slot);
      if (
        fresh.revision !== shown.revision ||
        !ref ||
        ref !== target(shown, slot)
      )
        return changed();
      setSelection(slot);
    } catch {
      if (!signal.aborted) toast.error("Couldn’t check this image. Try again.");
    } finally {
      if (!signal.aborted) setBusy(false);
    }
  }

  async function remove() {
    const slot = selection();
    if (signal.aborted || !allowed() || busy || !slot) return;
    const mediaRef = target(props.member, slot);
    if (!mediaRef) return;
    const expectedRevision = props.member.revision;
    setBusy(true);
    try {
      const response = await fetch("/api/profile/operator/remove-media", {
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
        setAllowed(false);
        toast.error("You no longer have access to remove profile images.");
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
      toast.error("Couldn’t confirm removal. Check the refreshed profile.");
    }
    props.refresh();
  }

  return (
    <Show when={allowed()}>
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
              <Show when={target(props.member, "avatar")}>
                <Button
                  variant="outline"
                  disabled={pending()}
                  onClick={() => void review("avatar")}
                >
                  Remove avatar
                </Button>
              </Show>
              <Show when={target(props.member, "cover")}>
                <Button
                  variant="outline"
                  disabled={pending()}
                  onClick={() => void review("cover")}
                >
                  Remove cover
                </Button>
              </Show>
            </div>
          }
        >
          <Type as="p">
            Remove this member’s {selection()} from this community? This version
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
