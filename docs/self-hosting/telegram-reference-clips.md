# Voice examples for the Telegram bot

No setup or upgrade can switch voice examples on yet. The bot shows each line as text, and learners answer with a voice message. Posting a song makes no voice examples.

The server can already read reviewed voice examples for one song. It needs the two files below, named as `selectedPostFile` and `referenceAudioFile` in the Telegram part of the signed host policy. Setup writes that part before any song exists, and an upgrade accepts only `mode` and `stateRoot` there.

With a selected song, the bot offers only that song. Anyone can fetch the clips without signing in, and the bot sends them to Telegram. So use only recordings that are cleared for the public. Copies that were already sent cannot be taken back.

## The files

Use a new private folder with mode `0700`, and files with mode `0600` owned by the operator, without links.

1. `post.json` names the published song, with the schema `pirate.telegram-public-study-post/1`: the HTTPS origin, chain ID, community ID, posts contract, post ID, transaction hash, the SHA-256 of the post manifest, the audio and the lyrics, and the lyric revision. The field names and rules are in `services/telegram-selected-post-catalog.ts`.
2. `pins.json` lists the approved clips, with the schema `pirate.telegram-reference-audio-selection/1`. It repeats the chain, community, contract, post and lyric revision. Each clip has `lineId`, `lineVersion`, `sha256` and `byteLength`. All IDs and digests are lowercase with `0x`. Compare the words and the recording with the published lyrics before you approve a clip.
3. One Ogg Opus file for each clip, named with the full line ID and `.ogg`.

From a source checkout with its packages installed, pack them:

```sh
node deploy/linux/pack-telegram-references.ts /absolute/private/clip-folder
```

This checks the Ogg signature, the length and the digest of each clip and writes `reference.json` once. The whole file must fit in 1 MiB. Listening to the clips stays the reviewer's work.

A line without a clip is shown as text. The clips fit one publication and one lyric revision only. If either changes, make a new folder. The server refuses a bundle that does not match, and the bot then offers no practice.

`GET /api/public/study-reference/<postId>/<lineId>` on the site returns a clip, so its length and SHA-256 can be compared with `pins.json`.
