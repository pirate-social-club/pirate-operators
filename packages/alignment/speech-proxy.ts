/** Set by the host's speech proxy on its own replies, and only when nothing
 * reached the provider. The proxy never forwards a provider's headers, so no
 * provider answer can carry it. */
export const SPEECH_UNSENT_HEADER = "x-pirate-speech-unsent";
