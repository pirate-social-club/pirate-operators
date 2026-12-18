# Unattended Wizard and first-song rehearsal

Use a disposable Linux test environment with the integration suite's locked
dependencies, compiled Foundry artifacts, Anvil, FFmpeg, Chromium and the locked
Playwright dependencies for both the web app and the community Wizard.
The harness needs a writable private runtime parent
under `/run` for its sockets. No wallet connection, funded key, public endpoint
or service credential is needed for the following checks. Use a quiet runner
and keep the test files serial so uploads and rendering get their usual time
budgets.

## From an empty installation to playback

Run the browser journey from the repository root on the prepared runner.

```sh
node --test test/lab/paired-wizard.ts
```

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
The test checks for an empty feed, signs in with the contract account and
uploads a new MP3, vocals, instrumental and lyrics through the mounted HTTP
routes. Chromium opens the built community app through the HTTPS ingress,
plays that post and pauses it. The same post must reach automatic alignment,
Study, Karaoke and an on-chain Dance verdict on the local chain. The test
uses a Karaoke result to qualify one learner, settles a simulated offer
and accepts a claim after simulated verification. It stops at payment
preparation. A learner must be refused both offer creation and payment
preparation.

The Telegram webhook must reject a bad secret. A valid `/start` update
returns a song picker containing the new title. After restarting the host
services and community process, the test replays the update and sends a
new one. Only the new update may trigger another send and pin. The test
also rechecks the audio bytes, publication proof, learner credit and
prepared payment. There must be zero dispatch attempts.

Expect `paired-registration-verified`, `paired-wizard-browser-live`,
`d1-mounted-song-published` and `mounted-browser-playback`. Verify the
restart events `paired-rewards-recovered`, `paired-telegram-recovered`
and `paired-song-activities-recovered`, followed by a passing test.
Compare post IDs across the records. Each run starts a fresh installation.

DNS verification uses fixture records. The local process harness starts
workerd and proxies TLS. Managed publishing, recognition, storage, speech,
the Bot API and external reward services use local substitutes. These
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
contract addresses. Take those values from the deployment inputs. The
harness rebuilds the enrollment commitment, installation authorization,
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
