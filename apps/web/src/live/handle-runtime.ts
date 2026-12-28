import { createEffect, onCleanup } from "solid-js";
import {
  createHandleStep,
  needsHandle,
  type HandleStepState,
} from "../shell/handle-step.ts";
import { createPirateNamesHttp } from "../shell/pirate-names.ts";
import type {
  ProfileControllerState,
  ProfileIdentity,
} from "../shell/profiles/controller.ts";
import {
  createHandleDisplayNameSync,
  type HandleDisplayNameSyncController,
} from "../shell/profiles/handle-display-name.ts";

const handleOfferedKey = (owner: string) => "pirate.handle-offered/1:" + owner;

export interface HandleDisplayNameInput {
  communityId: string;
  identity: ProfileIdentity | null;
  handleOwner: string | null;
  handle: HandleStepState;
  profile: ProfileControllerState;
}

export function createHandleRuntime(options: {
  owner: () => string | null;
  csrf: () => string | null;
  changed: (state: HandleStepState) => void;
  state: () => HandleStepState;
  publicFlow: () => boolean;
  onDisplayNameSynced: () => void;
  displayNameInput: () => HandleDisplayNameInput;
  controller: () => HandleDisplayNameSyncController | undefined;
}) {
  const handleStep = createHandleStep({
    owner: options.owner,
    names: createPirateNamesHttp({
      fetch: (input, init) => fetch(input, init),
      csrf: options.csrf,
    }),
    newKey: () => crypto.randomUUID(),
    changed: options.changed,
    offered: (owner) => {
      try {
        return localStorage.getItem(handleOfferedKey(owner)) !== null;
      } catch {
        return true;
      }
    },
    markOffered: (owner) => {
      try {
        localStorage.setItem(handleOfferedKey(owner), "1");
      } catch {
        /* offer stays once per load */
      }
    },
  });
  createEffect(
    () => [options.publicFlow(), needsHandle(options.state())] as const,
    ([flow, needed]) => {
      if (flow && needed) void handleStep.open("required");
      else if (!flow) handleStep.release();
    },
  );
  const handleDisplayNameSync = createHandleDisplayNameSync({
    onSynced: options.onDisplayNameSynced,
  });
  createEffect(options.displayNameInput, (input) => {
    void handleDisplayNameSync.sync({
      ...input,
      controller: options.controller(),
    });
  });
  onCleanup(() => {
    handleStep.dispose();
    handleDisplayNameSync.reset();
  });
  return {
    sync: handleStep.sync,
    open: handleStep.open,
    input: handleStep.input,
    submit: handleStep.submit,
    close: handleStep.close,
    resetDisplayNameSync: () => handleDisplayNameSync.reset(),
    dispose: () => {
      handleStep.dispose();
      handleDisplayNameSync.reset();
    },
  };
}

export type HandleRuntime = ReturnType<typeof createHandleRuntime>;
