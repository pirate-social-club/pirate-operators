import { dirname, join } from "node:path";

/** Both the signed native graph and its host backend derive the same socket. */
export const communityPinSocket = (readbackKeyFile: string) =>
  join(dirname(readbackKeyFile), "community-pin.sock");
