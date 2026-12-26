// Only the installed entry can supply this in-process value. A text binding
// or request header cannot opt a document into private playback.
export const privatePlaybackOrigin = Symbol("privatePlaybackOrigin");
