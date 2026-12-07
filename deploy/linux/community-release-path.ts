import { dirname, join } from "node:path";

/** Both the signed native graph and its host backend derive the same socket. */
export const communityPinSocket = (readbackKeyFile: string) =>
  join(dirname(readbackKeyFile), "community-pin.sock");

/** Private host socket mediating ElevenLabs speech requests from the Worker
 * without exposing the encrypted vault's plaintext API key into Worker env. */
export const communitySpeechSocket = (readbackKeyFile: string) =>
  join(dirname(readbackKeyFile), "community-speech.sock");
