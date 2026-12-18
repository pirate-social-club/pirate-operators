# Unattended Wizard and first-song rehearsal

Use a disposable Linux test environment with the integration suite's locked
dependencies, compiled Foundry artifacts, Anvil, FFmpeg, Chromium and the locked
Playwright dependencies for both the web app and the community Wizard.
Use the Caddy binary and SHA-256 pinned in the
[local integration workflow](../../.github/workflows/local.yml). Set
`PIRATE_CADDY_BINARY` to its absolute path and `PIRATE_CADDY_SHA256` to the
reviewed digest. The harness needs a private `TMPDIR` and a writable private
runtime parent under `/run` for its sockets. No wallet connection, funded key, public endpoint
or service credential is needed for the following checks. Use a quiet runner
and keep the test files serial so uploads and rendering get their usual time
budgets.

## From an empty installation to playback

Run the browser journey from the repository root on the prepared runner.

```sh
node --test test/lab/paired-wizard.ts
```

To start with a Handshake TLD or an ENS name instead, run either of
these entries separately.

```sh
node --test test/lab/paired-hns.ts
node --test test/lab/paired-ens.ts
```

Each named run shows only the selected kind in Domains. The registry
observation is simulated. The host verifies the controller, signs an
allocation and uses its assigned HTTPS origin throughout installation,
playback and restart. Check `paired-name-recovered` for one allocation
and the same post ID. No public name, DNS record or resolver changes.
See [name-only setup](wizard-hosted-origin.md) for the live requirements.

The test opens the paired operator in Chromium, saves generated storage and
speech credentials and drives the built Wizard. It uses the signing page
and wallet SDK with a local substitute for the wallet iframe. Five popups
cover connection, three signatures and one atomic activation transaction.
Only the test process has the disposable signing key. A deliberate refusal
also checks that reloading resumes installation without a duplicate signature.

The shipped enrollment service runs against a local D1 database. Before
signing, it reads the installed site through the TLS listener and verifies
the publisher and controller proofs. The test repeats the redemption and
checks for one consumed operation, one signature and one send attempt.

After activation the operator connects a test bot through the Wizard.
With the feed empty, Chromium signs in to the installed community with
the contract account. The composer uploads lyrics and three distinct
MP3 files. The test compares the master, instrumental and vocal hashes
with the actual requests, posts the song and waits for its published link.
A separate signed-out browser plays it through the same HTTPS ingress.
The test checks the public proof and the first 1,024 audio bytes.

The Telegram webhook must reject a bad secret. The guest sends `/start`,
selects the published song, replies to its first prompt with an Ogg Opus
recording and receives the song link from `/website`. The speech service receives
that recording once. After restart the test replays all four updates.
The bot must resume at the second prompt and serve a new chat without
repeating the original delivery, file download or transcription.

The test uses the installed HTTP and WebSocket routes for automatic
alignment, a full Study lesson, a Karaoke performance and a local
on-chain Dance verdict. A learner qualifies through Karaoke, claims
a simulated prize in the Wallet and sees the claim again after restart.
Chromium uses the learner’s existing session. It opens the claim, checks
the QR code and matches the Very link to the pending intent. The simulated
verifier approves only this intent. The Wallet must resume the same claim.
The operator prepares a payment. The learner cannot open offers or prepare
payments. There must be zero dispatch attempts and the paid amount must
remain zero.

After restart the browser reloads the Wallet. It follows the Telegram song
link, opens Karaoke, loads the completed Study lesson and opens the private
Dance result for the same learner. The verdict hash must match the on-chain
result. Caddy uses a local certificate authority bound to loopback. The test
checks its identity across restart and routes the Karaoke WebSocket through
the same listener as the installed site. The optional `.pirate` handle
service is off. Only its `GET /api/pirate-names/mine` availability
check may return 404 in the learner browser.

Expect `paired-registration-verified`, `paired-wizard-browser-live`,
`paired-browser-sign-in`, `paired-browser-song-uploaded` and
`mounted-browser-playback`. Check `paired-telegram-voice` and the
restart events `paired-telegram-recovered`, `paired-study-recovered`,
`paired-rewards-recovered` and `paired-song-activities-recovered`.
Look for `paired-wallet-claim-recovered`, `paired-telegram-link-opened`,
`paired-browser-lesson`, `paired-browser-dance` and `paired-caddy-recovered`.
Compare the post IDs and check the final test result. Each run starts a
fresh installation.

