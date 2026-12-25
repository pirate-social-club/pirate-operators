# Where copied source comes from

Some files began as copies from two earlier applications, `pirate-web-solid` and `api-next`. They are maintained here on their own, and nothing in this repository imports or calls those applications. The first comment of such a file names its source and commit. This page adds the digests of the sources and what was changed when they were copied. Later changes are in Git history, and so are the notes that were written when the files were copied, under `docs/archive` at `5f686caf7f87669ad3b0fda1333cd3aa5b2b32f9`.

| Repository | Commit |
| --- | --- |
| `pirate-web-solid` | `667a6f22325cc7dd07ed7bcdfc088864e519f71d` |
| `pirate-web-solid` | `c7cb87835a1858a1955c820b03d566365e6d42db` |
| `api-next` | `a5c63b8db01d4359344d33c31d294a00fbeadb20` |
| `api-next` | `f017e8014001a31d07b9e2de891e0907ad194b50` |

Other parts have a record of their own: [scoring](../PROVENANCE.json), [vendored web packages](../apps/web/vendor/PROVENANCE.json), [song checks](moderation-source-provenance.json), [alignment](song-alignment-source-provenance.json), [stems](song-stems-source-provenance.json), [the palm check](manual-rewards-provenance.json), [videos](v1-video-source-provenance.json) and [Dance](v1-dance-ui-provenance.json).

## Karaoke

Copied from `pirate-web-solid` at `667a6f22`. "Constructor fields" means that parameter properties were written out as fields, because Node cannot run them when it only strips types.

| Source | SHA-256 | File here | Changed when copied |
| --- | --- | --- | --- |
| `src/features/karaoke/capture/karaoke-capture-dsp.ts` | `de2d57fee8aa3c52455efe728f5ac5ea5cda97fb3a99c0464b309bc86adc11ea` | `packages/karaoke/capture-dsp.ts` | none |
| `src/features/karaoke/capture/karaoke-capture-lifecycle.ts` | `f4216423771737942612cce915e009cc8561bea7aab1757d89622706cf3b156b` | `packages/karaoke/capture-lifecycle.ts` | none |
| `src/features/karaoke/capture/karaoke-mic-capture.ts` | `75aeba56aa2e8c9765cd1e36901d2368404b73c17e1ca2b2f42378669251ef93` | `packages/karaoke/mic-capture.ts` | import path |
| `src/features/karaoke/capture/karaoke-capture-processor.ts` | `286ec640c9ae05bb6ba88e9fa324397e091145c329413a756acb4ebcbaf623be` | `apps/web/src/karaoke/capture-processor.ts` | import path |
| `src/features/karaoke/capture/karaoke-mic-capture-browser.ts` | `e28eecb7ff50653ff9a120a7e58d57283e1db1409322fd63fceb977df009de57` | `apps/web/src/karaoke/mic-capture-browser.ts` | import path |
| `src/features/karaoke/lyric-transform.ts` | `46dd695e352310776c45c394a00f852fcb67acab9c3f2385d164dbd3c84a77f6` | `packages/karaoke/lyric-transform.ts` | none |
| `src/features/karaoke/karaoke-timing.ts` | `e3fee6c5b393e06f7b9bafc95366873c5396f276acdd6f8b0b25478b7c790a29` | `packages/karaoke/karaoke-timing.ts` | import path |
| `src/features/karaoke/capture/karaoke-playback-clock.ts` | `e0dd80ce353ec4e7f177851ce49d420505d984e08df484fc599b6e38d16d191c` | `packages/karaoke/playback-clock.ts` | constructor fields |
| `src/features/karaoke/capture/karaoke-playback-graph.ts` | `3bc2ea78c3300963ab250a49bc10f7d03ef1b9416cd5a3ba1cfc17235cfba27a` | `apps/web/src/karaoke/playback-graph.ts` | constructor fields |
| `src/features/karaoke/karaoke-lyric-stage.tsx` | `e09c4ee9490013b5249abe565431394f3293a216ee289c855137bb0c9cf836ae` | `apps/web/src/karaoke/lyric-stage.tsx` | import paths |
| `src/features/karaoke/karaoke.css` | `49c4c371a1535bb143a9a9c5c8d4d97fb330ead5cf5c38c32a359cd4a212dd53` | `apps/web/src/karaoke/karaoke.css` | none |
| `src/features/karaoke/karaoke-playback-renewal.ts` | `f0c6581cdfa99ca213cbe52855a7bd80c1720f9c7d002ad5df0b37cf2555cc0b` | `apps/web/src/karaoke/playback-renewal.ts` | none |
| `src/features/activity/activity-results.tsx` | `1940098e823feee9eaadad3703442a24b97a4c8ed9470715eea6d1e75b0e7317` | `apps/web/src/karaoke/activity-results.tsx` | import paths |

