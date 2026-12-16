// r4. Manual opt-in learner drive for the authorized testnet rehearsal. Never CI.
//
// It opens its own empty browser window. A person signs in by hand, or with
// --attended-test-profile an agent signs in one screenshot and one action at a
// time through r4/attended-window.ts, using a virtual test authenticator. It
// then clicks visible Study, Karaoke and Dance controls. It never joins, names,
// funds, grants a permission, reads cookies or storage, calls an API, or
// attaches to another browser. Anything unexpected latches a stop. Every normal
// ending or coded stop deletes the context, browser and temporary media.
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, open, readFile, rename, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import {
  AttendedStop,
  REHEARSAL_ORIGIN,
  askTerminal,
  blockerText,
  openAttendedWindow,
  within,
  type AttendedWindow,
  type Browser,
  type Context,
  type Locator,
  type Page,
} from "./attended-window.ts";

const TITLE = "Quiet Steps";
// SHA-256 of the decoded r3 vocal samples, from quiet.json.
const VOCAL_PCM_SHA256 = "b4e25c017d3ad1bbeb06ec24b0ee7e141905c8c3205cd3c6c1e6a053891e705d";
const VOCAL_SAMPLES = 2_448_000;
const LINES: readonly (readonly [text: string, firstMs: number, lastMs: number])[] = [
  ["Tap the floor with steady feet", 3120, 4842],
  ["Draw a circle with both hands", 9120, 11068],
  ["Shift your weight and count to four", 15120, 17002],
  ["Pause a moment at the center", 21120, 22815],
  ["Wave both hands and count to three", 27120, 29300],
  ["Let your shoulders follow through", 33115, 35418],
  ["Take a short step to the side", 39120, 41024],
  ["Bring your feet together and rest", 45120, 46809],
];

const POLL_MS = 200;
const DRIVE_LIMIT_MS = 1_800_000;
const PERMISSION_LIMIT_MS = 120_000;
const MAX_STUDY_CARDS = 20;
const MAX_STUDY_MISSES = 3;
const CLIP_LEAD_MS = 500;

type Stage = "setup" | "handoff" | "song" | "study" | "karaoke" | "dance" | "sign_out";
/** Codes only. Page text and browser error text never leave this module. */
export class LearnerStop extends Error {
  readonly stage: Stage;
  readonly code: string;
  constructor(stage: Stage, code: string) {
    super(`stopped in ${stage} with ${code}`);
    this.stage = stage;
    this.code = code;
  }
}

/** A step outside the page. The harness waits and clicks nothing. */
interface Handoff {
  readonly instructions: readonly string[];
  readonly phrase: string;
  readonly limitMs: number;
}
async function handOff(stage: Stage, step: Handoff): Promise<void> {
  console.log(["", ...step.instructions].join("\n"));
  const answer = await askTerminal(
    `Type ${step.phrase}, BLOCKED or STOP: `,
    (value) => [step.phrase, "BLOCKED", "STOP"].includes(value),
    step.limitMs,
  ).catch((error: unknown) => {
    const code = error instanceof AttendedStop ? error.code : "unexpected_error";
    throw new LearnerStop(stage, code === "checkpoint_timeout" ? "handoff_not_completed" : code);
  });
  if (answer === "STOP") throw new LearnerStop(stage, "operator_stopped");
  if (answer === "BLOCKED") throw new LearnerStop(stage, "operator_blocked");
}

function wav(samples: Buffer): Buffer {
  const head = Buffer.alloc(44);
  head.write("RIFF", 0, "latin1");
  head.writeUInt32LE(36 + samples.length, 4);
  head.write("WAVEfmt ", 8, "latin1");
  head.writeUInt32LE(16, 16);
  head.writeUInt16LE(1, 20);
  head.writeUInt16LE(1, 22);
  head.writeUInt32LE(48_000, 24);
  head.writeUInt32LE(96_000, 28);
  head.writeUInt16LE(2, 32);
  head.writeUInt16LE(16, 34);
  head.write("data", 36, "latin1");
  head.writeUInt32LE(samples.length, 40);
  return Buffer.concat([head, samples]);
}

