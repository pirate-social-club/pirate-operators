import type { JSX } from "@solidjs/web";
import { createEffect, createSignal, Errored, Loading, onCleanup, Show } from "solid-js";
import { ErrorState } from "./error-state.tsx";

/** Turns true only after `pending` stays true past `delayMs` so fast loads do
 * not flash a spinner while slow lines show feedback on the tapped control. */
export function createDelayedLoading(pending: () => boolean, delayMs = 300) {
  const [showing, setShowing] = createSignal(false, { ownedWrite: true });
  createEffect(pending, (waiting) => {
    if (!waiting) {
      setShowing(false);
      return;
    }
    const timer = setTimeout(() => setShowing(true), delayMs);
    onCleanup(() => clearTimeout(timer));
  });
  return showing;
}

/** Restores keyboard focus to an opener element after a failed/closed overlay
 * unmounts, skipping elements that have left the document. */
export function restoreFocus(target: HTMLElement | undefined) {
  queueMicrotask(() => {
    if (target?.isConnected) target.focus({ preventScroll: true });
  });
}

export interface DeferredFeatureErrorProps {
  /** Human-readable name of the deferred feature (e.g. "Song composer", "Wallet"). */
  feature: string;
  /** Optional custom description explaining the failure and reload action. */
  description?: string;
  /** Explicit user-initiated reload action. Defaults to window.location.reload(). */
  onReload?: () => void;
  /** Optional navigation escape hatch so ordinary routes remain usable. */
  exitLabel?: string;
  exitHref?: string;
  onExit?: () => void;
  /** Render inside a `<main>` landmark when the feature owns the main surface. */
  asMain?: boolean;
  class?: string;
}

/**
 * Shared feature-local recovery view for deferred code-split routes and panels.
 * Uses an explicit user-initiated reload so a poisoned browser ESM module map or
 * stale chunk hash can fetch a working build while preserving the current route,
 * without automatic reload loops or mutation replay.
 */
export function DeferredFeatureError(props: DeferredFeatureErrorProps) {
  const reload = () => {
    if (props.onReload) props.onReload();
    else window.location.reload();
  };
  const secondaryAction = () =>
    props.exitLabel && (props.onExit || props.exitHref)
      ? {
          label: props.exitLabel,
          href: props.exitHref,
          onClick: props.onExit,
        }
      : undefined;
  const content = () => (
    <ErrorState
      error
      tone="retryable"
      headingLevel={props.asMain ? "h1" : "h2"}
      title={`${props.feature} could not be loaded`}
      description={
        props.description ??
        "Reload to continue."
      }
      primaryAction={{
        label: "Reload page",
        onClick: reload,
      }}
      secondaryAction={secondaryAction()}
    />
  );

  return (
    <Show
      when={props.asMain}
      fallback={
        <div
          class={props.class ?? "mx-auto flex w-full max-w-lg flex-col px-5 py-8"}
          data-deferred-feature-error=""
        >
          {content()}
        </div>
      }
    >
      <main
        class={props.class ?? "mx-auto flex w-full max-w-lg flex-col px-5 py-8"}
        data-deferred-feature-error=""
      >
        {content()}
      </main>
    </Show>
  );
}

export interface DeferredFeatureBoundaryProps extends DeferredFeatureErrorProps {
  /** Loading fallback rendered while the lazy module or stylesheet is pending. */
  loadingFallback?: JSX.Element;
  /** Optional label for the default loading status when loadingFallback is omitted. */
  loadingLabel?: string;
  /** Optional callback invoked when the boundary catches a load/render error. */
  onError?: (err: unknown) => void;
  /** Suppresses the error overlay while an underlying flow (such as in-flight
   * sign-in verification) must remain unobstructed. */
  suppressError?: boolean;
  children: JSX.Element;
}

/**
 * Combines Solid 2 `<Errored>` and `<Loading>` for deferred feature mounts so
 * chunk, shared-dependency, or stylesheet load failures never escape as uncaught
 * errors or blank screens.
 */
export function DeferredFeatureBoundary(props: DeferredFeatureBoundaryProps) {
  const defaultLoading = () => (
    <div
      class={props.class ?? "mx-auto flex w-full max-w-lg flex-col px-5 py-8"}
      role="status"
    >
      <p class="text-sm text-muted-foreground">
        {props.loadingLabel ?? `Loading ${props.feature.toLowerCase()}…`}
      </p>
    </div>
  );

  return (
    <Errored
      fallback={(err) => {
        props.onError?.(err());
        return (
          <Show when={!props.suppressError}>
            <DeferredFeatureError
              feature={props.feature}
              description={props.description}
              onReload={props.onReload}
              exitLabel={props.exitLabel}
              exitHref={props.exitHref}
              onExit={props.onExit}
              asMain={props.asMain}
              class={props.class}
            />
          </Show>
        );
      }}
    >
      <Loading
        fallback={
          props.loadingFallback !== undefined
            ? props.loadingFallback
            : defaultLoading()
        }
      >
        {props.children}
      </Loading>
    </Errored>
  );
}
