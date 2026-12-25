import { dirname, join } from "node:path";

/** Both the signed native graph and its host backend derive the same socket. */
export const communityPinSocket = (readbackKeyFile: string) =>
  join(dirname(readbackKeyFile), "community-pin.sock");

/** Private host socket mediating ElevenLabs speech requests from the Worker
 * without exposing the encrypted vault's plaintext API key into Worker env. */
export const communitySpeechSocket = (readbackKeyFile: string) =>
  join(dirname(readbackKeyFile), "community-speech.sock");

/** Private host socket mediating Wizard-managed Telegram webhook verification
 * and Bot API calls from the Worker without exposing bot tokens or webhook
 * secrets into Worker env or signed graphs. */
export const communityTelegramSocket = (readbackKeyFile: string) =>
  join(dirname(readbackKeyFile), "community-telegram.sock");

/** Private host socket mediating Dance FFmpeg rendering from the dance-renderer
 * actor without TCP ports, public URLs, or outbound egress. */
export const communityDanceRendererSocket = (readbackKeyFile: string) =>
  join(dirname(readbackKeyFile), "community-dance-renderer.sock");

/** Private host socket mediating community coin operations from the Worker
 * without exposing the coin signer key, database, or owner actions into
 * workerd or signed graphs. */
export const communityCoinSocket = (readbackKeyFile: string) =>
  join(dirname(readbackKeyFile), "community-coin.sock");