/** Accepts only a 16-bit mono 48 kHz WAV holding the pinned r3 vocal samples. */
async function readVocals(path: string): Promise<Buffer> {
  const bad = (code: string) => new LearnerStop("setup", code);
  const file = await readFile(path).catch(() => {
    throw bad("vocals_unreadable");
  });
  if (file.toString("latin1", 0, 4) !== "RIFF" || file.toString("latin1", 8, 12) !== "WAVE")
    throw bad("vocals_not_wav");
  let formatOk = false;
  let samples: Buffer | undefined;
  for (let at = 12; at + 8 <= file.length; ) {
    const id = file.toString("latin1", at, at + 4);
    const size = file.readUInt32LE(at + 4);
    const body = file.subarray(at + 8, at + 8 + size);
    if (id === "fmt " && body.length >= 16)
      formatOk =
        body.readUInt16LE(0) === 1 &&
        body.readUInt16LE(2) === 1 &&
        body.readUInt32LE(4) === 48_000 &&
        body.readUInt16LE(14) === 16;
    if (id === "data") samples = body;
    at += 8 + size + (size % 2);
  }
  if (!formatOk || samples?.length !== VOCAL_SAMPLES * 2) throw bad("vocals_wrong_format");
  if (createHash("sha256").update(samples).digest("hex") !== VOCAL_PCM_SHA256)
    throw bad("vocals_not_r3");
  return samples;
}

/** Moving grey bands and a bright square, 360 by 640. No person is depicted. */
async function writePattern(path: string): Promise<void> {
  const width = 360;
  const height = 640;
  const file = await open(path, "wx", 0o600);
  try {
    await file.write(`YUV4MPEG2 W${width} H${height} F30:1 Ip A1:1 C420jpeg\n`);
    for (let frame = 0; frame < 64; frame++) {
      const picture = Buffer.alloc((width * height * 3) / 2, 128);
      for (let y = 0; y < height; y++)
        picture.fill(40 + (Math.floor((y + frame * 8) / 64) % 8) * 20, y * width, (y + 1) * width);
      for (let y = 280; y < 360; y++)
        picture.fill(235, y * width + frame * 4, y * width + frame * 4 + 80);
      await file.write("FRAME\n");
      await file.write(picture);
    }
  } finally {
    await file.close();
  }
}

/** Dance runs last, so check its encoders before an account is created. */
async function canRecordDance(page: Page): Promise<boolean> {
  return page
    .evaluate(
      async (codecs) =>
        "VideoEncoder" in globalThis &&
        "AudioEncoder" in globalThis &&
        (
          await VideoEncoder.isConfigSupported({
            codec: "avc1.42e01f",
            width: 720,
            height: 1280,
            bitrate: 4_000_000,
            bitrateMode: "constant",
            latencyMode: "realtime",
          })
        ).supported === true &&
        (
          await Promise.all(
            codecs.map((codec) =>
              AudioEncoder.isConfigSupported({
                codec,
                sampleRate: 48_000,
                numberOfChannels: 1,
                bitrate: 128_000,
              }),
            ),
          )
        ).some((answer) => answer.supported === true),
      ["mp4a.40.2", "opus"],
    )
    .catch(() => false);
}