Copied from `api-next` at `a5c63b8`.

| Source | SHA-256 | File here | Changed when copied |
| --- | --- | --- | --- |
| `packages/application/src/karaoke-runtime/transport.ts` | `7ef5d4cffaab1563b53f50c3a5579fb804495c02c2f64891f930e939063f8fd8` | `packages/karaoke/transport.ts` | import path |
| `packages/application/src/karaoke-runtime/binary-codec.ts` | `efb69902265791fdee8562c473f9d35084fbf3fec33398ce6f8b98876a057c98` | `packages/karaoke/binary-codec.ts` | import paths |
| `packages/application/src/karaoke-runtime/session-host.ts lines 21-77` | `153d3268783139a3f561243184dffdf0fa66c61afdb0279513a3bbf83238e667` | `packages/karaoke/stt-adapter.ts` | adapter contract only |
| `packages/platform-cf/src/elevenlabs-karaoke-stt.ts` | `017d62c1c0ccb8289659656a5111dee8383936af3d4e1737a09d2e827eaa6a5c` | `packages/karaoke/elevenlabs-realtime.ts` | imports, constructor fields |

Written anew after these sources, for the audio socket of this service:

| Source | SHA-256 | File here |
| --- | --- | --- |
| `src/features/karaoke/runtime/karaoke-session-client.ts` | `d3665c404cfc45d21e79881bbedbd7fd6c75225583fda0271e2e07b8a8dd2211` | `packages/karaoke/operator-audio-client.ts` |
| `src/features/karaoke/scoring/karaoke-scoring-controller.ts` | `fb1624f2850376f0de0a84255a44728b4425df696daf602a58b0c3f96381c332` | `packages/karaoke/capture-controller.ts` |
| `src/features/karaoke/scoring/use-karaoke-scoring-session.ts` | `f95a5c09720c2373f15fe3134ac4ec6aad64e00d9cb2954e28a239c7d435df0b` | `apps/web/src/karaoke/use-karaoke-capture.ts` |
| `packages/application/src/karaoke-runtime/session-host.ts and session.ts` | `32df2bef7340b0d724baab563213b303aee5da91d1767e11687bd543c07a443f` | `packages/karaoke/audio-relay.ts` |

Tests that came with them. They changed only in their imports and use `test/karaoke-expect.ts` in place of the original test library.

| Source | SHA-256 | File here |
| --- | --- | --- |
| `src/features/karaoke/capture/karaoke-capture-dsp.test.ts` | `0544f072d2232ed5c8f3029576f0f6809a87a59d9f1ecef9eb97bb51b48f7ed2` | `test/karaoke-capture-dsp.test.ts` |
| `src/features/karaoke/capture/karaoke-capture-lifecycle.test.ts` | `3bbb67adc780d31502f9b92e70f8f50be496728a941d57579a9f312986a8828a` | `test/karaoke-capture-lifecycle.test.ts` |
| `src/features/karaoke/capture/karaoke-mic-capture.test.ts` | `4f7f31be04f79be8cbfd3227fc8ae24131a2ca0adfc5b052dd897f429dde34f8` | `test/karaoke-mic-capture.test.ts` |
| `packages/application/src/karaoke-runtime/tests/binary-codec.test.ts` | `2253aff571fa1b22912a6b842bdc291f0771b06ffb12edef476b526f2a6a68c5` | `test/karaoke-binary-codec.test.ts` |
| `packages/platform-cf/src/elevenlabs-karaoke-stt.test.ts` | `58da035fe90f2a795b31a2ed259e3bd2b2a60f28ff240c73aa7c07a0605e9639` | `test/karaoke-elevenlabs-realtime.test.ts` |
| `src/features/karaoke/lyric-transform.test.ts` | `c663e11292492829c846074bcde06c0a900ca2b6e52e742a264ea959ab1418a9` | `test/karaoke-lyric-transform.test.ts` |
| `src/features/karaoke/karaoke-timing.test.ts` | `13a10c9085e569f5f14f42051128838660ce8050db8d3362e17c1cbd6e78c3f6` | `test/karaoke-timing.test.ts` |
| `src/features/karaoke/capture/karaoke-playback-clock.test.ts` | `53cce38dade4e3750b07a6e3f36262c2c93334b54c61e22c5ab35be01c92aa23` | `test/karaoke-playback-clock.test.ts` |
| `src/features/karaoke/capture/karaoke-playback-graph.test.ts` | `9d253ea0bada2a5f47d0b9d79b3afe7bb796a8aab56cd960049e130527da7e10` | `apps/web/test/karaoke-playback-graph.test.ts` |

