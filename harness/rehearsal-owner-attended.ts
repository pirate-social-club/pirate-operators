// Attended community-page drive for the authorized rehearsal, revision 2.
// Read r2/rehearsal-owner-attended-guide.md first. Importing this does nothing.
//
// The operator agent runs this on a Page that is already open in the dedicated
// visible harness profile, after the owner signed in. The owner only signs, and
// has finished signing before this starts. This module never opens or attaches to
// a browser, signs in, signs, funds, calls an API, or reads cookies or storage.
// It clicks a fixed list of ordinary page controls, each at most once per run, and
// never retries. Any identity, wallet, handle or navigation surprise stops it.
import { createHash } from "node:crypto";
import { open, readFile, type FileHandle } from "node:fs/promises";
import { isAbsolute, join } from "node:path";

export const REHEARSAL_ORIGIN = "https://rehearsal-v1.hnsnode.dev";

/** Copied from quiet.json, which does not itself carry the label r3. */
const QUIET_STEPS_R3 = {
  title: "Quiet Steps",
  lyrics: [
    "Tap the floor with steady feet",
    "Draw a circle with both hands",
    "Shift your weight and count to four",
    "Pause a moment at the center",
    "Wave both hands and count to three",
    "Let your shoulders follow through",
    "Take a short step to the side",
    "Bring your feet together and rest",
  ].join("\n"),
  bytes: 1_225_220,
  sha256: {
    mix: "e9a2bbd8c50513d5bcf3f595725251a8efeb3fb362eaa5ab3c90b24452c72fb4",
    vocals: "e5149a50e69aafc11598acc3ba27ad50ff54227f1ad9f0af685b8bc362fce284",
    instrumental: "adeb24907fa29190c9923ddcf9f7cd49ebb10f13ed1e44fe88d1cd69b4e56c13",
  },
} as const;
type Track = keyof typeof QUIET_STEPS_R3.sha256;

const MINUTE = 60_000;
const LIMITS = {
  step: MINUTE,
  click: 5_000,
  upload: 10 * MINUTE,
  /** The final Post rereads the upload, seals it and reads the job first. */
  post: 3 * MINUTE,
  fundsWait: 20 * MINUTE,
  publish: 20 * MINUTE,
  /** How long the server may take to settle an unconfirmed step by itself. */
  unconfirmed: 5 * MINUTE,
  danceEnable: 3 * MINUTE,
  verdict: 3 * MINUTE,
  human: 60 * MINUTE,
} as const;

// The small part of Playwright's Page this module uses.
interface ElementHandle {
  evaluate<T>(fn: (element: any) => T): Promise<T>;
}
interface Locator {
  count(): Promise<number>;
  nth(index: number): Locator;
  isVisible(): Promise<boolean>;
  isEnabled(): Promise<boolean>;
  click(options: { timeout: number; trial?: boolean }): Promise<void>;
  fill(value: string, options: { timeout: number }): Promise<void>;
  press(key: string, options: { timeout: number }): Promise<void>;
  inputValue(): Promise<string>;
  textContent(): Promise<string | null>;
  getAttribute(name: string): Promise<string | null>;
  evaluate<T>(fn: (element: any) => T): Promise<T>;
  elementHandle(): Promise<ElementHandle | null>;
  locator(selector: string): Locator;
  getByRole(role: any, options?: { name?: string | RegExp; exact?: boolean }): Locator;
  getByText(text: string | RegExp, options?: { exact?: boolean }): Locator;
}
interface Frame {
  url(): string;
  isDetached(): boolean;
  frameElement(): Promise<ElementHandle>;
}
interface Emitter {
  on(event: any, listener: (value: any) => void): unknown;
  off(event: any, listener: (value: any) => void): unknown;
}
interface UploadFile {
  name: string;
  mimeType: string;
  buffer: Buffer;
}
export interface OwnerPage extends Emitter {
  url(): string;
  isClosed(): boolean;
  context(): Emitter;
  mainFrame(): Frame;
  frames(): Frame[];
  locator(selector: string): Locator;
  getByRole(role: any, options?: { name?: string | RegExp; exact?: boolean }): Locator;
  getByText(text: string | RegExp, options?: { exact?: boolean }): Locator;
  evaluate<T>(fn: () => T): Promise<T>;
  waitForEvent(
    event: "filechooser",
    options: { timeout: number },
  ): Promise<{ setFiles(file: UploadFile): Promise<void> }>;
}

