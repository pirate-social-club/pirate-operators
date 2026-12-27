import { createSignal } from "solid-js";
import { CommunityManagement } from "./community-management.tsx";
import { ACCOUNTS, SETTINGS } from "./community-management.fixtures.ts";
import type { ManagementSection } from "./management-shell.tsx";
import type { OwnerProviders } from "./provider-access.ts";

export function Management(props: { providers?: OwnerProviders; start?: ManagementSection }) {
  const [section, select] = createSignal<ManagementSection | null>(props.start ?? null);
  const unused = async (): Promise<never> => { throw Error("Unexpected settings action"); };
  return <CommunityManagement communityId="fixture" settings={SETTINGS} providers={props.providers}
    actions={{ saveProfile: unused, saveLink: unused, removeLink: unused, checkConnection: unused, replaceKey: unused,
      disconnectTelegram: unused, restorePost: unused, openAddress: unused }}
    section={section()} onSection={select} onExit={unused} onVerdict={unused} renderDance={() => null}
    dances={[]} tasks={[]} songs={[]} payments={{ accounts: ACCOUNTS, onCheck: unused, onPay: unused }}
    rewards={{ state: "ready", past: [], drawing: "", onRetry: unused }} />;
}
