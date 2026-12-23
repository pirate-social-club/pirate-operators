// Attended community-page drive for the launch. Importing this does nothing.
//
// The address and the song come from the reviewed plan, the publisher is already
// funded, and the run ends when the song is published. This file has no code that
// can enable Dance, open a recording or give a verdict.
//
// It runs on a Page that is already open in the held window, after the owner
// signed in. It never opens or attaches to a browser, signs in, signs, funds,
// calls an API, or reads cookies or storage. It clicks a fixed list of ordinary
// page controls, each at most once per run, and never retries. Any identity,
// wallet, handle or navigation surprise stops it.
import { createHash } from "node:crypto";
import { open, readFile, type FileHandle } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import { readMp3Probe } from "../packages/moderation/mp3-windows.ts";

export type Track = "mix" | "vocals" | "instrumental";
export interface LaunchSong {
  title: string;
  lyrics: string;
  files: Record<Track, { bytes: number; sha256: string }>;
}

const MINUTE = 60_000;
const LIMITS = {
  step: MINUTE,
  click: 5_000,
  upload: 10 * MINUTE,
  /** The final Post rereads the upload, seals it and reads the job first. */
  post: 3 * MINUTE,
  publish: 20 * MINUTE,
  /** How long the server may take to settle an unconfirmed step by itself. */
  unconfirmed: 5 * MINUTE,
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
  getAttribute(name: string): Promise<string | null>;
  getByRole(role: any, options?: { name?: string | RegExp; exact?: boolean }): Locator;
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

export interface StartReply {
  intendedOwnerSignedIn: true;
  publisherFunded: true;
  noEarlierAttempt: true;
  /** Checked for this community and account before the owner's session. */
  handle: "names_not_configured" | "handle_already_settled";
}
/** The one question before the first click. Dismiss it if the signal aborts. */
export interface StartHandoff {
  ask(facts: Record<never, never>, signal: AbortSignal): Promise<StartReply | { stop: true }>;
}

export interface LaunchDriveOptions {
  /** The exact HTTPS origin from the verified plan. */
  origin: string;
  song: LaunchSong;
  page: OwnerPage;
  human: StartHandoff;
  /** Absolute paths to the three files the plan pins. */
  files: Record<Track, string>;
  /** Existing absolute directory that holds no earlier evidence file. */
  evidenceDirectory: string;
}
/** attempted_unconfirmed: the click may have taken effect. */
export type ActionState = "not_attempted" | "attempted_unconfirmed" | "confirmed";
export interface LaunchDriveResult {
  outcome: "completed" | "stopped";
  /** A fixed code. Never page text or an underlying error message. */
  code: string;
  actions: { post: ActionState };
  submissionId: string | null;
  postId: string | null;
  evidencePath: string;
}

export class LaunchStop extends Error {
  readonly code: string;
  constructor(code: string) {
    super(code);
    this.name = "LaunchStop";
    this.code = code;
  }
}
function stop(code: string): never {
  throw new LaunchStop(code);
}
const pause = (ms: number) => new Promise<void>((done) => setTimeout(done, ms));
const isWalletHost = (url: URL) =>
  url.protocol === "https:" &&
  (url.hostname === "megaeth.com" || url.hostname.endsWith(".megaeth.com"));

type Place = (url: URL) => boolean;
const atHash = (hash: string): Place => (url) => url.pathname === "/" && url.hash === hash;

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
function watch(page: OwnerPage, origin: string) {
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
    if (frame === page.mainFrame() && new URL(frame.url()).origin !== origin) raise("left_launch_origin");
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
      if (url.origin !== origin) stop("left_launch_origin");
      if (url.search !== "" || !places.some((place) => place(url)))
        stop("unexpected_navigation");
      await checkFrames();
      if (await anyVisible(page.getByText(/^(choose your handle|your handle is ready\.?)$/i)))
        stop("handle_prompt");
      if (await anyVisible(page.locator('[role="dialog"], [role="alertdialog"], dialog[open]')))
        stop("unexpected_prompt");
      if (await anyVisible(page.locator("[data-community-membership-slot]")))
        stop("membership_prompt");
      if (
        await anyVisible(
          page.getByRole("button", { name: /^(sign in|connect wallet|change wallet|claim handle)$/i }),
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

/** Reads the three files and stops unless each one is exactly the pinned one and a whole MP3. */
export async function verifiedFiles(song: LaunchSong, paths: Record<Track, string>): Promise<Record<Track, UploadFile>> {
  const read = async (track: Track): Promise<UploadFile> => {
    if (!isAbsolute(paths[track])) stop("file_path_not_absolute");
    const buffer = await readFile(paths[track]).catch(() => stop("file_unreadable"));
    if (
      buffer.byteLength !== song.files[track].bytes ||
      createHash("sha256").update(buffer).digest("hex") !== song.files[track].sha256
    )
      stop("file_does_not_match_pin");
    // The composer accepts MP3 only, and the label below would hide another format from it.
    // The probe and both limits are the ones the release applies to each stem.
    await readMp3Probe(new Blob([buffer]).stream(), 3_600_000, AbortSignal.timeout(30_000))
      .catch(() => stop("file_not_mp3"));
    // The checked bytes are what the page receives. The local name is not used.
    return { name: `launch-${track}.mp3`, mimeType: "audio/mpeg", buffer };
  };
  return {
    mix: await read("mix"),
    vocals: await read("vocals"),
    instrumental: await read("instrumental"),
  };
}

/**
 * Posts the song once and watches it publish. Stops return a result and leave the
 * page open. It throws LaunchStop only when evidence cannot be started or kept.
 */
export async function runLaunchDrive(options: LaunchDriveOptions): Promise<LaunchDriveResult> {
  const { origin, song, page, human } = options;
  if (!origin.startsWith("https://") || new URL(origin).origin !== origin) stop("origin_not_allowed");
  if (!isAbsolute(options.evidenceDirectory)) stop("evidence_path_not_absolute");
  const evidencePath = join(options.evidenceDirectory, "launch-drive.jsonl");
  // "wx" refuses an existing file, so one evidence directory means one run.
  const journal: FileHandle = await open(evidencePath, "wx", 0o600).catch(() =>
    stop("evidence_not_started"),
  );
  const actions: LaunchDriveResult["actions"] = { post: "not_attempted" };
  const ids = { submissionId: null as string | null, postId: null as string | null };
  const note = async (event: string) => {
    const entry = { at: new Date().toISOString(), event, actions, ...ids };
    await journal.write(JSON.stringify(entry) + "\n").catch(() => stop("evidence_not_kept"));
    await journal.sync().catch(() => stop("evidence_not_kept"));
  };
  const guard = watch(page, origin);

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
  async function askToStart() {
    await note("confirm-start_asked");
    const abort = new AbortController();
    const answer = human.ask({}, abort.signal).then(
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
          const { reply } = done;
          if (!reply || typeof reply !== "object") stop("handoff_answer_invalid");
          if ("stop" in reply) stop("stopped_by_operator");
          if (
            reply.intendedOwnerSignedIn !== true ||
            reply.publisherFunded !== true ||
            reply.noEarlierAttempt !== true ||
            (reply.handle !== "names_not_configured" && reply.handle !== "handle_already_settled")
          )
            stop("handoff_answer_invalid");
          await guard.check();
          await note("confirm-start_answered");
          return;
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
      (await anyVisible(page.getByText(song.title, { exact: true })))
    )
      stop("song_already_present");
    guard.expect([community, publish], { inShell: false });
    await clickOnce(openComposer, "post_not_available");
    await until("expected_page_not_reached", async () => publish(new URL(page.url())));
    guard.expect([publish], { inShell: true });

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
    await enter("#song-track-title", song.title, "title_not_kept");
    await enter("#song-lyrics", song.lyrics, "lyrics_not_kept");
    await clickOnce(page.locator("button[data-composer-forward]"), "next_not_available", async () => {
      // The page reads the file's own title late and could replace ours.
      if (
        (await page.locator("#song-track-title").inputValue()) !== song.title ||
        (await page.locator("#song-lyrics").inputValue()) !== song.lyrics
      )
        stop("song_details_changed");
    });
    await until(
      "upload_not_confirmed",
      async () => {
        if (await anyVisible(page.locator('[role="alert"]'))) stop("upload_reported_error");
        return (
          (await page.locator("#song-track-title").count()) === 0 &&
          (await only(page.getByText(song.title, { exact: true }))) &&
          (await only(button("Post")))
        );
      },
      LIMITS.upload,
    );
    if (actions.post !== "not_attempted") stop("action_already_attempted");
    await clickOnce(button("Post"), "final_post_not_available", async () => {
      // The attempt is on disk before the click happens.
      actions.post = "attempted_unconfirmed";
      await note("post_attempt");
    });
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
    // the same job by itself. The page shows that wait as ordinary publishing,
    // so it is read from the status. Only a wait that does not clear needs a
    // person.
    if (status === "reconciling") {
      if (unconfirmedSince === null) {
        unconfirmedSince = Date.now();
        await note("publication_unconfirmed_wait");
      } else if (Date.now() - unconfirmedSince > LIMITS.unconfirmed)
        stop("publication_uncertain");
    } else unconfirmedSince = null;
    return status;
  }
  async function observePublication() {
    const waiting = page.getByRole("heading", { name: "Waiting for publishing funds.", exact: true });
    let fundsWaitNoted = false;
    await until(
      "publication_still_pending",
      async () => {
        if ((await songStatus()) === "published") return true;
        // The publisher was funded before this run, so keep the fact for the readback.
        if (!fundsWaitNoted && (await anyVisible(waiting))) {
          fundsWaitNoted = true;
          await note("funds_wait_seen");
        }
        return false;
      },
      LIMITS.publish,
    );
    const link = page.getByRole("link", { name: "View song", exact: true });
    // Read only. The link is not opened.
    const href = await (await ready(link, "song_link_missing")).getAttribute("href");
    ids.postId = /^\/#song-(0x[0-9a-f]{64})$/.exec(href ?? "")?.[1] ?? stop("song_link_unexpected");
    await note("same_submission_published");
  }

  let outcome: LaunchDriveResult["outcome"] = "stopped";
  let code = "unexpected_error";
  try {
    const files = await verifiedFiles(song, options.files);
    guard.expect([community], { inShell: true });
    await guard.check();
    if ((await page.evaluate(() => (globalThis as any).innerWidth as number)) < 1024)
      stop("desktop_window_required");
    await askToStart();
    await postOnce(files);
    await observePublication();
    outcome = "completed";
    code = "completed";
  } catch (error) {
    // Other errors can quote the page, so only the fixed codes are kept.
    if (error instanceof LaunchStop) code = error.code;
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