export type Verdict = "pass" | "not_passed";
export interface HumanSteps {
  "confirm-start": {
    ask: Record<never, never>;
    reply: {
      intendedOwnerSignedIn: true;
      publisherEmpty: true;
      noEarlierAttempt: true;
      /** Checked for this community and account before the owner's session. */
      handle: "names_not_configured" | "handle_already_settled";
    };
  };
  "confirm-top-up": {
    ask: { submissionId: string };
    reply: {
      submissionId: string;
      toppedUpBySeparateProcess: true;
      coversSongAndFirstVerdict: true;
    };
  };
  "release-review": {
    ask: { postId: string };
    reply: { released: true; mediaId: string };
  };
  "approve-verdict": {
    ask: { mediaId: string };
    reply: { approved: true; mediaId: string; verdict: Verdict };
  };
}
export type HumanStep = keyof HumanSteps;
/**
 * The only way a person steers the run. The operator agent may relay a question
 * and its answer, but a person decides. Dismiss the question if the signal aborts.
 */
export interface HumanHandoff {
  ask<K extends HumanStep>(
    step: K,
    facts: HumanSteps[K]["ask"],
    signal: AbortSignal,
  ): Promise<HumanSteps[K]["reply"] | { stop: true }>;
}

export interface OwnerRehearsalOptions {
  /** Must be exactly REHEARSAL_ORIGIN. */
  origin: string;
  page: OwnerPage;
  human: HumanHandoff;
  /** Absolute paths to the three Quiet Steps r3 files. */
  files: Record<Track, string>;
  /** Existing absolute directory that holds no earlier evidence file. */
  evidenceDirectory: string;
}
/**
 * attempted_unconfirmed: the click may have taken effect.
 * stored_chain_pending: verdict only. The server kept it, the chain has not.
 */
export type ActionState =
  | "not_attempted"
  | "attempted_unconfirmed"
  | "stored_chain_pending"
  | "confirmed";
type Action = "post" | "enableDance" | "verdict";
export interface OwnerRehearsalResult {
  outcome: "completed" | "stopped";
  /** A fixed code. Never page text or an underlying error message. */
  code: string;
  actions: Record<Action, ActionState>;
  submissionId: string | null;
  postId: string | null;
  mediaId: string | null;
  evidencePath: string;
}

export class RehearsalStop extends Error {
  readonly code: string;
  constructor(code: string) {
    super(code);
    this.name = "RehearsalStop";
    this.code = code;
  }
}
function stop(code: string): never {
  throw new RehearsalStop(code);
}
const pause = (ms: number) => new Promise<void>((done) => setTimeout(done, ms));
const isWalletHost = (url: URL) =>
  url.protocol === "https:" &&
  (url.hostname === "megaeth.com" || url.hostname.endsWith(".megaeth.com"));

type Place = (url: URL) => boolean;
const atHash = (hash: string): Place => (url) => url.pathname === "/" && url.hash === hash;
const atPath = (path: string): Place => (url) => url.pathname === path;

/** Runs in the page. True when a person could see or click the frame. */
function frameIsExposed(element: any): boolean {
  const view = element.ownerDocument.defaultView;
  const box = element.getBoundingClientRect();
  if (element.getClientRects().length === 0 || box.width * box.height <= 4) return false;
  if (
    box.right <= 0 ||
    box.bottom <= 0 ||
    box.left >= view.innerWidth ||
    box.top >= view.innerHeight
  )
    return false;
  const style = view.getComputedStyle(element);
  if (style.visibility !== "visible") return false;
  let transparent = false;
  for (let at = element; at; at = at.parentElement ?? at.getRootNode()?.host)
    if (Number(view.getComputedStyle(at).opacity) === 0) transparent = true;
  return !(transparent && style.pointerEvents === "none");
}
/** Runs in the page. Reads the one review surface the verdict was given on. */
function readReviewSurface(element: any) {
  return {
    connected: element.isConnected as boolean,
    view: element.getAttribute("data-dance-owner") as string | null,
    takes: element.querySelectorAll("ol > li").length as number,
    notices: element.querySelectorAll('[role="status"], [role="alert"]').length as number,
  };
}

