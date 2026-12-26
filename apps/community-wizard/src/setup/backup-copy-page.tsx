// When the last complete backup copy left this server, opened from Settings.
import { Show } from "solid-js";
import type { BackupCopy } from "../../../../packages/community-media/room.ts";
import { SettingsFact, SettingsFacts } from "./settings-facts.tsx";
import { backupCopyProblem, backupCopyTime } from "./settings-values.ts";
import { isArabic, SetupHeading, SetupShell } from "./setup-shell.tsx";

export { backupCopyProblem };

export function BackupCopyPage(props: { copy: BackupCopy; onBack?: () => void }) {
  return (
    <SetupShell>
      <SetupHeading
        error={backupCopyProblem(props.copy, isArabic())}
        onBack={props.onBack}
        title="Backup copy"
      />
      <Show when={!props.copy.unreadable}>
        <SettingsFacts label="Backup copy">
          <SettingsFact
            label={isArabic() ? "آخر نسخة احتياطية أُرسلت" : "Last backup sent"}
            value={props.copy.at === undefined ? "None yet" : backupCopyTime(props.copy.at)}
          />
        </SettingsFacts>
      </Show>
    </SetupShell>
  );
}
