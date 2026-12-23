// Miniflare for local tests and harnesses. Since version 5 it takes Cloudflare
// config objects and keeps all state below one directory. The callers here
// describe Workers with the flat version 4 options, and an installed site keeps
// its database and objects in separate directories, so this translates both.
import { mkdirSync, mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { convertV4MiniflareOptions, Miniflare as UpstreamMiniflare, type V4MiniflareOptions } from "miniflare";

export { CoreHeaders, Request, Response } from "miniflare";

/** Where one kind of state lives. Without a directory it ends with the instance. */
type Persistence = { d1Persist?: string | false; r2Persist?: string | false; durableObjectsPersist?: string | false };
type LocalOptions = V4MiniflareOptions & Persistence;

const directories = { d1Persist: "d1", r2Persist: "r2", durableObjectsPersist: "do" } as const;

/** Miniflare's one state directory, whose entries lead to the given directories. */
class State {
  root: string | undefined;

  options({ d1Persist, r2Persist, durableObjectsPersist, ...options }: LocalOptions) {
    for (const [key, given] of Object.entries({ d1Persist, r2Persist, durableObjectsPersist })) {
      if (!given) continue;
      this.root ??= mkdtempSync(join(tmpdir(), "local-miniflare-"));
      mkdirSync(given, { recursive: true });
      symlinkSync(resolve(given), join(this.root, directories[key as keyof typeof directories]));
    }
    return convertV4MiniflareOptions({
      ...(options as V4MiniflareOptions),
      ...(this.root ? { resourcePersistencePath: this.root } : {}),
    });
  }

  remove() {
    // Removes the links, not what they lead to.
    if (this.root) rmSync(this.root, { recursive: true, force: true });
    this.root = undefined;
  }
}

export class Miniflare extends UpstreamMiniflare {
  readonly #state: State;

  constructor(options: LocalOptions) {
    const state = new State();
    super(state.options(options));
    this.#state = state;
  }

  /** setOptions for the flat options; the inherited method takes config objects. */
  async replaceOptions(options: LocalOptions) {
    // The running instance uses the old directory until the new options hold.
    const previous = this.#state.root;
    this.#state.root = undefined;
    await super.setOptions(this.#state.options(options));
    if (previous) rmSync(previous, { recursive: true, force: true });
  }

  override async dispose() {
    try {
      await super.dispose();
    } finally {
      this.#state.remove();
    }
  }
}