async function anyVisible(locator: Locator): Promise<boolean> {
  const total = await locator.count();
  for (let i = 0; i < total; i++) if (await locator.nth(i).isVisible()) return true;
  return false;
}
/** The one visible match, or null. Two visible matches are never guessed between. */
async function only(locator: Locator): Promise<Locator | null> {
  const shown: Locator[] = [];
  const total = await locator.count();
  for (let i = 0; i < total; i++)
    if (await locator.nth(i).isVisible()) shown.push(locator.nth(i));
  if (shown.length > 1) stop("ambiguous_control");
  return shown[0] ?? null;
}

/** Read-only watch for anything a person has to judge. It never clicks a prompt. */
function watch(page: OwnerPage) {
  let alarm: string | null = null;
  let places: Place[] = [];
  let inShell = true;
  const raise = (code: string) => {
    alarm ??= code;
  };
  const onPage = () => raise("unexpected_window");
  const onDialog = (dialog: { dismiss(): Promise<void> }) => {
    raise("unexpected_browser_dialog");
    void dialog.dismiss().catch(() => {});
  };
  const onReload = () => raise("unexpected_page_load");
  const onNavigate = (frame: Frame) => {
    if (frame === page.mainFrame() && new URL(frame.url()).origin !== REHEARSAL_ORIGIN)
      raise("left_rehearsal_origin");
  };
  const onGone = () => raise("page_closed");
  const listeners = [
    ["dialog", onDialog],
    ["domcontentloaded", onReload],
    ["framenavigated", onNavigate],
    ["close", onGone],
    ["crash", onGone],
  ] as const;
  page.context().on("page", onPage);
  for (const [event, listener] of listeners) page.on(event, listener);

  async function checkFrames() {
    for (const frame of page.frames()) {
      if (frame === page.mainFrame() || frame.isDetached()) continue;
      const address = frame.url();
      if (address !== "" && address !== "about:blank" && !isWalletHost(new URL(address)))
        stop("unexpected_frame");
      let exposed = true;
      try {
        exposed = await (await frame.frameElement()).evaluate(frameIsExposed);
      } catch {
        if (frame.isDetached()) continue;
      }
      if (exposed) stop("wallet_prompt_visible");
    }
  }
  return {
    /** Sets where the page may be. Only one planned move is allowed at a time. */
    expect(next: Place[], options: { inShell: boolean }) {
      places = next;
      inShell = options.inShell;
    },
    async check() {
      if (alarm) stop(alarm);
      if (page.isClosed()) stop("page_closed");
      const url = new URL(page.url());
      if (url.origin !== REHEARSAL_ORIGIN) stop("left_rehearsal_origin");
      if (url.search !== "" || !places.some((place) => place(url)))
        stop("unexpected_navigation");
      await checkFrames();
      if (await anyVisible(page.getByText(/^(choose your handle|your handle is ready)$/i)))
        stop("handle_prompt");
      if (await anyVisible(page.locator('[role="dialog"], [role="alertdialog"], dialog[open]')))
        stop("unexpected_prompt");
      if (await anyVisible(page.locator("[data-community-membership-slot]")))
        stop("membership_prompt");
      if (
        await anyVisible(
          page.getByRole("button", { name: /^(sign in|connect wallet|change wallet|get handle)$/i }),
        )
      )
        stop("identity_prompt");
      const shell = page.locator("[data-shell-auth]");
      if ((await shell.count()) > 0) {
        if ((await shell.nth(0).getAttribute("data-shell-auth")) !== "authenticated")
          stop("signed_in_state_lost");
      } else if (inShell) stop("signed_in_state_missing");
      if (alarm) stop(alarm);
    },
    release() {
      page.context().off("page", onPage);
      for (const [event, listener] of listeners) page.off(event, listener);
    },
  };
}

async function verifiedFiles(paths: Record<Track, string>): Promise<Record<Track, UploadFile>> {
  const read = async (track: Track): Promise<UploadFile> => {
    if (!isAbsolute(paths[track])) stop("file_path_not_absolute");
    const buffer = await readFile(paths[track]).catch(() => stop("file_unreadable"));
    if (
      buffer.byteLength !== QUIET_STEPS_R3.bytes ||
      createHash("sha256").update(buffer).digest("hex") !== QUIET_STEPS_R3.sha256[track]
    )
      stop("file_does_not_match_pin");
    // The checked bytes are what the page receives. The local name is not used.
    return { name: `quiet-steps-${track}.mp3`, mimeType: "audio/mpeg", buffer };
  };
  return {
    mix: await read("mix"),
    vocals: await read("vocals"),
    instrumental: await read("instrumental"),
  };
}

