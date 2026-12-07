import { createSignal } from "solid-js";

export interface CommunityShellStoryState {
  name: string;
  communityId: string;
  view: "home" | "notifications";
  walletPage: boolean;
  rewards: boolean;
  practiceOpen: false;
  signedIn: boolean;
  ready: boolean;
  busy: boolean;
  canSignIn: boolean;
  accountHandle?: string;
}

/** Story-only session/community client boundary for the production shell. */
export function createCommunityShellStoryClient(
  initial: CommunityShellStoryState,
) {
  const [snapshot, setSnapshot] = createSignal(initial, { ownedWrite: true });
  return {
    snapshot,
    async signIn() {
      setSnapshot((current) => ({ ...current, busy: true }));
      await Promise.resolve();
      setSnapshot((current) => ({
        ...current,
        signedIn: true,
        busy: false,
        accountHandle: current.accountHandle ?? "harbor.8s28",
      }));
    },
  };
}
