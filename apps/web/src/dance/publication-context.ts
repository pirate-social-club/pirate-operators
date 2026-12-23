import { createContext } from "solid-js";

// The live shell supplies installation readiness. A private take can always
// be submitted for review even when the publication service is detached.
export const DancePublicationAvailable = createContext<() => boolean>(() => true);

/** Whose owner checks a dance that was sent. */
export const DanceCommunityName = createContext<() => string | undefined>(() => undefined);
