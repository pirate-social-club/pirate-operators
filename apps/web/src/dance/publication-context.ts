import { createContext } from "solid-js";

// The live shell supplies installation readiness. A private take can always
// be submitted for review even when the publication service is detached.
export const DancePublicationAvailable = createContext<() => boolean>(() => true);
