// Settings of a live community, behind the finished page's Settings button. Its
// rows are the owner's only way to Telegram, the names, the keys, the posting
// wallet and the room for posts. It scrolls when they do not fit.
import type { ParentProps } from "solid-js";
import { SetupHeading, SetupShell } from "./setup-shell.tsx";

export function SettingsPage(props: ParentProps<{ onBack?: () => void }>) {
  return (
    <SetupShell>
      <SetupHeading onBack={props.onBack} title="Settings" />
      <div class="setup-rows flex flex-col gap-3">{props.children}</div>
    </SetupShell>
  );
}
