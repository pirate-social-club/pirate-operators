import {
  createEffect,
  createRoot,
  createSignal,
  getOwner,
  onCleanup,
  runWithOwner,
} from "solid-js";
import {
  communityAuthorityKey,
  createCommunityComposerRuntime,
  type CommunityComposerRuntime,
  type CommunityRuntimeOptions,
} from "./community-composer-runtime.ts";

export interface CommunityComposerScopeOptions
  extends CommunityRuntimeOptions {
  /** True while the host is still resolving boot, session, or profile state. */
  loading?: () => boolean;
}

/** Application construction only; never call from a prop getter or renderer. */
export function createCommunityComposerScope(
  options: CommunityComposerScopeOptions,
) {
  if (!getOwner())
    throw new Error(
      "Construct the composer scope under the application Solid owner.",
    );
  const scope = createRoot((disposeRoot) => {
    const applicationOwner = getOwner()!;
    const [saved, setSaved] = createSignal<CommunityComposerRuntime | null>(
      null,
      { ownedWrite: true },
    );
    const [blockedKey, setBlockedKey] = createSignal<string | null>(null, {
      ownedWrite: true,
    });
    let disposed = false,
      blockedAuthority: string | null = null;
    let currentRuntime: CommunityComposerRuntime | null = null;
    const runtime = () => {
      saved(); // Reactive notification; the custody pointer itself is immediate.
      const current = currentRuntime;
      return !disposed && current?.active() ? current : null;
    };
    const invalidate = () => {
      blockedAuthority = communityAuthorityKey(options.current());
      setBlockedKey(blockedAuthority);
      currentRuntime?.invalidate();
    };
    createEffect(
      // A new value each time, so this runs again on every change of what
      // `current()` reads, also when the key comes out as before.
      () => ({ key: communityAuthorityKey(options.current()) }),
      ({ key }) => {
        const previous = currentRuntime;
        if (previous?.authority === key) return;
        previous?.dispose();
        currentRuntime = null;
        setSaved(null);
        if (!disposed && key && key !== blockedAuthority) {
          // Solid 2 apply callbacks are not component construction scopes.
          const next = runWithOwner(applicationOwner, () => {
            // The profile can start reading again in the flush that offered the
            // account, which leaves none to build from, and throwing here would
            // stop the whole page. Look from under the owner, as the build does:
            // a bare callback still sees the account while that write is on its
            // way. The write brings this effect back when it lands.
            if (communityAuthorityKey(options.current()) !== key) return null;
            blockedAuthority = null;
            setBlockedKey(null);
            return createCommunityComposerRuntime(options);
          });
          if (!next) return;
          currentRuntime = next;
          setSaved(next);
        }
      },
    );
    const dispose = () => {
      if (disposed) return;
      disposed = true;
      currentRuntime?.dispose();
      currentRuntime = null;
      disposeRoot();
    };
    onCleanup(() => {
      disposed = true;
      currentRuntime?.dispose();
      currentRuntime = null;
    });
    const loading = () => {
      if (disposed || runtime() || saved()?.fault()) return false;
      const blocked = blockedKey();
      const key = communityAuthorityKey(options.current());
      if (blocked !== null && (key === null || key === blocked)) return false;
      return Boolean(options.loading?.());
    };
    return {
      runtime,
      loading,
      status: () =>
        runtime()?.fault() ??
        (saved()?.active()
          ? null
          : loading()
            ? "Loading composer…"
            : "Reconnect your private community profile before opening the composer."),
      items: () => runtime()?.items() ?? [],
      count: () => runtime()?.items().length ?? 0,
      viewClosed: () => saved()?.viewClosed(),
      openStatus: (id: string) => runtime()?.openStatus(id) ?? false,
      check: (id: string) => runtime()?.check(id),
      retry: (id: string) => runtime()?.retry(id),
      dismiss: (id: string) => runtime()?.dismiss(id),
      invalidate,
      dispose,
    };
  });
  onCleanup(scope.dispose);
  return scope;
}
export type CommunityComposerScope = ReturnType<
  typeof createCommunityComposerScope
>;
