// When the last complete backup copy left this server, opened from Settings.
import type { BackupCopy } from "../../../../packages/community-media/room.ts";
import { SettingsFact, SettingsFacts } from "./settings-facts.tsx";
import { backupCopyTime } from "./settings-values.ts";
import { SetupHeading, SetupShell } from "./setup-shell.tsx";

/** What is wrong, if anything is. */
export function backupCopyProblem({ at, overdue, unreadable }: BackupCopy): string | undefined {
  if (unreadable) return "Couldn’t check when the last backup copy left this server. Ask your server operator to check backups.";
  if (!overdue) return undefined;
  return at === undefined
    ? "No complete backup copy has left this server yet. Ask your server operator to check backups."
    : "No complete backup copy has left this server for two days. Ask your server operator to check backups.";
}

export function BackupCopyPage(props: { copy: BackupCopy; onBack?: () => void }) {
  return (
    <SetupShell>
      <SetupHeading
        error={backupCopyProblem(props.copy)}
        line="This server notes when a complete copy leaves it."
        onBack={props.onBack}
        title="Backup copy"
      />
      <SettingsFacts label="Backup copy">
        <SettingsFact
          label="Last"
          value={
            props.copy.unreadable
              ? "Unknown"
              : props.copy.at === undefined
                ? "None yet"
                : backupCopyTime(props.copy.at)
          }
        />
        <SettingsFact label="Alert" value="After two days without a complete copy" />
      </SettingsFacts>
    </SetupShell>
  );
}
