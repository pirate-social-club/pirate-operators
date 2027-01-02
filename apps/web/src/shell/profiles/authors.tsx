import { createEffect, createMemo, createSignal, onCleanup } from "solid-js";
import { isServer, type JSX } from "@solidjs/web";
import type { PublicProfile } from "../../../../../packages/community-profile/contracts.ts";
import type { ProfileClient } from "./client.ts";
const publicProfileHref = (id: string) => "/#profile-" + id;
/** Actual public lookup for feed names. Clears at community/session/target change. */
export function ProfileAuthorProvider(props: {
  client: ProfileClient | undefined;
  communityId: string;
  authorityKey: string;
  authorIds: readonly string[];
  children: (
    projection: () =>
      | {
          communityId: string;
          rows: {
            authorId: string;
            displayName?: string;
            avatarRef?: string;
            profileHref: string;
          }[];
        }
      | undefined,
  ) => JSX.Element;
}) {
  // Names already read stay while more authors are asked for.
  const key = createMemo(() => `${props.communityId}:${props.authorityKey}`);
  const keyEpoch = createMemo(() => {
    key();
    return Symbol();
  });
  const [loaded, setLoaded] = createSignal<{
    epoch: symbol;
    profiles: PublicProfile[];
  }>();
  let reading: { epoch: symbol; abort: AbortController; asked: Set<string>; found: PublicProfile[] } | undefined;
  createEffect(
    () =>
      [
        props.client,
        keyEpoch(),
        [...new Set(props.authorIds)].join(","),
      ] as const,
    ([client, capturedEpoch, ids]) => {
      if (reading?.epoch !== capturedEpoch) {
        reading?.abort.abort();
        reading = { epoch: capturedEpoch, abort: new AbortController(), asked: new Set(), found: [] };
      }
      if (isServer || !client || !ids) return;
      // Each author is asked for once, however many songs follow.
      const mine = reading,
        fresh = ids.split(",").filter((id) => !mine.asked.has(id));
      if (!fresh.length) return;
      for (const id of fresh) mine.asked.add(id);
      void (async () => {
        for (let start = 0; start < fresh.length; start += 32) {
          const group = fresh.slice(start, start + 32);
          try {
            mine.found.push(...(await client.authors(group, mine.abort.signal)));
          } catch {
            // The others keep their names. These are asked for with the next ones.
            for (const id of group) mine.asked.delete(id);
          }
          if (mine !== reading) return;
        }
        setLoaded({ epoch: capturedEpoch, profiles: [...mine.found] });
      })();
    },
  );
  onCleanup(() => {
    reading?.abort.abort();
    reading = undefined;
  });
  // The render prop is invoked once with a stable accessor. Resolving
  // authors must never replace the mounted shell; consumers read the
  // projection reactively inside their own memos instead.
  const projection = createMemo(() => {
    const current = loaded();
    return current && current.epoch === keyEpoch()
      ? {
          communityId: props.communityId,
          rows: current.profiles.map((profile) => ({
            authorId: profile.authorId,
            displayName: profile.displayName ?? undefined,
            avatarRef: profile.avatarRef ?? undefined,
            profileHref: publicProfileHref(profile.authorId),
          })),
        }
      : undefined;
  });
  return <>{props.children(projection)}</>;
}
