// Solid lifecycle edge for the Karaoke capture controller. Adapted from
// pirate-web-solid 667a6f22 scoring/use-karaoke-scoring-session.ts: the
// microphone borrows the playback graph's AudioContext, the AudioWorklet is
// bundled as a module URL, context suspension pauses capture and latches a
// tap-to-continue recovery, and a closed context aborts the take. The take
// opens the operator's ticket socket instead of a centralized session.
// Reconciled against selected c7cb87835a1858a1955c820b03d566365e6d42db
// scoring/use-karaoke-scoring-session.ts: the same lifecycle edge and recovery
// generation guards, with operator-ticket identity replacing central sessions.
// The protected capture-controller retains the independently owned orchestrator.
// See docs/archive/handoffs/karaoke-capture-handoff.md and docs/archive/lanes/v1/v1-learning-surface-correction-20261111.md.
import {
  createEffect,
  createMemo,
  createSignal,
  onCleanup,
  type Accessor,
} from "solid-js";
import {
  createKaraokeCaptureController,
  type KaraokeCaptureController,
  type KaraokeCaptureState,
} from "../../../../packages/karaoke/capture-controller.ts";
import { KaraokeMicCapture } from "../../../../packages/karaoke/mic-capture.ts";
import {
  KaraokeOperatorAudioClient,
  type KaraokeOperatorSocket,
} from "../../../../packages/karaoke/operator-audio-client.ts";
import { createBrowserMicCaptureDeps } from "./mic-capture-browser.ts";
import {
  KaraokePlaybackGraph,
  type KaraokePlaybackInterruption,
} from "./playback-graph.ts";
import { acquireScreenWakeLock } from "../wake-lock.ts";
// A TypeScript AudioWorklet must be bundled as a module URL, or addModule
// receives an uncompiled data URL in the built application.
import workletModuleUrl from "./capture-processor.ts?worker&url";

export interface UseKaraokeCaptureOptions {
  enabled: boolean;
  ticketId: string;
  /** Opens the operator's /attempt socket for the ticket, proof included. */
  openSocket: () => KaraokeOperatorSocket;
  onMessage?: (message: Record<string, unknown>) => void;
  workletModuleUrl?: URL | string;
}
export interface KaraokeCaptureControls {
  attachPlaybackElement(element: HTMLAudioElement | null): void;
  resumePlayback(): Promise<boolean>;
  start(songMs: number): Promise<void>;
  noteTime(songMs: number): void;
  notePlay(songMs: number): void;
  notePause(songMs: number): void | Promise<void>;
  noteSeek(songMs: number): void;
  noteFinish(songMs: number): void | Promise<void>;
  stop(): void;
  abort(code: string): void;
  reconnect(): boolean;
  /** Sends another operator frame, such as a segment purchase, while live. */
  send(frame: Record<string, unknown>): boolean;
}
export interface UseKaraokeCaptureResult {
  playbackGraph: KaraokePlaybackGraph;
  playbackInterrupted: Accessor<boolean>;
  state: Accessor<KaraokeCaptureState | null>;
  readyFor(ticketId: string): boolean;
  controls: KaraokeCaptureControls;
}

/** The c7 scoring hook's construction seam, retained for actual controller doubles. */
export interface KaraokeCaptureConstruction {
  createController: typeof createKaraokeCaptureController;
  createPlaybackGraph: (
    onInterrupted: KaraokePlaybackInterruption,
  ) => KaraokePlaybackGraph;
}
const browserConstruction: KaraokeCaptureConstruction = {
  createController: createKaraokeCaptureController,
  createPlaybackGraph: (onInterrupted) =>
    new KaraokePlaybackGraph(undefined, onInterrupted),
};