/**
 * Runs the community steps once. Stops return a result and leave the page open.
 * It throws RehearsalStop only when evidence cannot be started or kept.
 */
export async function runOwnerRehearsal(
  options: OwnerRehearsalOptions,
): Promise<OwnerRehearsalResult> {
  if (options.origin !== REHEARSAL_ORIGIN) stop("origin_not_allowed");
  if (!isAbsolute(options.evidenceDirectory)) stop("evidence_path_not_absolute");
  const { page, human } = options;
  const evidencePath = join(options.evidenceDirectory, "owner-rehearsal.jsonl");
  // "wx" refuses an existing file, so one evidence directory means one run.
  const journal: FileHandle = await open(evidencePath, "wx", 0o600).catch(() =>
    stop("evidence_not_started"),
  );
  const actions: Record<Action, ActionState> = {
    post: "not_attempted",
    enableDance: "not_attempted",
    verdict: "not_attempted",
  };
  const ids = {
    submissionId: null as string | null,
    postId: null as string | null,
    mediaId: null as string | null,
  };
  const note = async (event: string) => {
    const entry = { at: new Date().toISOString(), event, actions, ...ids };
    await journal.write(JSON.stringify(entry) + "\n").catch(() => stop("evidence_not_kept"));
    await journal.sync().catch(() => stop("evidence_not_kept"));
  };
  const guard = watch(page);

  /** Waits by reading the page. It never clicks while it waits. */
  async function until<T>(
    code: string,
    probe: () => Promise<T | null | false | undefined>,
    limit: number = LIMITS.step,
  ): Promise<T> {
    const deadline = Date.now() + limit;
    for (;;) {
      await guard.check();
      const value = await probe();
      if (value) return value;
      if (Date.now() >= deadline) stop(code);
      await pause(500);
    }
  }
  const ready = (locator: Locator, code: string) =>
    until(code, async () => {
      const found = await only(locator);
      return found && (await found.isEnabled()) ? found : null;
    });
  /** One click. An unclear result stops the run and is never clicked again. */
  async function clickOnce(locator: Locator, code: string, before?: () => Promise<void>) {
    // A trial checks that the control can be clicked. It does not click.
    await (await ready(locator, code)).click({ trial: true, timeout: LIMITS.click });
    await before?.();
    await guard.check();
    const target = (await only(locator)) ?? stop(code);
    await target.click({ timeout: LIMITS.click });
  }
  /** The click that changes something. The attempt is on disk before it happens. */
  async function actOnce(
    action: Action,
    locator: Locator,
    code: string,
    before?: () => Promise<void>,
  ) {
    if (actions[action] !== "not_attempted") stop("action_already_attempted");
    await clickOnce(locator, code, async () => {
      await before?.();
      actions[action] = "attempted_unconfirmed";
      await note(`${action}_attempt`);
    });
  }
  async function moveTo(from: Place, next: Place, inShell: boolean, click: () => Promise<void>) {
    guard.expect([from, next], { inShell: false });
    await click();
    await until("expected_page_not_reached", async () => next(new URL(page.url())));
    guard.expect([next], { inShell });
  }
  async function askHuman<K extends HumanStep>(
    step: K,
    facts: HumanSteps[K]["ask"],
    valid: (reply: HumanSteps[K]["reply"]) => boolean,
  ): Promise<HumanSteps[K]["reply"]> {
    await note(`${step}_asked`);
    const abort = new AbortController();
    const answer = human.ask(step, facts, abort.signal).then(
      (reply) => ({ reply }),
      () => ({ reply: { stop: true as const } }),
    );
    const deadline = Date.now() + LIMITS.human;
    try {
      for (;;) {
        // The page stays watched while a person is away from it.
        await guard.check();
        const done = await Promise.race([answer, pause(500)]);
        if (done) {
          const given = done.reply;
          if (!given || typeof given !== "object") stop("handoff_answer_invalid");
          if ("stop" in given) stop("stopped_by_operator");
          const reply = given as HumanSteps[K]["reply"];
          if (!valid(reply)) stop("handoff_answer_invalid");
          await guard.check();
          await note(`${step}_answered`);
          return reply;
        }
        if (Date.now() >= deadline) stop("handoff_timed_out");
      }
    } finally {
      abort.abort();
    }
  }
  async function attach(control: Locator, file: UploadFile, code: string) {
    const [chooser] = await Promise.all([
      page.waitForEvent("filechooser", { timeout: LIMITS.step + 2 * LIMITS.click }),
      clickOnce(control, code),
    ]);
    await guard.check();
    await chooser.setFiles(file);
  }
  async function enter(selector: string, value: string, code: string) {
    const field = await ready(page.locator(selector), code);
    await field.fill(value, { timeout: LIMITS.click });
    await field.press("Tab", { timeout: LIMITS.click });
    await until(code, async () => (await field.inputValue()) === value);
  }
  const button = (name: string) => page.getByRole("button", { name, exact: true });

  const community = atHash("#/community");
  const publish = atHash("#/publish");
  const posted = page.locator("[data-posted-song]");

  async function postOnce(files: Record<Track, UploadFile>) {
    const openComposer = page
      .locator('[aria-label="Community actions"]')
      .getByRole("button", { name: "Post", exact: true });
    await ready(openComposer, "post_not_available");
    if (
      (await page.locator("[data-pending-song]").count()) > 0 ||
      (await anyVisible(page.getByText(QUIET_STEPS_R3.title, { exact: true })))
    )
      stop("song_already_present");
    await moveTo(community, publish, true, () => clickOnce(openComposer, "post_not_available"));

    const entry = await until("song_entry_missing", async () => {
      for (const name of ["Post a song", "Add audio"])
        if (await only(button(name))) return button(name);
      return null;
    });
    await attach(entry, files.mix, "main_audio_not_attached");
    await ready(page.locator("#song-track-title"), "main_audio_not_attached");
    await until("main_audio_not_attached", async () => !(await only(button("Add audio"))));
    for (const track of ["instrumental", "vocals"] as const) {
      await attach(button(`Add audio for ${track}`), files[track], "stem_not_attached");
      await ready(button(`Remove ${track}`), "stem_not_attached");
    }
    await enter("#song-track-title", QUIET_STEPS_R3.title, "title_not_kept");
    await enter("#song-lyrics", QUIET_STEPS_R3.lyrics, "lyrics_not_kept");
    await clickOnce(page.locator("button[data-composer-forward]"), "next_not_available", async () => {
      // The page reads the file's own title late and could replace ours.
      if (
        (await page.locator("#song-track-title").inputValue()) !== QUIET_STEPS_R3.title ||
        (await page.locator("#song-lyrics").inputValue()) !== QUIET_STEPS_R3.lyrics
      )
        stop("song_details_changed");
    });
    await until(
      "upload_not_confirmed",
      async () => {
        if (await anyVisible(page.locator('[role="alert"]'))) stop("upload_reported_error");
        return (
          (await page.locator("#song-track-title").count()) === 0 &&
          (await only(page.getByText(QUIET_STEPS_R3.title, { exact: true }))) &&
          (await only(button("Post")))
        );
      },
      LIMITS.upload,
    );
    await actOnce("post", button("Post"), "final_post_not_available");
    const submissionId = await until(
      "post_not_confirmed",
      async () => {
        const shown = await only(posted);
        return shown && shown.getAttribute("data-posted-song");
      },
      LIMITS.post,
    );
    if (!/^[A-Za-z0-9_:.-]{1,128}$/.test(submissionId)) stop("submission_id_unexpected");
    ids.submissionId = submissionId;
    actions.post = "confirmed";
    await note("post_confirmed");
  }

  let missingSince: number | null = null;
  let unconfirmedSince: number | null = null;
  /** The status of our submission only. Any other song in its place is a stop. */
  async function songStatus(): Promise<string | null> {
    const shown = await only(posted);
    if (!shown) {
      missingSince ??= Date.now();
      if (Date.now() - missingSince > 15_000) stop("posted_song_not_shown");
      return null;
    }
    missingSince = null;
    if ((await shown.getAttribute("data-posted-song")) !== ids.submissionId)
      stop("submission_changed");
    const status = await shown.getAttribute("data-posted-song-status");
    if (!["uploading", "processing", "reconciling", "published"].includes(status ?? ""))
      stop("song_needs_attention");
    // The server parks the job here while it waits for a receipt, then continues
    // the same job by itself. The button is never clicked. Only a state that
    // does not clear needs a person.
    if (await only(button("Check and resume"))) {
      if (unconfirmedSince === null) {
        unconfirmedSince = Date.now();
        await note("publication_unconfirmed_wait");
      } else if (Date.now() - unconfirmedSince > LIMITS.unconfirmed)
        stop("publication_uncertain");
    } else unconfirmedSince = null;
    return status;
  }
  async function observeFundsThenPublication() {
    const waiting = page.getByRole("heading", {
      name: "Waiting for publishing funds.",
      exact: true,
    });
    await until(
      "funds_wait_not_seen",
      async () => {
        if ((await songStatus()) === "published") stop("published_without_funds_wait");
        return only(waiting);
      },
      LIMITS.fundsWait,
    );
    await note("funds_wait_seen");
    const submissionId = ids.submissionId!;
    await askHuman(
      "confirm-top-up",
      { submissionId },
      (reply) =>
        reply.toppedUpBySeparateProcess === true &&
        reply.coversSongAndFirstVerdict === true &&
        reply.submissionId === submissionId,
    );
    await until(
      "publication_still_pending",
      async () => (await songStatus()) === "published",
      LIMITS.publish,
    );
    const link = page.getByRole("link", { name: "View song", exact: true });
    const href = await (await ready(link, "song_link_missing")).getAttribute("href");
    ids.postId = /^\/#song-(0x[0-9a-f]{64})$/.exec(href ?? "")?.[1] ?? stop("song_link_unexpected");
    await note("same_submission_published");
    await moveTo(publish, atHash(`#song-${ids.postId}`), true, () =>
      clickOnce(link, "song_link_missing"),
    );
  }

  async function enableDance() {
    const setup = page.locator('section[aria-label="Dance setup"]');
    const enable = setup.getByRole("button", { name: "Enable Dance", exact: true });
    await actOnce("enableDance", enable, "enable_dance_not_available");
    await until(
      "enable_dance_not_confirmed",
      async () => {
        if (await anyVisible(setup.locator('[role="alert"]'))) stop("enable_dance_reported_error");
        const status = await only(setup.locator('[role="status"]'));
        return status && (await status.textContent())?.trim() === "Dance is enabled for this song.";
      },
      LIMITS.danceEnable,
    );
    actions.enableDance = "confirmed";
    await note("dance_enabled");
  }

  async function reviewOnce() {
    const postId = ids.postId!;
    const release = await askHuman(
      "release-review",
      { postId },
      (reply) =>
        reply.released === true &&
        typeof reply.mediaId === "string" &&
        /^[a-f0-9-]{36}$/.test(reply.mediaId),
    );
    const mediaId = (ids.mediaId = release.mediaId);
    const dance = page
      .locator('nav[aria-label="Song activities"]')
      .getByRole("link", { name: "Dance", exact: true });
    const href = await (await ready(dance, "dance_link_missing")).getAttribute("href");
    const target = new URL(href ?? "", page.url());
    const base = /^(\/dance\/[^/]+)\/posts\/(0x[0-9a-f]{64})$/.exec(target.pathname);
    if (target.origin !== REHEARSAL_ORIGIN || base?.[2] !== postId) stop("dance_link_unexpected");
    const dancePost = atPath(target.pathname);
    const queuePage = atPath(`${base![1]}/queue`);
    await moveTo(atHash(`#song-${postId}`), dancePost, false, () =>
      clickOnce(dance, "dance_link_missing"),
    );
    await moveTo(dancePost, queuePage, false, () =>
      clickOnce(page.locator("button[data-dance-open-queue]"), "review_queue_not_available"),
    );

    const surface = page.locator("[data-dance-owner]");
    const noError = async () => {
      if (await anyVisible(surface.locator('[role="alert"]'))) stop("review_reported_error");
    };
    const emptyQueue = page.getByText("No recordings are waiting for review.", { exact: true });
    const queue = page.locator('[data-dance-owner="queue"]');
    const choose = queue.getByRole("button", { name: "Review recording", exact: true });
    const exactlyOne = async () => {
      await noError();
      if (
        (await choose.count()) !== 1 ||
        (await anyVisible(queue.getByRole("button", { name: "More recordings", exact: true }))) ||
        (await anyVisible(queue.locator('[role="status"]')))
      )
        stop("review_queue_not_exactly_one");
    };
    await until("review_queue_not_loaded", async () => {
      await noError();
      if (await only(emptyQueue)) stop("designated_take_not_waiting");
      return (await queue.count()) === 1 && (await choose.count()) > 0;
    });
    await clickOnce(choose, "designated_take_not_waiting", exactlyOne);
    await clickOnce(button("Preview recording"), "preview_not_available", noError);

    const detail = page.locator('[data-dance-owner="detail"]');
    const video = detail.locator("video[data-dance-operator-video]");
    const isDesignated = async () => {
      await noError();
      const shown = (await only(video)) ?? stop("preview_not_shown");
      if ((await shown.getAttribute("src")) !== `/api/media/${mediaId}/playback`)
        stop("recording_is_not_the_designated_take");
    };
    await until("preview_not_shown", async () => {
      await noError();
      return only(video);
    });
    await isDesignated();
    await until("preview_not_loaded", () =>
      video.evaluate((element) => element.readyState >= 1 && element.error === null),
    );
    await note("designated_take_shown");
    const approval = await askHuman(
      "approve-verdict",
      { mediaId },
      (reply) =>
        reply.approved === true &&
        reply.mediaId === mediaId &&
        (reply.verdict === "pass" || reply.verdict === "not_passed"),
    );
    await note(`verdict_approved_${approval.verdict}`);

    // Hold on to the exact surface that shows the designated take. The page keeps
    // it while a verdict is sent. A remounted page is a different element, and
    // its first, unloaded view also looks like a queue without a detail.
    let judged: ElementHandle | null = null;
    await actOnce(
      "verdict",
      detail.getByRole("button", {
        name: approval.verdict === "pass" ? "Pass" : "Not passed",
        exact: true,
      }),
      "verdict_not_available",
      async () => {
        judged = (await detail.elementHandle()) ?? stop("preview_not_shown");
        await isDesignated();
      },
    );
    const readJudged = async () => {
      const state = await judged!.evaluate(readReviewSurface).catch(() => null);
      return state?.connected ? state : stop("verdict_unknown_page_replaced");
    };
    const chainWait = surface.getByText(
      "Waiting for chain confirmation. Retry the same decision in a moment.",
      { exact: true },
    );
    await until(
      "verdict_not_confirmed",
      async () => {
        const state = await readJudged();
        if (await anyVisible(chainWait)) {
          // Only chain publication gives this message, and that runs after the
          // decision is stored. The page suggests a retry. This never retries.
          await readJudged();
          actions.verdict = "stored_chain_pending";
          stop("verdict_stored_chain_pending");
        }
        if (await anyVisible(surface.locator('[role="alert"]'))) stop("verdict_reported_error");
        if (state.view !== "queue" || state.takes !== 0 || state.notices !== 0) return false;
        if (!(await only(emptyQueue))) return false;
        const still = await readJudged();
        return still.view === "queue" && still.takes === 0 && still.notices === 0;
      },
      LIMITS.verdict,
    );
    actions.verdict = "confirmed";
    await note(`verdict_accepted_${approval.verdict}`);
  }

  let outcome: OwnerRehearsalResult["outcome"] = "stopped";
  let code = "unexpected_error";
  try {
    const files = await verifiedFiles(options.files);
    guard.expect([community], { inShell: true });
    await guard.check();
    if ((await page.evaluate(() => (globalThis as any).innerWidth as number)) < 1024)
      stop("desktop_window_required");
    await askHuman(
      "confirm-start",
      {},
      (reply) =>
        reply.intendedOwnerSignedIn === true &&
        reply.publisherEmpty === true &&
        reply.noEarlierAttempt === true &&
        (reply.handle === "names_not_configured" || reply.handle === "handle_already_settled"),
    );
    await postOnce(files);
    await observeFundsThenPublication();
    await enableDance();
    await reviewOnce();
    outcome = "completed";
    code = "completed";
  } catch (error) {
    // Other errors can quote the page, so only the fixed codes are kept.
    if (error instanceof RehearsalStop) code = error.code;
  } finally {
    guard.release();
    try {
      await note(`${outcome}:${code}`);
    } finally {
      await journal.close();
    }
  }
  return { outcome, code, actions, ...ids, evidencePath };
}