const REFUSED: Partial<Record<Stage, RegExp>> = {
  song: /^(Post unavailable|Song temporarily unavailable)$/,
  study:
    /^(Sign in to study|Study unavailable|Couldn't get your result|This lesson has ended|Study unlocks with the song)$/,
  karaoke:
    /^(Sign in to sing|Karaoke unavailable|Karaoke didn't start|Couldn't check if Karaoke started|Couldn't get your result|Couldn't connect scoring|Couldn't start audio capture|Couldn't play audio|Scoring stopped|Audio stopped|Audio paused|Microphone access is blocked|No microphone found|Take ended|No lines scored)$/,
  dance:
    /^(Sign in to do this dance\.|Dances couldn’t be loaded\.|No dances are available for this song yet\.|Recording is available on mobile\.|Recording isn’t available for this dance right now\.|This dance couldn’t be loaded\. Try again\.|Couldn’t check your recording|This recording is not available\.)$/,
};
const RESULT_LABEL = /^(Accuracy|Correct|Missed|Lyrics|Timing|Best combo)$/;
const RESULT_VALUE = /^(\d{1,3}%?|\d{1,3}\/\d{1,3}|×\d{1,3}|Early|Late|Mixed|On time|—)$/;

export interface DriveRecord {
  waits: { stage: Stage; step: string; ms: number }[];
  study?: { score: number; tiles: Record<string, string>; cards: number; misses: number };
  karaoke?: {
    score: number;
    tiles: Record<string, string>;
    checkingSeen: boolean;
    /** Shown only when some lines were not assessed. */
    assessed?: string;
    /** The stem starts with capture, not with the music. Not a singing measure. */
    syntheticStemAlignedToMusic: false;
  };
  dance?: { submitted: true; publicSwitch: "off" | "not_shown" };
}

async function drive(
  page: Page,
  context: Context,
  at: { stage: Stage },
  windowSurprise: () => boolean,
  setMicrophone: (line: number | "full") => Promise<number>,
  attended: AttendedWindow | undefined,
  record: DriveRecord,
): Promise<void> {
  const deadline = Date.now() + DRIVE_LIMIT_MS;
  const songHash = new URL(page.url()).hash;
  const postId = songHash.slice("#song-".length);
  const stop = (code: string) => new LearnerStop(at.stage, code);
  const seen = (selector: string) => page.locator(selector).first().isVisible();

  // The sign-in and handle sheets have their own Continue buttons. No control
  // inside any dialog can match, even if one opens between the check and click.
  const outsidePrompts = page.locator(
    'button:not([role="dialog"] *):not([role="alertdialog"] *):not([data-sign-in-state] *):not([data-handle-mode] *)',
  );
  const button = (name: string | RegExp) =>
    page.getByRole("button", { name, exact: true }).and(outsidePrompts).first();
  const ready = async (target: Locator) =>
    (await target.isVisible()) && (await target.isEnabled({ timeout: 1_000 }));
  const results = () => seen("[data-activity-results]");
  const songLinks = page.getByRole("navigation", { name: "Song activities", exact: true });

  function onExpectedRoute(): boolean {
    const url = new URL(page.url());
    if (url.origin !== REHEARSAL_ORIGIN || url.username || url.password) return false;
    const of = (key: string) => url.searchParams.get(key);
    const dancing = of("dance") !== null || url.pathname.startsWith("/dance/");
    if (of("study") !== null) return at.stage === "study" && of("study") === postId && !dancing;
    if (of("sing") !== null) return at.stage === "karaoke" && of("sing") === postId && !dancing;
    if (dancing)
      return (
        at.stage === "dance" &&
        (of("dance") === postId ||
          url.pathname.endsWith(`/posts/${postId}`) ||
          url.pathname.includes("/reviews/"))
      );
    return url.pathname === "/" && url.hash === songHash;
  }

  async function guard(): Promise<void> {
    const halted = attended?.haltCode();
    if (halted) throw stop(halted);
    if (windowSurprise() || context.pages().length !== 1) throw stop("unexpected_window");
    // The page was reloaded after sign-in, so a second frame is a new wallet.
    if (page.frames().length !== 1) throw stop("wallet_frame");
    if (!onExpectedRoute()) throw stop("unexpected_navigation");
    if (page.viewportSize()?.width !== 390) throw stop("wrong_viewport");
    if (
      (await seen("[data-sign-in-state]")) ||
      (await page.getByRole("button", { name: "Sign in", exact: true }).first().isVisible())
    )
      throw stop("signed_out");
    if (await seen("[data-handle-mode]")) throw stop("handle_prompt");
    if (await seen('[role="dialog"], [role="alertdialog"]')) throw stop("unexpected_prompt");
    if (
      (await seen("[data-dance-open-queue]")) ||
      (await page.getByRole("button", { name: "Enable Dance", exact: true }).first().isVisible()) ||
      (await page.getByText("You review recordings for this community.").first().isVisible())
    )
      throw stop("account_has_role");
    if (
      (await seen("[data-dance-offer-pill]")) ||
      (await seen('section[aria-label="Possible rewards"]')) ||
      (await page.getByText(/Megapot/).first().isVisible())
    )
      throw stop("reward_shown");
    const refused = REFUSED[at.stage];
    if (refused && (await page.getByText(refused).first().isVisible()))
      throw stop("activity_refused");
    // Dance uses elements with a main role instead of the main tag.
    if (at.stage !== "song" && (await seen(':is(main, [role="main"]) [role="alert"]')))
      throw stop("activity_alert");
    if (await seen('[data-dance-recorder="recovery"]')) throw stop("capture_interrupted");
  }

  async function until<T>(step: string, limitMs: number, read: () => Promise<T | null>): Promise<T> {
    const startedAt = Date.now();
    for (;;) {
      await guard();
      const value = await read();
      if (value !== null) {
        record.waits.push({ stage: at.stage, step, ms: Date.now() - startedAt });
        return value;
      }
      if (Date.now() >= Math.min(startedAt + limitMs, deadline)) throw stop(`timeout_${step}`);
      await sleep(POLL_MS);
    }
  }
  async function press(target: Locator, step: string, limitMs = 30_000): Promise<void> {
    await until(step, limitMs, async () => ((await ready(target)) ? true : null));
    await guard();
    await target.click({ timeout: 5_000 }).catch(() => {
      throw stop(`click_failed_${step}`);
    });
  }
  /** In attended mode the operator sees the page and approves that screenshot. */
  async function approveNext(action: string): Promise<void> {
    await guard();
    await attended?.confirm([
      `Next, the harness will ${action}.`,
      "Type GO and the screenshot number only if the screen looks right.",
    ]);
  }
  // A signed-out activity link would open the wallet, so require the signed-in
  // shell first. It reads anonymous briefly while the session is loading.
  async function openActivity(name: string): Promise<void> {
    await until("signed_in", 30_000, async () =>
      (await seen('[data-shell-auth="authenticated"]')) ? true : null,
    );
    await approveNext(`open ${name} and complete it once with test inputs`);
    await press(songLinks.getByRole("link", { name, exact: true }), "open_activity");
  }

  /** Reads permission state only. The operator answers the browser's own prompt. */
  async function beforeCapture(names: readonly ("microphone" | "camera")[]): Promise<number> {
    const states = await page
      .evaluate(
        async (wanted) =>
          Promise.all(
            wanted.map(
              async (name) =>
                (await navigator.permissions.query({ name: name as PermissionName })).state,
            ),
          ),
        names,
      )
      .catch(() => {
        throw stop("permission_state_unknown");
      });
    if (states.includes("denied")) throw stop("device_permission_denied");
    if (!states.includes("prompt")) return 45_000;
    await handOff(at.stage, {
      instructions: [
        `The next click makes the browser ask for ${names.join(" and ")} access.`,
        `Choose Allow yourself, only if the browser names ${REHEARSAL_ORIGIN}.`,
        "This prompt belongs to the browser and is not in the driver's screenshots.",
        "Type STOP if you cannot see the desktop and choose Allow there.",
        "The test inputs replace the real devices.",
      ],
      phrase: "READY",
      limitMs: 600_000,
    });
    return PERMISSION_LIMIT_MS;
  }

  async function readResult(): Promise<{ score: number; tiles: Record<string, string> }> {
    const label = await page
      .locator("[data-activity-results] p[aria-label]")
      .first()
      .getAttribute("aria-label", { timeout: 5_000 })
      .catch(() => null);
    const score = /(\d{1,3})%$/.exec(label ?? "")?.[1];
    if (score === undefined) throw stop("no_score_shown");
    const names = await page.locator("[data-activity-results] dt").allTextContents();
    const values = await page.locator("[data-activity-results] dd").allTextContents();
    const tiles: Record<string, string> = {};
    names.forEach((name, index) => {
      const value = values[index]?.trim() ?? "";
      if (RESULT_LABEL.test(name.trim()) && RESULT_VALUE.test(value)) tiles[name.trim()] = value;
    });
    return { score: Number(score), tiles };
  }

  async function backToSong(): Promise<void> {
    // Study can show one streak screen between its result and the song.
    for (let screen = 0; screen < 2; screen++) {
      await press(button("Continue"), "continue");
      const next = await until("return_to_song", 15_000, async () => {
        if (await songLinks.isVisible()) return "song";
        return !(await results()) && (await ready(button("Continue"))) ? "streak" : null;
      });
      if (next === "song") {
        at.stage = "song";
        return;
      }
    }
    throw stop("song_not_restored");
  }

  async function study(): Promise<void> {
    at.stage = "study";
    let misses = 0;
    const shownLines = new Set<number>();
    const missedLines = new Set<number>();
    await openActivity("Study");
    for (let cards = 0; cards <= MAX_STUDY_CARDS; cards++) {
      const state = await until("study_card", 45_000, async () =>
        (await results()) ? "done" : (await ready(button("Record"))) ? "card" : null,
      );
      if (state === "done") {
        const result = await readResult();
        const counts = /^(\d{1,3})\/(\d{1,3})$/.exec(result.tiles.Correct ?? "");
        // A fresh lesson shows every line here, and its first-try total matches
        // what happened here. Otherwise an earlier lesson was resumed.
        if (
          !counts ||
          shownLines.size !== Number(counts[2]) ||
          shownLines.size - missedLines.size !== Number(counts[1])
        )
          throw stop("learner_not_fresh");
        record.study = { ...result, cards, misses };
        return backToSong();
      }
      const shown = await page
        .locator('p:text-is("Say it back:") + h2')
        .first()
        .textContent({ timeout: 5_000 })
        .catch(() => null);
      const line = LINES.findIndex(([text]) => text === shown?.trim());
      if (line < 0) throw stop("card_not_from_song");
      shownLines.add(line);
      const clipMs = await setMicrophone(line);
      const limitMs = await beforeCapture(["microphone"]);
      await press(button("Record"), "study_record");
      await until("study_listening", limitMs, async () =>
        (await ready(button("Stop"))) ? true : null,
      );
      await sleep(clipMs + 500);
      await press(button("Stop"), "study_stop", 5_000);
      const graded = await until("study_grade", 60_000, async () => {
        if (await seen('[data-study-result="incorrect"]')) return "miss";
        return (await results()) || (await ready(button("Record"))) ? "next" : null;
      });
      if (graded === "miss") {
        missedLines.add(line);
        if (++misses >= MAX_STUDY_MISSES) throw stop("too_many_misses");
        await press(button("Continue"), "study_continue");
      }
    }
    throw stop("too_many_cards");
  }

  async function karaoke(): Promise<void> {
    at.stage = "karaoke";
    await openActivity("Karaoke");
    await until("karaoke_ready", 45_000, async () => ((await ready(button("Start"))) ? true : null));
    // The fake microphone plays from the moment capture opens. The music starts
    // later, after scoring connects, so the stem runs ahead by an unknown gap.
    await setMicrophone("full");
    const limitMs = await beforeCapture(["microphone"]);
    await press(button("Start"), "karaoke_start");
    const checking = page.getByText("Checking your result…", { exact: true }).first();
    const first = await until("karaoke_song", limitMs + 90_000, async () =>
      (await results()) ? "result" : (await checking.isVisible()) ? "checking" : null,
    );
    await until("karaoke_result", 100_000, async () => ((await results()) ? true : null));
    const result = await readResult();
    const partial = page.getByText(/^\d{1,3} of \d{1,3} lines? assessed$/).first();
    const assessed = (await partial.isVisible())
      ? ((await partial.textContent({ timeout: 5_000 }))?.trim() ?? undefined)
      : undefined;
    record.karaoke = {
      ...result,
      checkingSeen: first === "checking",
      assessed,
      syntheticStemAlignedToMusic: false,
    };
    await backToSong();
  }

  async function dance(): Promise<void> {
    at.stage = "dance";
    await openActivity("Dance");
    await press(
      page
        .getByRole("group", { name: "Dances for this song", exact: true })
        .getByRole("button", { name: /^Open Dance 1 / }),
      "dance_choice",
    );
    const begin = button("Do this dance");
    await until("dance_detail", 30_000, async () => {
      if (await seen("[data-dance-verdict-pill]")) throw stop("learner_not_fresh");
      return (await ready(begin)) ? true : null;
    });
    await setMicrophone("full");
    const limitMs = await beforeCapture(["camera", "microphone"]);
    await press(begin, "dance_begin");
    await press(button("Record"), "dance_record", limitMs);
    const submit = button("Submit for review");
    await until("dance_prepared", 300_000, async () => ((await ready(submit)) ? true : null));
    await approveNext("submit this one synthetic Dance take for review");
    const publicSwitch = page.locator("[data-dance-video-switch]").first();
    const switchShown = await publicSwitch.isVisible();
    if (
      switchShown &&
      (await publicSwitch.getAttribute("aria-checked", { timeout: 5_000 })) !== "false"
    )
      throw stop("public_posting_on");
    await press(submit, "dance_submit");
    const submitted = page.getByRole("heading", { name: "Submitted", exact: true }).first();
    await until("dance_submitted", 90_000, async () =>
      (await submitted.isVisible()) ? true : null,
    );
    const pendingSwitch = page.locator("[data-dance-pending-video-switch]").first();
    if (
      (await pendingSwitch.isVisible()) &&
      (await pendingSwitch.getAttribute("aria-checked", { timeout: 5_000 })) !== "false"
    )
      throw stop("public_posting_on");
    record.dance = { submitted: true, publicSwitch: switchShown ? "off" : "not_shown" };
  }

  await until("song_page", 45_000, async () =>
    (await seen('[data-shell-auth="authenticated"]')) &&
    (await songLinks.isVisible()) &&
    (await seen(`:text-is("${TITLE}"):visible`))
      ? true
      : null,
  );
  for (const name of ["Study", "Karaoke", "Dance"])
    if (!(await songLinks.getByRole("link", { name, exact: true }).isVisible()))
      throw stop("activity_missing");
  await study();
  await karaoke();
  await dance();
}

export interface LiveOptions {
  origin: string;
  vocals: string;
  evidence: string;
  browserChannel?: "chrome";
  attendedTestProfile: boolean;
}
export function parseOptions(args: readonly string[]): LiveOptions {
  const values = new Map<string, string>();
  for (const arg of args) {
    const match =
      /^--(attended-test-profile)$/.exec(arg) ??
      /^--(origin|vocals|evidence|browser-channel)=(.+)$/.exec(arg);
    if (!match || values.has(match[1]!)) throw new LearnerStop("setup", "invalid_arguments");
    values.set(match[1]!, match[2] ?? "");
  }
  const origin = values.get("origin");
  const vocals = values.get("vocals");
  const evidence = values.get("evidence");
  const channel = values.get("browser-channel");
  if (origin !== REHEARSAL_ORIGIN) throw new LearnerStop("setup", "origin_not_allowed");
  if (!vocals || !evidence || (channel !== undefined && channel !== "chrome"))
    throw new LearnerStop("setup", "invalid_arguments");
  return {
    origin,
    vocals: resolve(vocals),
    evidence: resolve(evidence),
    browserChannel: channel,
    attendedTestProfile: values.has("attended-test-profile"),
  };
}

// After these stops nothing more is tapped, not even to sign out.
const NO_SIGN_OUT = [
  "wallet_frame",
  "unexpected_window",
  "unexpected_prompt",
  "handle_prompt",
  "operator_stopped",
  "operator_blocked",
  "terminal_closed",
];

export async function runLiveLearner(options: LiveOptions): Promise<boolean> {
  if (options.origin !== REHEARSAL_ORIGIN) throw new LearnerStop("setup", "origin_not_allowed");
  if (!process.stdin.isTTY) throw new LearnerStop("setup", "no_operator_at_terminal");
  const samples = await readVocals(options.vocals);
  const media = await mkdtemp(join(tmpdir(), "learner-live-"));
  const microphone = join(media, "microphone.wav");
  const camera = join(media, "pattern.y4m");
  const record: DriveRecord = { waits: [] };
  const evidence: Record<string, unknown> = {
    schema: "pirate.rehearsal-learner-live/3",
    origin: REHEARSAL_ORIGIN,
    startedAt: new Date().toISOString(),
    vocalPcmSha256: VOCAL_PCM_SHA256,
    syntheticInputs: ["r3 vocal stem", "generated pattern"],
    signInMode: options.attendedTestProfile ? "attended_test_authenticator" : "person",
    signedInForRun: false,
    signOut: "not_recorded",
    outcome: "stopped",
    record,
  };
  const at: { stage: Stage } = { stage: "setup" };
  let browser: Browser | undefined;
  let context: Context | undefined;
  let attended: AttendedWindow | undefined;
  let completed = false;
  let deleted = false;

  // Each new capture should reopen the file. Study gets one sung line at a time.
  const setMicrophone = async (line: number | "full"): Promise<number> => {
    let clip = samples;
    if (line !== "full") {
      const [, firstMs, lastMs] = LINES[line]!;
      const lead = Buffer.alloc(CLIP_LEAD_MS * 96);
      clip = Buffer.concat([lead, samples.subarray((firstMs - 250) * 96, (lastMs + 350) * 96)]);
    }
    await writeFile(`${microphone}.next`, wav(clip), { mode: 0o600 });
    await rename(`${microphone}.next`, microphone);
    return clip.length / 96;
  };
  const report = (error: unknown): LearnerStop => {
    const code =
      attended?.haltCode() ??
      (error instanceof LearnerStop || error instanceof AttendedStop
        ? error.code
        : "unexpected_error");
    const stopped = new LearnerStop(error instanceof LearnerStop ? error.stage : at.stage, code);
    console.error([stopped.message, ...blockerText(code)].join("\n"));
    return stopped;
  };

  try {
    let mayUseWindow = false;
    try {
      await mkdir(options.evidence, { recursive: true });
      await setMicrophone("full");
      await writePattern(camera);
      const { chromium } = createRequire(new URL("../apps/web/package.json", import.meta.url))(
        "@playwright/test",
      ) as { chromium: { launch(options: Record<string, unknown>): Promise<Browser> } };
      // No fake-ui switch, granted permission, certificate override or profile.
      browser = await chromium.launch({
        headless: false,
        channel: options.browserChannel,
        args: [
          "--mute-audio",
          "--use-fake-device-for-media-stream",
          `--use-file-for-fake-audio-capture=${microphone}%noloop`,
          `--use-file-for-fake-video-capture=${camera}`,
        ],
      });
      context = await browser.newContext({
        viewport: { width: 390, height: 844 },
        screen: { width: 390, height: 844 },
        deviceScaleFactor: 2,
        isMobile: true,
        hasTouch: true,
        acceptDownloads: false,
      });
      at.stage = "handoff";
      let page: Page;
      if (options.attendedTestProfile) {
        attended = await openAttendedWindow({ browser, context, siteOrigin: REHEARSAL_ORIGIN });
        page = attended.page;
      } else {
        page = await context.newPage();
        await page
          .goto(REHEARSAL_ORIGIN, { waitUntil: "domcontentloaded", timeout: 45_000 })
          .catch(() => {
            throw new LearnerStop("handoff", "origin_unreachable_or_untrusted");
          });
      }
      if (new URL(page.url()).origin !== REHEARSAL_ORIGIN)
        throw new LearnerStop("handoff", "unexpected_navigation");
      if (!(await canRecordDance(page))) throw new LearnerStop("handoff", "browser_cannot_record");

      if (attended) {
        await attended.signIn();
        await attended.openSong(TITLE);
      } else
        await handOff("handoff", {
          instructions: [
            "A person now signs in with a new disposable learner in the new window.",
            "Create a new MOSS account and passkey. Never choose an existing one.",
            "Type STOP if only an existing account or passkey is offered.",
            "Expect one wallet connection and one plain text sign-in message.",
            "Type BLOCKED for terms, email, recovery, a handle, a transaction, funding",
            "or a second signature. Do not complete that step.",
            "Confirm that the learner has no funds and no roles, and is not the owner.",
            `Then open the ${TITLE} song page and close every wallet window.`,
          ],
          phrase: "LEARNER READY",
          limitMs: 1_800_000,
        });
      evidence.signedInForRun = true;
      const url = new URL(page.url());
      if (context.pages().length !== 1) throw new LearnerStop("handoff", "unexpected_window");
      if (url.origin !== REHEARSAL_ORIGIN || url.pathname !== "/" || url.search)
        throw new LearnerStop("handoff", "unexpected_navigation");
      if (!/^#song-0x[0-9a-f]{64}$/.test(url.hash))
        throw new LearnerStop("handoff", "not_on_song_page");
      let extraWindow = false;
      context.on("page", () => {
        extraWindow = true;
      });
      at.stage = "song";
      await page.reload({ waitUntil: "domcontentloaded", timeout: 45_000 }).catch(() => {
        throw new LearnerStop("song", "reload_failed");
      });
      mayUseWindow = true;
      await drive(page, context, at, () => extraWindow, setMicrophone, attended, record);
      completed = true;
      evidence.outcome = "completed";
    } catch (error) {
      const stopped = report(error);
      evidence.stop = { stage: stopped.stage, code: stopped.code };
      if (NO_SIGN_OUT.includes(stopped.code)) mayUseWindow = false;
    }

    if (attended && mayUseWindow && !attended.haltCode()) {
      at.stage = "sign_out";
      try {
        // Leaves the finished activity, whose page has no site navigation.
        await attended.page.goto(REHEARSAL_ORIGIN, { waitUntil: "domcontentloaded", timeout: 45_000 });
        await attended.signOut();
        evidence.signOut = "confirmed";
      } catch (error) {
        evidence.signOut = "not_confirmed";
        evidence.signOutStop = report(error).code;
      }
    } else if (attended?.sessionMayRemain()) evidence.signOut = "not_confirmed";

    evidence.finishedAt = new Date().toISOString();
    const path = join(options.evidence, `learner-live-${Date.now()}.json`);
    await writeFile(path, JSON.stringify(evidence, null, 2) + "\n", { mode: 0o600, flag: "wx" });
    console.log(`Learner drive ${completed ? "completed" : "stopped"}. Evidence is in ${path}`);
    if (browser && !options.attendedTestProfile)
      await handOff(at.stage, {
        instructions: [
          "The harness will click nothing more. Approve nothing that is still open.",
          "Inspect the window, then sign out by hand if the learner is signed in.",
          "Note separately whether the site showed you signed out.",
        ],
        phrase: "CLOSE",
        limitMs: 1_800_000,
      }).catch(() => undefined);
  } finally {
    let windowGone = true;
    if (attended) windowGone = await attended.dispose();
    else {
      if (context) await within(context.close());
      if (browser) windowGone = (await within(browser.close())) && !browser.isConnected();
    }
    const mediaGone = await within(rm(media, { recursive: true, force: true }));
    deleted = windowGone && mediaGone;
    if (attended?.sessionMayRemain())
      console.error("A rehearsal session may still exist on the server. Tell the lead.");
    if (deleted) console.log("Deleted the test context, browser and temporary media.");
    else console.error("Deletion was not confirmed. Close the test window and tell the lead.");
  }
  const signedOut = !options.attendedTestProfile || evidence.signOut === "confirmed";
  return completed && deleted && signedOut;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try {
    process.exitCode = (await runLiveLearner(parseOptions(process.argv.slice(2)))) ? 0 : 1;
  } catch (error) {
    console.error(error instanceof LearnerStop ? error.message : "stopped with unexpected_error");
    process.exitCode = 1;
  }
}