## Study

`packages/study/transcript-grading.ts`, `lesson.ts`, `line-selection.ts` and `speech-transcriber.ts` follow these files of `api-next` at `a5c63b8`. The grading is the original one with another import path. The transcriber keeps the original limits and has a new transport.

| Source | SHA-256 |
| --- | --- |
| `packages/domain/src/rewards/study-v2-grading.ts` | `8971d235abe8f52a7dff0321d14fdbc2fe072a1a7b568bd4a2a0bc49d836ccbb` |
| `packages/platform-cf/src/study-spoken-audio.ts` | `b29012b1a15e252c0e160739f3c8be4b543e72600872867e37eade493954c581` |
| `packages/application/src/study-shared-lesson-engine.ts` | `6615bc83053134719cb5287fb3ee0cfd64e0f76f652b73cd36ebd294526df57c` |
| `packages/platform-cf/src/study-v2-repository.ts` | `dddadb6c76366230b55698cbe40f817801006275f4d3ee29d8c84604cb18cf75` |
| `packages/application/src/study-v2-lifecycle.ts` | `bedf3bfbe48b35fea99ac9be3d68f18c5031e759e005eb728ba6f511dcaf4e14` |
| `packages/domain/src/study/lyric-line-identity.ts` | `111bef1b58201c4c241659788f1cef05fea2e5388afc8274c48fa1a146d2076f` |

The two sounds in `apps/web/src/study/sounds/` are exact copies of `public/sounds/study/` in `pirate-web-solid` at `667a6f22`: `correct.mp3` with SHA-256 `e0d4d9e900efabbe47f3b8c48812a9466b3dce39cf9030d65463a74e8f3c1855`, and `incorrect.mp3` with `3587e70c9f9ba54b2e00a9b69d7d3206c45c75d610579546f0d47902136b61c1`.

## Wallet

The files in `apps/web/src/wallet/established/` come from `src/features/` of `pirate-web-solid` at `c7cb8783`. Their license, the AGPL, is kept beside them in `LICENSE.upstream`.

| Source | File here |
| --- | --- |
| `wallet/wallet-hub.tsx`, with its model, view model and types | `wallet-hub.tsx`, `wallet-hub-model.ts`, `wallet-hub-view-model.ts`, `wallet-hub.types.ts` |
| `wallet/wallet-receive-sheet.tsx`, with its model, view model and types | `wallet-receive-sheet.tsx`, `wallet-receive-sheet-model.ts`, `wallet-receive-sheet-view-model.ts`, `wallet-receive-sheet.types.ts` |
| `wallet/wallet-sponsored-send-sheet.tsx` | `wallet-sponsored-send-sheet.tsx` |
| `wallet/wallet-portfolio.tsx`, the shape of an account only | `wallet-portfolio-model.ts` |
| `wallet/wallet-visuals.tsx` and its images | `wallet-visuals.tsx`, `assets/` |
| `rewards/wallet-winnings.tsx`, `rewards/winnings-model.ts` | `wallet-winnings.tsx`, `winnings-model.ts` |
| `rewards/winnings-send-model.ts`, the check of a recipient only | `winnings-send-model.ts` |

The copies show the one MOSS account of this community and its tokens on MegaETH. They get accounts, balances, claims and sending through ports instead of the central account and payment services of the source.

## Pages and navigation

The files in `apps/web/src/shell/reference/` come from `pirate-web-solid` at `c7cb8783`. Each one names its source file. They were changed in the same ways:

- Data, actions and routes arrive through ports. No central session, playback or API code came along.
- What this service does not supply is left out. It is never shown as a zero, an empty name or a control that does nothing.
- `song-player.tsx` keeps the access, retry and cleanup of its source. Its play button, artwork, scrubber and time labels follow `src/components/compositions/posts/post-card/post-card-song-content.tsx` of `pirate-web-reference` at `dca054847b3d48237780dcf834b7924c5fede0af`.
