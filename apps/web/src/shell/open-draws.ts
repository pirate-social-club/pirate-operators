import { createEffect, createSignal } from "solid-js";
import type { RewardAvailableOffers } from "../../../../packages/rewards/contracts.ts";

type Offer = RewardAvailableOffers["offers"][number];

/** The draws that can still be entered, looked at again when the next one
 * closes, so a prize goes from the page with its draw. */
export function createOpenDraws(offers: () => RewardAvailableOffers | null): (postId: string) => Offer | undefined {
  const [now, setNow] = createSignal(Date.now(), { ownedWrite: true });
  const open = () =>
    (offers()?.offers ?? []).filter((offer) => offer.mode === "quicknet-6343" && offer.cutoffAt > now());
  createEffect(
    () => [now(), Math.min(...open().map((offer) => offer.cutoffAt))] as const,
    ([, cutoffAt]) => {
      if (!Number.isFinite(cutoffAt)) return;
      const timer = setTimeout(
        () => setNow(Date.now()),
        Math.min(Math.max(cutoffAt - Date.now(), 0), 2_147_483_647),
      );
      return () => clearTimeout(timer);
    },
  );
  return (postId) => open().find((offer) => offer.postId === postId);
}

export const LOTTERY = { label: "Lottery", kind: "lottery" } as const;