DNS verification uses fixture records. The process harness starts the
packaged workerd service and Caddy. Managed publishing, recognition, storage, speech,
the Bot API and external reward services use local substitutes. FFmpeg
generates the recordings and the test supplies the transcripts. These
checks exclude real wallets, systemd, Docker, public certificates,
Cloudflare edge routing, live registration and payouts.

## Focused checks

Use the following command for the independent enrollment, account, paired
HTTP and mounted-activity checks.

```sh
node --test --test-concurrency=1 \
  test/staging-enrollment.test.ts \
  test/staging-controller-account.test.ts \
  test/linux-web2-community-activation-e2e.test.ts \
  test/lab/mounted-listen.ts
```

These checks start separate disposable installations. For a repeatability
check run the command again from a clean workspace. Preserve the job ID,
source revision and output for each run.

The enrollment test advances the clock by eight hours, resumes with the same
approval and checks for one registration. The controller checks exercise
signature refusal, replay and atomic rollback. The packaged walkthrough
starts the paired Linux operator and checks that an unpaired request gets
HTTP 403. A disposable controller signs three requests from the authenticated
Wizard over loopback HTTP and confirms one relayed transaction containing
both activation calls. The owner signs in with that account. This walkthrough
uses an existing song fixture. Look for `paired-wizard-staging-approvals`,
the measured restart time and the passing result.

The mounted test starts with no song. It installs the live client build,
publishes an MP3 with both stems and lyrics over HTTP, and checks public
proof and partial audio retrieval. Chromium opens the video feed, chooses
Browse songs, plays the new post, checks the actual audio URL and clock,
then pauses. The same post goes through Study, Karaoke and Dance before
a cold restart. Look for `mounted-staging-controller-activated`,
`d1-mounted-song-published` and `mounted-browser-playback` followed by the
passing test result. The default mounted test still uses the original
single-key controller.

The lab uses a disposable chain, local host adapters and simulated external
services. Telegram and Rewards are off in this journey. It cannot establish
public certificate issuance, provider delivery, real payouts, or deployment
to a remote host.

## Paired staging operator

The reference caller is `test/linux-web2-community-activation-e2e.test.ts`.
Use `pairStagingWizard` from `harness/staging-wizard.ts` with a fresh pairing
code in memory and the operator’s exact `http://127.0.0.1:PORT` origin.
Never pass a key or pairing code on the command line. Keep the controller
owner on the operator side. Use a new disposable owner for each community.

Supply `stagingApprovals` with the reviewed staging policy, preassigned
community key, application and host bindings, publishing window limit and
contract addresses. Take those values from the deployment inputs. Set
`deployment.freshness.maxSafeBlockAgeSeconds` to `"600"` to match the
staging enrollment policy. The operator checks this before signing. A
stale safe block can delay confirmation even during the seven-day
enrollment window. Wait for a fresh block and check the original operation.

The harness rebuilds the enrollment commitment, installation authorization,
publishing authorization and both activation calls before accepting them.
It checks for a changed paired view before submitting each signature.

The paired client uses the normal Wizard endpoints. It does not change the
public wallet, request a seed, or sign a transaction for the sponsor.
`activation()` returns the verified calls and request digest. The lab relays
them once on the loopback chain and confirms the resulting hash with the
Wizard. If a response is lost, read the paired state and reconcile the
recorded operation before proceeding. Never relay a second transaction to
resolve a delayed safe block. There is no public transaction sender here.

## Optional testnet read

On a separate prepared testnet client, use a public HTTPS RPC URL without
credentials or query parameters and a verified safe block number on chain
6343. Run this separately from CI.

```sh
node harness/staging-controller-rehearsal.ts --rpc "$RPC" --block "$SAFE_BLOCK"
```

Expect `ok` to be true and `sent` to be false. This simulates a temporary
account and ordered two-call probe, verifies the account and sign-in proofs,
and checks replay refusal. It does not deploy a controller or register a
community. Never fund a fixture account. See the
[fresh staging bootstrap](enrollment-bootstrap.md#fresh-staging) for
the separate registrar, Directory and database requirements.
