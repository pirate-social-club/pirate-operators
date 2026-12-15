import { execFile } from "node:child_process";
import { existsSync } from "node:fs";

export interface NotificationPayload {
  title: string;
  body: string;
  sound: boolean;
}

export type NotificationCommandRunner = (command: string, args: string[]) => Promise<boolean>;

const SOUND_CANDIDATES = [
  "/usr/share/sounds/freedesktop/stereo/message-new-instant.oga",
  "/usr/share/sounds/freedesktop/stereo/bell.oga",
  "/usr/share/sounds/freedesktop/stereo/dialog-information.oga",
  "/usr/share/sounds/freedesktop/stereo/complete.oga",
  "/usr/share/sounds/freedesktop/stereo/alarm-clock-elapsed.oga",
];

function defaultCommandRunner(command: string, args: string[]): Promise<boolean> {
  return new Promise((resolve) => {
    execFile(command, args, { timeout: 2_000 }, (error) => {
      resolve(!error);
    });
  });
}

export async function sendSanitizedNotification(
  payload: NotificationPayload,
  runner: NotificationCommandRunner = defaultCommandRunner,
): Promise<boolean> {
  const notified = await runner("notify-send", [
    "--app-name=Pirate Wizard",
    "--urgency=normal",
    payload.title,
    payload.body,
  ]).catch(() => false);

  if (payload.sound) {
    let sounded = false;
    const soundFile = SOUND_CANDIDATES.find((candidate) => existsSync(candidate));
    if (soundFile) {
      sounded = await runner("paplay", [soundFile]).catch(() => false);
    }
    if (!sounded) {
      sounded = await runner("canberra-gtk-play", ["-i", "message-new-instant"]).catch(() => false);
    }
    if (!sounded && process.stderr.isTTY) {
      process.stderr.write("\u0007");
    }
  }

  return notified;
}
