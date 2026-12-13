# Optional voice examples for Telegram study

Publishing a song does not generate voice examples. In a fresh community without examples, the bot asks the learner to repeat a line using a text prompt. Learners can still answer with a voice message.

For a local Web2 install with signup-free Telegram enabled, an operator can supply reviewed examples for one selected song. Selecting a post limits the bot catalogue to that post. Only include recordings cleared for public distribution. The public study reference endpoint serves them without sign-in and the bot sends them to Telegram. Removing a binding cannot recall copies already delivered.

## Prepare the files

Use a new private directory with an absolute, canonical path and mode 0700. Use regular files with mode 0600 owned by the operator. The packer refuses symlinks and hard-linked files.

1. Save the selected published song as `post.json` using `pirate.telegram-public-study-post/1`. Include the exact HTTPS origin, chain ID, community ID, posts contract, post ID, publication transaction hash, post manifest SHA-256, audio SHA-256, lyrics SHA-256 and lyric revision. The field names and rules are in `services/telegram-selected-post-catalog.ts`.
2. Save the approved `pirate.telegram-reference-audio-selection/1` as `pins.json`. It binds the chain, community, contract, post and lyric revision to a list of clips. For each approved study line, record its `lineId`, `lineVersion`, `sha256` and `byteLength`. Use the full lowercase hexadecimal IDs and digests including the `0x` prefix. Check the words and audio against the published lyric manifest before approving the pins.
3. Place one Ogg Opus voice file per approved line in that directory. Name each file with the full line ID followed by `.ogg`. The packer checks the Ogg signature, length and digest. Listening and checking the codec are operator review steps.

From the source checkout with dependencies installed, run the following command with the directory path substituted.

```sh
node deploy/linux/pack-telegram-references.ts /absolute/private/clip-directory
```

The command creates `reference.json` once. The entire JSON file including base64 audio must fit within 1 MiB. Keep the original pins for review. Use a fresh directory for a replacement.

Set the optional Telegram policy fields `selectedPostFile` to the absolute path of `post.json` and `referenceAudioFile` to that of `reference.json` before packaging the installation. Keep both files available on restart. A selection file alone still pins existing bucket objects and supplies no bytes. The bundle needs no bucket writer. A changed publication or lyric revision requires a new review and matching files. An omitted line gets a text prompt. A malformed bundle can prevent study from working.

Before enabling delivery, verify the intended lines on the local installation. For each approved pair, check that `GET /api/public/study-reference/<postId>/<lineId>` returns the reviewed byte count and SHA-256. Confirm a prompt and a new reply after restart using the offline fixture. This procedure does not register a webhook or enable any production service.