export function useKaraokeCapture(
  options: UseKaraokeCaptureOptions,
  construction: KaraokeCaptureConstruction = browserConstruction,
): UseKaraokeCaptureResult {
  const [state, setState] = createSignal<KaraokeCaptureState | null>(null);
  // The child audio element can detach while its capture owner stays mounted.
  const [playbackInterrupted, setPlaybackInterrupted] = createSignal(false, { ownedWrite: true });
  let recoveryGeneration = 0;
  const onInterrupted: KaraokePlaybackInterruption = (
    songMs,
    contextState,
    alreadyPaused,
  ) => {
    recoveryGeneration += 1;
    const status = currentController?.getState().status;
    if (!alreadyPaused) void currentController?.notePause(songMs);
    if (contextState === "closed") {
      setPlaybackInterrupted(false);
      if (
        ["requesting-mic", "connecting", "active", "reconnecting"].includes(
          status ?? "",
        )
      )
        currentController?.abort("karaoke_audio_closed");
    } else if (["active", "reconnecting"].includes(status ?? "")) {
      setPlaybackInterrupted(true);
    }
  };
  const playbackGraph = construction.createPlaybackGraph(onInterrupted);
  onCleanup(() => {
    recoveryGeneration += 1;
    playbackGraph.dispose();
  });
  let playbackElement: HTMLAudioElement | null = null;
  let currentController: KaraokeCaptureController | null = null;
  let controllerTicketId: string | null = null;
  const enabledTicketId = createMemo(() =>
    options.enabled ? options.ticketId : null,
  );
  const wakeLockNeeded = createMemo(() => {
    const status = state()?.status;
    return (
      status === "requesting-mic" ||
      status === "connecting" ||
      status === "reconnecting" ||
      status === "active"
    );
  });
  createEffect(wakeLockNeeded, (needed) => {
    if (!needed) return;
    const lock = acquireScreenWakeLock();
    return () => lock.release();
  });
  createEffect(enabledTicketId, (ticketId) => {
    if (!ticketId) {
      recoveryGeneration += 1;
      currentController = null;
      controllerTicketId = null;
      setState(null);
      return;
    }
    const controller = construction.createController({
      createCaptureEngine: ({ onChunk, onError }) =>
        new KaraokeMicCapture({
          deps: createBrowserMicCaptureDeps(
            options.workletModuleUrl ??
              new URL(workletModuleUrl, import.meta.url),
            () => playbackGraph.acquire(),
          ),
          onChunk,
          onError,
        }),
      createClient: (hooks) =>
        new KaraokeOperatorAudioClient({
          ...hooks,
          ticketId,
          openSocket: options.openSocket,
        }),
      deferCaptureUntilPlaying: true,
      getPlaybackPosition: () =>
        playbackElement
          ? {
              songMs: playbackElement.currentTime * 1000,
              playbackRate: playbackElement.playbackRate,
            }
          : null,
      onMessage: (message) => options.onMessage?.(message),
    });
    currentController = controller;
    controllerTicketId = ticketId;
    setState(controller.getState());
    const unsubscribe = controller.subscribe((next) => {
      if (next.status !== "active") recoveryGeneration += 1;
      setState(next);
    });
    return () => {
      recoveryGeneration += 1;
      unsubscribe();
      controller.dispose();
      if (currentController === controller) {
        currentController = null;
        controllerTicketId = null;
      }
    };
  });
  const controls: KaraokeCaptureControls = {
    reconnect: () => currentController?.reconnect() ?? false,
    attachPlaybackElement: (element) => {
      if (element !== playbackElement) recoveryGeneration += 1;
      playbackElement = element;
      playbackGraph.attach(element);
      if (!element) setPlaybackInterrupted(false);
    },
    resumePlayback: async () => {
      const controller = currentController;
      const element = playbackElement;
      const request = ++recoveryGeneration;
      if (!controller || !element || controller.getState().status !== "active")
        return false;
      // Resume inside the gesture; capture still waits for notePlay.
      const running = await playbackGraph.resume();
      if (
        !running ||
        request !== recoveryGeneration ||
        currentController !== controller ||
        playbackElement !== element ||
        controller.getState().status !== "active" ||
        !playbackGraph.isRunning()
      )
        return false;
      setPlaybackInterrupted(false);
      return true;
    },
    abort: (code) => {
      recoveryGeneration += 1;
      setPlaybackInterrupted(false);
      currentController?.abort(code);
    },
    noteFinish: (songMs) => {
      recoveryGeneration += 1;
      setPlaybackInterrupted(false);
      return currentController?.noteFinish(songMs);
    },
    notePause: (songMs) => currentController?.notePause(songMs),
    notePlay: (songMs) => {
      if (playbackInterrupted() && !playbackGraph.isRunning()) return;
      setPlaybackInterrupted(false);
      currentController?.notePlay(songMs);
    },
    noteSeek: (songMs) => currentController?.noteSeek(songMs),
    noteTime: (songMs) => {
      playbackGraph.checkState();
      currentController?.noteTime(songMs);
    },
    start: (songMs) => {
      recoveryGeneration += 1;
      setPlaybackInterrupted(false);
      return (
        currentController?.start(songMs) ??
        Promise.reject(
          new Error("The microphone connection is not prepared. Try again."),
        )
      );
    },
    stop: () => {
      recoveryGeneration += 1;
      setPlaybackInterrupted(false);
      currentController?.stop();
    },
    send: (frame) => currentController?.send(frame) ?? false,
  };
  return {
    controls,
    playbackInterrupted,
    state,
    playbackGraph,
    readyFor: (ticketId) =>
      controllerTicketId === ticketId && currentController !== null,
  };
}
