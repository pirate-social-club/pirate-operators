# Reference for the bare server guide

Start with [From a bare server to a working community site](BARE-SERVER-GUIDE.md). It has every step of a first installation. This file is for four things only: optional Live and Rewards, setting up a server by hand, repairing something that went wrong, and the full list of fields in each file. Release building is in the [builder document](BARE-SERVER-BUILDER.md).

The text was read against commit `0647af563dd4e337c753479025033e070cea4c1a`. The [builder document](BARE-SERVER-BUILDER.md#what-the-release-commit-contains) says what that commit contains. The operator tools hold the pages under `docs/self-hosting/` and `docs/create-install-roles.md`.

- [Optional Live and Rewards](#optional-live-and-rewards)
- [Set up the server by hand](#set-up-the-server-by-hand)
- [File formats](#file-formats)
- [Approval and handover notes](#approval-and-handover-notes)
- [Wizard page notes](#wizard-page-notes)
- [Live messages and limits](#live-messages-and-limits)
- [Run Rewards](#run-rewards)
- [Clear a stalled song check](#clear-a-stalled-song-check)
- [Read the machine login from Infisical](#read-the-machine-login-from-infisical)
- [Recovery notes](#recovery-notes)

## Names used by the commands here

Server commands use the names from `server.env` in [step 3 of the guide](BARE-SERVER-GUIDE.md#step-3-prepare-the-server). Load that file, then add these. Commands with `release_run` run as the service account.

```sh
. "$HOME/server.env"
INPUTS_DIR="$STATE/inputs"
CONTROL_DIR="$STATE/control"
WIZARD_DIR="$STATE/wizard"
SITE_HOSTNAME='<your hostname>'
```

Operator commands run from the `operator-tools` folder with its `bin` folder first in `PATH`, as in [step 1](BARE-SERVER-GUIDE.md#step-1-prepare-the-operator-machine). They need no source checkout.

## Optional Live and Rewards

### Prepare Live

Skip this if the site has no Live. Settle it before step 5 of the guide.

The setup program takes this as the `live` section of `services.json`. It creates the feed key and the token file itself and sets the maintenance clock to 60 seconds. Add `live` to `features` before the first run. The release must have been built with Live.

```json
{
  "hostWallet": "<the only account that may broadcast>",
  "swarmNodeUrl": "<HTTPS address of the writer>",
  "swarmGatewayUrl": "<HTTPS address of the public gateway>",
  "postageBatchId": "<64 hex characters, storage you already hold>"
}
```

For storage paid per stream with [the writer on this same server](BARE-SERVER-GUIDE.md#for-live-only-install-the-storage-writer), the section holds only `hostWallet` and `gnosisRpcUrls`. Setup asks the writer for the rest, and stops with `live_writer_not_ready` and a sentence until it has read the chain. For a writer on another server, replace `postageBatchId` with these two fields.

```json
{
  "paidOwner": "<Gnosis address of the writer>",
  "gnosisRpcUrls": ["<HTTPS origin>", "<HTTPS origin on another host>"]
}
```

The rest of this section gives the rules, and the form that a server set up by hand needs. Version 1 has nobody designated to run the Swarm writer for an outside site, so an operator runs one beside the site.

Live publishes video to Swarm. The site needs a synchronized Swarm node that it can reach over HTTPS to write, and a public gateway that viewers can read from your site’s origin. The node must have peers and be close to the Gnosis chain tip. The node that writes must also own the storage it writes to.

The signed policy carries a `live` object with schema `pirate.web2-live-policy/1`. The base form is below. Omit `nodeAuthTokenFile` if the node needs no token.

```json
{
  "schema": "pirate.web2-live-policy/1",
  "enabled": true,
  "hostWallet": "<the only account that may broadcast>",
  "swarmNodeUrl": "<HTTPS address of the writer>",
  "swarmGatewayUrl": "<HTTPS address of the public gateway>",
  "feedKeyFile": "<absolute path of a private key file on the server>",
  "nodeAuthTokenFile": "<absolute path of a private token file on the server>"
}
```

Add exactly one way to pay for storage.

1. Storage you already hold. Add `postageBatchId` with an existing Swarm postage batch owned by the writer. The operator keeps that batch funded. The site offers no checkout.
2. Storage paid per stream. Add `paidOwner` with the writer node’s Gnosis address and `gnosisRpcUrls` with two HTTPS addresses that have no path or trailing slash. The two must be on different hosts, and neither may be the writer’s host. `paidOwner` must differ from `hostWallet`.

For both ways, set `intervalSeconds` to `60` in the policy’s `graph.maintenanceConfiguration`. Paid storage is refused without it (`web2_live_paid_requires_60s`). With storage you already hold, a value of `300` still installs, but the Live preflight reports `maintenance_interval_too_high`, a lost broadcast can stay open for 340 seconds, and a later upgrade that signs Live again is refused (`web2_live_selection_requires_60s`).

List the writer’s origin in the policy’s `graph.allowedOrigins`. For paid storage, also list the origins of both Gnosis endpoints. Use a new key file for the feed and a different file for the token, both at mode `0600`. Never put a key or token value in the policy. The release refuses it.

[Prepare certificates, keys and the runtime directory](#prepare-certificates-keys-and-the-runtime-directory) creates both files. If a proxy stands in front of the writer, its owner needs three public values before the first stream: the feed address, the SHA-256 of the token and the site’s origin. Confirm that the proxy accepts all three. A proxy that serves only one site must be moved from the old site first, which ends that site’s uploads and replays.

Paid storage has these limits. Tell the host and any sponsor before they rely on it.

- It must be in the first signed policy of a fresh installation. It cannot be added, removed or swapped for storage you already hold by an upgrade, which stops with `web2_live_paid_fresh_only`. A site that has it can still take an upgrade, under [the rules below](BARE-SERVER-BUILDER.md#upgrade-a-site-with-paid-live).
- The payer needs a direct browser wallet on Gnosis, chain `100`. A smart account is refused. The wallet needs xBZZ for storage and xDAI for fees. These are real funds, even though the community is on a testnet.
- The payer signs in on the invitation with the browser wallet that pays, and the purchase must come from that address. This sign-in lasts a day, belongs to that one link, and after reserving moves on to the payment of that order alone. Whoever opens the payment link directly signs in there. It makes no member and leaves a host in the same browser signed in. The hosted signing window is not used, because its accounts cannot pay on Gnosis. Two test Lives were paid through these pages with real funds, with a program in place of the wallet. Nobody has paid with an ordinary browser wallet yet.

### Prepare Rewards

Skip this if the site has no Rewards. This release’s shared drawing runs on chain `6343` with test tokens only. Create the payout account early. Finish the profile after the contracts are verified and the server keys exist, and before the host policy is signed. The program stores its profile on first use and refuses a changed one afterwards.

The setup program takes this as the `rewards` section of `services.json`. It fills in the program ID, the drawing account, the source hash and the verifier. Set `"drawingSender": true` and add `rewards` to `features` in `choices.json` before the first run, and add `"drawingMinimumWei": "10000000000000000"` to `funding` in `services.json`.

```json
{
  "token": "<prize token address, the same as the Karaoke token>",
  "decimals": 18,
  "operatorWallet": "<program wallet address>",
  "payoutWallet": "<payout account address>",
  "veryAppId": "<Very app ID from the service_operator>",
  "rpcUrl": "https://carrot.megaeth.com/rpc",
  "group": {
    "numerator": "1", "denominator": "2", "prizeAtomic": "<full prize for one drawing>",
    "delayMs": 3600000, "sealMarginMs": 600000
  }
}
```

To make the draft `PROFILE` for [the payout check](#check-the-payout-account), the administrator copies the composed profile when setup stops at `awaiting_review`. The operator receives it over the private route.

```sh
. "$HOME/server.env"
sudo jq -e .bindingPolicyBody.privatePracticeTemplate.rewards.profile "$HOST_FILES/provision.json" > "$OUT/rewards-profile.json"
```

Version 1 has nobody designated to issue a Very app ID to an outside site or to lend a test site for the wallet check. The rest of this section gives the rules, and the full profile that a server set up by hand needs.

Rewards uses three separate accounts.

| Account | Profile field | Purpose |
| --- | --- | --- |
| Program wallet | `operatorWallet` | The only account that may sign in to `/operator/rewards`. The community page's More menu shows it Rewards, which opens that page: who has won, what is still to be paid, and the payments. It sends nothing. No rule forbids the controller here, but nobody has tried that. |
| Payout account | `payoutWallet` | Holds the prize money and pays winners. |
| Drawing account | `drawingWallet` | Sends the opening and seal transaction of each drawing. The site holds its key. |

The payout account must be a MOSS account that its holder can open in the hosted signing window. A generated key will not work, because the release refuses to pay from an account without the expected wallet code. There is no screen for changing it later.

The drawing account must differ from the program wallet, the payout account, the prize token and every Karaoke address: operator, issuer, controller and payments contract. Otherwise the profile is refused with `reward_drawing_wallet_role`. Use it for nothing else. An upgrade can never add, remove or replace it for a saved program (`web2_prepare_drawing_sender_changed`, `web2_upgrade_drawing_sender_changed`).

#### The drawing account

The key step in [Prepare certificates, keys and the runtime directory](#prepare-certificates-keys-and-the-runtime-directory) creates the key as `drawing.hex` and prints only its address. Put the address in `drawingWallet` and the file path in `rewards.drawingKeyFile` of the policy. Set both or neither (`web2_drawing_key_selection_invalid`).

| Property | Rule | Refusal |
| --- | --- | --- |
| Contents | `0x` and 64 hex characters, exactly 66 bytes with no newline | `web2_drawing_key_private_file_required` if longer, `web2_drawing_key_mismatch` if otherwise wrong |
| Address | The key’s address equals `drawingWallet` | `web2_drawing_key_mismatch` |
| Location | Outside the release root, every state root and the Karaoke and Dance state roots. `<inputs>/drawing.hex` qualifies | `web2_drawing_key_location_refused` |
| Sharing | No other secret, TLS or readback setting names the same file | `web2_drawing_key_file_shared` |
| Owner and mode | The service account, mode `0600` | `web2_drawing_key_private_file_required` |

The site checks the file before it starts, and an upgrade checks it before it stops the running release. Check it yourself as the service account before the policy is signed. This reads only its size, mode and owner, and must print `66 600` and the service user.

```sh
stat -c '%s %a %U' "$INPUTS_DIR/drawing.hex"
```

The drawing account pays the network fees for opening and sealing, so send it 0.01 test ETH on chain `6343` as soon as its address is printed, and wait for the safe block. A fee reading on chain `6343` on 21 December 2026 puts that at about 740 drawings. It budgets three sends for each drawing at 0.0000045 test ETH a send. The Drawing panel says nothing about gas while there is enough. When 50 or fewer drawings remain, which is roughly 0.0007 test ETH, it says “Add 0.01 test ETH on chain 6343 to” and the address. At zero the “Open drawing” button is disabled. These figures apply to chain `6343` only. Prize money is separate and stays in the payout account. The payout account needs test ETH of its own as well, because it pays the fee for every prize it sends. This release asks the wallet not to sponsor those payments.

When paying a winner, the page now asks the hosted wallet for the payout account by address, and checks the account and network again just before it sends. The program wallet’s sign-in still opens the wallet without naming an account. Do not offer prizes until the operator has signed in with the program wallet on a test site and the payout holder has opened the other account there. This flow has not been demonstrated.

#### Create the payout account

1. The payout holder creates a new MOSS account on testnet and uses it for nothing else. They keep its passkey and recovery details. Nobody pastes those into the Wizard, a file or a chat.
2. Send it a small amount of test ETH. It pays its own network fees, because the release sends each prize with sponsorship turned off. Do not send prize tokens yet.
3. The holder approves one small test ETH transfer from the hosted wallet. A new account has no code on the chain until it is activated, and its first transaction is expected to do that. The check below shows whether it did.
4. Wait until that transfer is at or below the safe block.

#### Write the profile

The profile sits at `rewards.profile` in the signed private practice policy. All amounts are strings in the token’s smallest unit, and all durations are numbers in milliseconds.

```json
{
  "schema": "pirate.manual-rewards/1",
  "programId": "<new random 32-byte value with 0x>",
  "mode": "quicknet-6343",
  "chainId": 6343,
  "token": "<prize token address>",
  "decimals": 18,
  "operatorWallet": "<program wallet address>",
  "payoutWallet": "<payout account address>",
  "drawingWallet": "<drawing account address>",
  "ticketWallet": "",
  "veryAppId": "<Very app ID>",
  "rpcUrl": "<public HTTPS endpoint for chain 6343>",
  "resultSourceHash": "<calculated below>",
  "quicknet": {
    "numerator": "1",
    "denominator": "2",
    "prizeAtomic": "<full prize for one drawing>",
    "delayMs": 3600000,
    "sealMarginMs": 600000,
    "verifierCodeHash": "0x3c6fe6443c7bf40a02dbfa9a57140534799d086df5869fdfd2cfce82beac2bca"
  }
}
```

The numbers are examples. Take `decimals` from the token contract. `numerator` over `denominator` is the chance that a drawing pays at all, and it must be below one. `delayMs` is the time from the singing cutoff to the public random result. `sealMarginMs` is how long before that result the seal must already be on the chain. The site’s time to close and seal is `delayMs` minus `sealMarginMs`, so the example leaves 50 minutes. Leave at least 20 minutes, which means `delayMs` is at least 20 minutes plus `sealMarginMs`. The chain’s safe-block delay, 115 to 574 seconds in recent samples, and the maintenance lease and retry come out of that time. The release itself refuses less than `leaseMs + (retryDelaySeconds + 120) * 1000` with `web2_drawing_window_too_short`, which is far shorter, so keep the 20-minute rule. Keep the RPC address free of credentials and query strings.

The profile is refused with `reward_quicknet_profile` unless all of these are true.

- `prizeAtomic` is at least `500` in the token’s smallest unit.
- `sealMarginMs` is above zero and below `delayMs`, and `delayMs` is below 30 days (`2592000000`).
- `numerator` is above zero and below `denominator`.
- `operatorWallet` and `payoutWallet` are different, and `ticketWallet` is empty.
- `drawingWallet` differs from both, as described above.
- `rpcUrl` has no login, query or fragment.

`decimals` must be from 6 to 18. The policy must also meet these conditions.

- Karaoke is selected on chain `6343` and its payment token is `token`.
- The Karaoke operator and issuer are different addresses with different key files.
- The publisher in `roles.publisherCustody` of the provisioning file matches the Karaoke issuer address. Otherwise provisioning stops with `web2_quicknet_publication_authority_conflict`.
- `graph.maintenanceConfiguration.intervalSeconds` is `60`, even without Live. Otherwise the policy is refused with `web2_drawing_requires_60s`.
- `graph.allowedOrigins` lists `https://bridge.very.org`, `https://verify.very.org`, `https://api.drand.sh`, `https://api2.drand.sh`, `https://api3.drand.sh` and the origin of `rpcUrl`. The three drand addresses serve the same public random values, and the site asks them in that order. Only the first is required. Without the others a drawing waits while the first one is down.

Calculate `resultSourceHash` from the operator tools folder. Set `KARAOKE_OPERATOR`, `KARAOKE_ISSUER`, `LEARNING_CONTRACT` and `TOKEN` to the four addresses in the same policy. Compare the output with an independent copy. If the hash is wrong, the site can start but it has no authority to run a drawing.

```sh
node --input-type=module - "$KARAOKE_OPERATOR" "$KARAOKE_ISSUER" "$LEARNING_CONTRACT" "$TOKEN" <<'JS'
import { pathToFileURL } from "node:url"
const { quicknetOffchainSource } = await import(pathToFileURL("packages/rewards/quicknet-authority.ts").href)
const [operator, issuer, contract, token] = process.argv.slice(2)
console.log(quicknetOffchainSource({ operator, issuer, contract, token }))
JS
```

#### Check the payout account

Run this after both contracts are verified and the server keys exist, because `resultSourceHash` needs them. Run it from the same directory. `PROFILE` is the absolute path of the completed draft profile. It holds no key and sends nothing.

```sh
node --input-type=module - "$PROFILE" <<'JS'
import { readFile } from "node:fs/promises"
import { pathToFileURL } from "node:url"
const load = (file) => import(pathToFileURL(file).href)
const { web2RewardProfile } = await load("packages/rewards/validation.ts")
const { rewardChain } = await load("packages/rewards/chain.ts")
const { paymentGuardNonce } = await load("packages/rewards/guard-chain.ts")
let result = { contractVerified: false, reason: "profile_invalid" }
try {
  const profile = web2RewardProfile(await readFile(process.argv[2], "utf8"))
  result = { contractVerified: false, payoutWallet: profile.payoutWallet, reason: "read_failed" }
  const nonce = paymentGuardNonce(profile.programId, profile.payoutWallet, "readiness_probe")
  const used = await rewardChain().guard(profile, nonce, "1")
  if (used === null) result = { contractVerified: true, walletApproval: "not_checked", payoutWallet: profile.payoutWallet }
  else result.reason = "probe_id_used"
} catch (error) {
  if (/^[a-z0-9_]{3,80}$/.test(error?.code ?? "")) result.reason = error.code
}
console.log(JSON.stringify(result))
if (!result.contractVerified) process.exitCode = 1
JS
```

Do not sign the policy until this prints `"contractVerified":true` with the address you expect. It means that the chain can be read and that the payment contract is the one this release expects. `reward_pay_once_not_deployed` means this release has no payment contract. `reward_pay_once_code_changed` means the contract at that address is not the expected one. Stop in both cases. `read_failed` means the chain could not be read, so try again later.

The check says nothing about the payout account itself, which is why it also prints `"walletApproval":"not_checked"`. It cannot show that the account is activated, that the holder can open it, that the wallet will approve a payment, or that the account holds enough money. Only a payment that reaches “confirmed” shows that payouts work. Make the first prize small, and confirm it before you open a larger drawing.

### Errors when a selected feature is missing

| Error | Cause |
| --- | --- |
| `web2_live_migration_missing:<file>` | The policy selects Live, but the release was built without it. |
| `web2_live_paid_ledger_required` | The policy selects paid Live, but the release was built without it. |
| `web2_quicknet_migration_required` | The policy selects this kind of Rewards, but the release was built without it. |
| `web2_drawing_migration_required` | The profile names `drawingWallet`, but the release was built without `drawingSender`. |
| `web2_drawing_key_selection_invalid` | Only one of `drawingWallet` and `drawingKeyFile` is set. |
| `web2_drawing_key_location_refused` | The drawing key is inside the release root or a state root. |
| `web2_drawing_key_mismatch` | The drawing key does not belong to `drawingWallet`. |

The rows from `web2_live_migration_missing` down appear only when the finished release meets the policy. The four that name a missing migration or ledger need a new release, not a change to the policy. The three `web2_drawing_key` ones do not. Correct the policy or the key file, before the policy is signed.

## Set up the server by hand

Use this chapter only when the release has no setup program, so that `tar` finds no `web2-host-setup-cli.py` in step 3 of the guide. It replaces steps 3 and 6. It is long, and a mistake is easier to make. Never use it on a server where the setup program has already started.

Work in this order. The operator’s steps 1, 2, 4 and 5 stay as in the guide.

1. Create [the two accounts](#use-two-accounts-on-the-server), then [Docker, Caddy and the directories](#set-up-docker-caddy-the-account-and-directories).
2. [Copy and verify the release](#copy-and-verify-the-release), load the image and unpack the tools.
3. [Create the host issuer](#create-the-host-issuer), then [certificates, keys and the runtime directory](#prepare-certificates-keys-and-the-runtime-directory).
4. [Measure the container](#measure-the-application-container), [write the host files](#write-the-host-files) and [check the recognition binding](#check-the-recognition-binding-before-signing).
5. [Import the release](#import-the-release), then [prepare, sign and provision](#prepare-sign-and-provision).
6. [Prepare the credential](#prepare-the-publishing-credential), [install the services](#install-the-two-services) and [start the attended session](#start-the-attended-session).

The rest of the guide uses names from `server.env`. After provisioning, write that file with these values in place of the ones that read `steps.json`.

```sh
RELEASE="/srv/$SITE/releases/g1"
STATE="/var/lib/$SITE"
KEYS="/var/lib/$SITE-private"
WORK="$KEYS/config"
INSTALLATION_FILE="$STATE/service/web2-local-installation.json"
FRONT_PORT='8789'
```

The guide reads two values from `steps.json` that you then take from your own files. `HOST_TRUST` is `trust` in `PROVISION`, and `CREDENTIAL` is `{"ref": "service-auth", "generation": 1, "sha256": "<0x and the printed hash>"}`. At the end of setup, stop the session as in [Stop the attended session](#stop-the-attended-session).

### Use two accounts on the server

The administrator account is the one you sign in with over SSH. It must be allowed to use `sudo`, and `sudo` may ask for its password. The service account runs the site. It gets no password, no SSH key and no `sudo` rule, and it needs none. Never add a `NOPASSWD` rule for it. Check the administrator account first.

```sh
sudo -v && echo administrator_can_use_sudo
```

After [the next section](#set-up-docker-caddy-the-account-and-directories) has created the service account and its directories, open its shell from the administrator’s shell. Leave it with `exit`. Two terminals, one for each account, are easiest.

```sh
sudo -iu "$SERVICE_USER"
```

This starts a new login, so the `docker` group already applies. Use Bash in both shells. A variable set in one shell is unknown in the other, so load [the shared values file](#save-the-values-both-accounts-use) after every login.

### Set up Docker, Caddy, the account and directories

The administrator account does this once on a fresh Ubuntu 24.04 server. The repository has no command for it. Set the two names first and keep the same shell for the whole section. `SITE` may contain only lowercase letters, digits and hyphens.

```sh
SITE='<site>'
SERVICE_USER='<service user>'
STATE="/var/lib/$SITE"
PRIVATE="/var/lib/$SITE-private"
sudo apt-get update
sudo apt-get install --yes docker.io jq openssl python3 curl
sudo systemctl enable --now docker
sudo docker info --format '{{.ServerVersion}} {{.Name}}'
getent passwd 1000
getent group 1000
```

If the last two commands print nothing, create the account. If they print an account that came with the server image, set `SERVICE_USER` to it and run only the `usermod` line. If they print an account that something else uses, stop, because the image needs user and group ID `1000`.

```sh
sudo groupadd --gid 1000 "$SERVICE_USER"
sudo useradd --uid 1000 --gid 1000 --home-dir "$STATE" --no-create-home --shell /bin/bash "$SERVICE_USER"
sudo usermod --append --groups docker "$SERVICE_USER"
```

Install Caddy as a plain file. Do not install it as a service, because the site starts it and it needs ports 80 and 443. These are the version and hashes that the project’s own tests use.

```sh
(
set -eu
WORK=$(mktemp -d); trap 'rm -rf "$WORK"' EXIT; cd "$WORK"
curl --fail --location --output caddy.tar.gz \
  https://github.com/caddyserver/caddy/releases/download/v2.11.9/caddy_2.11.9_linux_amd64.tar.gz
echo '5b8cb7faf8726a2028ad96a66e54e6e81e8f361bc6175e5d22bbd997cc5177fb  caddy.tar.gz' | sha256sum --check -
tar --no-same-owner -xzf caddy.tar.gz caddy
echo 'a563843e11cbce39c557bd429ebb787d56f49d51d9bbb3292cd9b36b37a60cdf  caddy' | sha256sum --check -
sudo install -m 0755 caddy /usr/local/bin/caddy
)
```

`/usr/local/bin/caddy` is `<Caddy path>` in the host files, and the second hash is its `Sha256`.

These are the eight directories in `PROVISION.directories`, with example paths. `<state>` is `/var/lib/<site>`.

| Field | Example path | Holds |
| --- | --- | --- |
| `serviceDirectory` | `<state>/service` | The installed service record, and `service-secrets` inside it |
| `controlDirectory` | `<state>/control` | The service’s control lease |
| `wizardDirectory` | `<state>/wizard` | The Wizard’s saved records |
| `pairingNonceDirectory` | `<state>/pairing` | Used pairing codes |
| `bindingDirectory` | `<state>/plans` | The host plan. This one is fixed by the image |
| `nativeRuntimeDirectory` | `/run/<name>` | Sockets. Created [later](#prepare-certificates-keys-and-the-runtime-directory), and again at every boot |
| `web2SigningDirectory` | `<state>/web2-signing` | Signing records shared with the key agent |
| `provisionStateDirectory` | `<state>/provision-state` | Attempts, receipts and the emitted web unit |

The key agent and everything that must stay outside the state root go under `<private>`, which is `/var/lib/<site>-private`.

| Example path | Variable or field |
| --- | --- |
| `<private>/inbox`, `<private>/tools` | `INBOX`, `TOOLS_DIR` |
| `<private>/roles` | `ROLES_DIR`, for the key agent’s private keys and `CREDENTIAL_FILE` |
| `<private>/agent`, `<private>/agent-control` | `agentDirectory` (also `AGENT_DIR`) and `controlDirectory` in `AGENT`. The socket sits in the first |
| `<private>/temp-agent`, `<private>/temp-agent-control` | The same two fields in `TEMP_AGENT` |
| `<private>/signed` | `SIGNED_BOOTSTRAP` and `SIGNED_POLICY` |
| `<private>/config` | `PROVISION`, `AGENT`, `TEMP_AGENT`, `LIFETIME`, `PREFLIGHT`, `INSPECT` and the receiver file |
| `<private>/evidence` | `EVIDENCE` |
| `<private>/issuer` | `ISSUER`. Leave it out here, because the issuer command creates it |

Create them all. The release directory `g1` itself must stay absent.

```sh
sudo install -d -m 0755 "/srv/$SITE"
for DIR in "/srv/$SITE/releases" "$STATE" "$PRIVATE" \
  "$PRIVATE"/{inbox,tools,roles,agent,agent-control,temp-agent,temp-agent-control,signed,config,evidence} \
  "$STATE"/{service,service/service-secrets,control,wizard,pairing,plans,web2-signing,provision-state} \
  "$STATE"/{admission,inputs,native,maintenance,resources,output,docker-config,ingress-data} \
  "$STATE"/data "$STATE"/data/{db,objects,jobs,scheduler,readiness,operator,dance-renderer}
do sudo install -d -m 0700 -o 1000 -g 1000 "$DIR"; done
sudo find "$STATE" "$PRIVATE" "/srv/$SITE/releases" -type d ! -perm 0700
df -B1 --output=avail,target "$(sudo docker info --format '{{.DockerRootDir}}')" "$STATE" "/srv/$SITE"
sudo ss -lntp '( sport = :80 or sport = :443 )'
```

`find` must print nothing, each filesystem needs the space above, and nothing may listen on ports 80 and 443.

Now confirm that the service account works and has no `sudo`.

```sh
sudo -H -u "$SERVICE_USER" sh -c 'id -u; id -nG; docker info --format "{{.ServerVersion}}"; test -w "$1" && echo state_writable' sh "$STATE"
if sudo -u "$SERVICE_USER" sudo -n true 2>/dev/null; then echo service_account_has_sudo; else echo service_account_has_no_sudo; fi
```

Expect `1000`, a list that includes `docker`, a Docker version, `state_writable` and `service_account_has_no_sudo`. If the server image’s own ID `1000` account is the service account and has `sudo`, the last line differs. Setup still works. Remove that account’s `sudo` rule once a separate administrator account works.

### Save the values both accounts use

Later sections use these names without setting them again. The administrator writes them once to a file that both accounts can read. It holds no secret. Replace every value in angle brackets first, with the names chosen for this installation. The paths are the example paths above.

```sh
sudo tee "/srv/$SITE/install.env" > /dev/null <<EOF
SITE='$SITE'
SERVICE_USER='$SERVICE_USER'
EOF
sudo tee -a "/srv/$SITE/install.env" > /dev/null <<'EOF'
HOSTNAME_NAME='<your hostname>'
INSTALLATION='<installation ID>'
KEY_ID='<issuer key ID>'
ATTEMPT='<attempt ID>'
AGENT_UNIT='<key agent unit name>.service'
WEB_UNIT='<web unit name>.service'
RUNTIME_DIR='/run/<name>'
FRONT_PORT='8789'
UPSTREAM_PORT='29443'
STATE="/var/lib/$SITE"
PRIVATE_DIR="/var/lib/$SITE-private"
RELEASE="/srv/$SITE/releases/g1"
SIGNED_HOME="$STATE"
INPUTS_DIR="$STATE/inputs"
SERVICE_DIR="$STATE/service"
CONTROL_DIR="$STATE/control"
WIZARD_DIR="$STATE/wizard"
INBOX="$PRIVATE_DIR/inbox"
RECEIVER_TOOL="$INBOX/web2-release-shipment-cli.py"
TOOLS_DIR="$PRIVATE_DIR/tools"
TOOLS="$TOOLS_DIR/release/source"
TOOL_NODE="$TOOLS_DIR/release/toolchain/node"
TOOL_LOADER="$TOOLS_DIR/release/toolchain/node_modules/tsx/dist/loader.mjs"
NODE="$RELEASE/toolchain/node"
LOADER="$RELEASE/toolchain/node_modules/tsx/dist/loader.mjs"
LINUX="$RELEASE/source/deploy/linux"
ROLES_DIR="$PRIVATE_DIR/roles"
AGENT_DIR="$PRIVATE_DIR/agent"
ISSUER="$PRIVATE_DIR/issuer"
EVIDENCE="$PRIVATE_DIR/evidence"
CREDENTIAL_FILE="$ROLES_DIR/service-auth.txt"
PROVISION="$PRIVATE_DIR/config/provision.json"
AGENT="$PRIVATE_DIR/config/agent.json"
TEMP_AGENT="$PRIVATE_DIR/config/temp-agent.json"
LIFETIME="$PRIVATE_DIR/config/lifetime.json"
PREFLIGHT="$PRIVATE_DIR/config/preflight.json"
INSPECT="$PRIVATE_DIR/config/inspect.json"
SIGNED_BOOTSTRAP="$PRIVATE_DIR/signed/bootstrap.json"
SIGNED_POLICY="$PRIVATE_DIR/signed/binding-policy.json"
TEMP_SOCKET="$PRIVATE_DIR/temp-agent/agent.sock"
AGENT_FILE="$PRIVATE_DIR/agent-control/$AGENT_UNIT"
WEB_FILE="$STATE/provision-state/$WEB_UNIT"
EOF
sudo chmod 0644 "/srv/$SITE/install.env"
bash -n "/srv/$SITE/install.env" && ! grep -n '<' "/srv/$SITE/install.env" && echo values_complete
```

Require `values_complete`. In each new shell of either account, load it with the site’s name.

```sh
. /srv/<site>/install.env
```

`PRIVATE_DIR` is the directory called `PRIVATE` above. `TEMP_SOCKET` must equal `socket` in `TEMP_AGENT`, and `FRONT_PORT` must equal `runtime.frontPort` in `PROVISION`.

### Copy and verify the release

Copy the six files to a new private inbox, owned by the service account with mode `0700`, and set each file to `0600`. Before the first connection, take the server’s SSH host key fingerprint from the provider’s console and compare it. Do not accept an unknown key. The release is over 1 GB, so use a copy tool that can resume, and do not start a timed session until the copy is complete.

As the non-root service account, check the two hashes obtained independently from the release provider. Stop at the first failure. Use a private inbox with only the supplied shipment files.

```sh
RECEIVER_TOOL="$INBOX/web2-release-shipment-cli.py"
printf '%s  %s\n' "$RECEIVER_TOOL_SHA256" "$RECEIVER_TOOL" | /usr/bin/sha256sum --check -
printf '%s  %s\n' "$SHIPMENT_SHA256" "$INBOX/shipment.json" | /usr/bin/sha256sum --check -
/usr/bin/python3 -I -B "$RECEIVER_TOOL" verify "$INBOX" "$SHIPMENT_SHA256"
```

After `verify` succeeds, unpack the tools from the same release. They let you create the issuer, keys and measurements before the import. `TOOLS_DIR` is a new private directory outside the inbox and the release path.

```sh
tar --no-same-owner -xf "$INBOX/release-primary.tar" -C "$TOOLS_DIR" release/source release/toolchain
TOOLS="$TOOLS_DIR/release/source"
TOOL_NODE="$TOOLS_DIR/release/toolchain/node"
TOOL_LOADER="$TOOLS_DIR/release/toolchain/node_modules/tsx/dist/loader.mjs"
```

As the service account, which may use Docker, check the intended Docker daemon, confirm the image is absent and match the export to the verified image checksum. Load it once. Check the resulting image ID on that same daemon. `IMAGE_ID` is the `imageId` that `verify` printed. A daemon with the containerd image store shows the `derivedManifest` value instead, so use that one there.

```sh
docker image load --input "$INBOX/image.tar"
docker image inspect --format '{"Id":{{json .Id}},"Os":{{json .Os}},"Architecture":{{json .Architecture}},"User":{{json .Config.User}},"Entrypoint":{{json .Config.Entrypoint}},"Cmd":{{json .Config.Cmd}}}' "$IMAGE_ID"
```

`INSPECT` is a private file with the output of that command. The six fields cover the classic image store. With the containerd store, `docker info --format '{{.Driver}}'` prints `overlayfs` and the file needs four more fields. Make it with this command instead.

```sh
umask 077
jq -n --argjson image "$(docker image inspect "$IMAGE_ID")" --argjson info "$(docker info --format '{{json .}}')" \
  '$image[0] as $i | {Id: $i.Id, Os: $i.Os, Architecture: $i.Architecture, User: $i.Config.User,
    Entrypoint: $i.Config.Entrypoint, Cmd: $i.Config.Cmd, Driver: $info.Driver, DriverStatus: $info.DriverStatus,
    Descriptor: ($i.Descriptor | {mediaType, digest, size}), RootFS: {Type: $i.RootFS.Type, Layers: $i.RootFS.Layers}}' \
  > "$INSPECT"
```

`INSPECT` must belong to the service account, mode `0600`. The image’s environment is left out on purpose.

### Create the host issuer

The host issuer signs the release and policy for this installation. If it has already been initialized, preserve it. For a new issuer, use the tools unpacked from the verified shipment, before finalizing the provisioning file. `TOOLS`, `TOOL_NODE` and `TOOL_LOADER` are set in [Copy and verify the release](#copy-and-verify-the-release). Keep the issuer outside all captured directories. Repeat `--exclude-root` for every additional captured root.

```sh
umask 077
unset NODE_OPTIONS NODE_PATH
"$TOOL_NODE" --import "$TOOL_LOADER" "$TOOLS/deploy/linux/web2-host-issuer-cli.ts" --action init \
  --issuer-dir "$ISSUER" --key-id "$KEY_ID" \
  --exclude-root "$STATE" --exclude-root "$RELEASE" --exclude-root "$AGENT_DIR"
"$TOOL_NODE" --import "$TOOL_LOADER" "$TOOLS/deploy/linux/web2-host-issuer-cli.ts" --action public --issuer-dir "$ISSUER"
```

Use only the public trust data and issuer digest in the host configuration. The operator binds the approved bootstrap, roles, DNS, ports, installed paths and policy to the same installation. See [`deploy/linux/README-web2-host-issuer.md`](../deploy/linux/README-web2-host-issuer.md) and [`deploy/linux/README-web2-host-provision.md`](../deploy/linux/README-web2-host-provision.md) for the file formats.

### Prepare certificates, keys and the runtime directory

The upstream certificate protects the connection between Caddy and the application on the same server. It is not the public certificate, which Caddy obtains itself. The repository has no command that creates it. This one does, as the service account, with OpenSSL 3. Set `HOSTNAME_NAME` to the site’s hostname and `INPUTS_DIR` to `<state>/inputs`. The CA key exists only in memory and is deleted. The lifetime check needs at least five years remaining, and these last ten.

```sh
(
set -eu; umask 077
WORK=$(mktemp -d -p /dev/shm); trap 'rm -rf "$WORK"' EXIT
EC=(-newkey ec -pkeyopt ec_paramgen_curve:P-256 -nodes -sha256)
openssl req -new -x509 "${EC[@]}" -days 3760 -keyout "$WORK/ca.key" -out "$WORK/upstream-ca.crt" \
  -subj "/CN=private-upstream" -addext "basicConstraints=critical,CA:TRUE,pathlen:0" \
  -addext "keyUsage=critical,keyCertSign,cRLSign"
openssl req -new "${EC[@]}" -keyout "$WORK/server.key" -out "$WORK/server.csr" -subj "/CN=$HOSTNAME_NAME"
printf '%s\n' "basicConstraints=critical,CA:FALSE" "keyUsage=critical,digitalSignature" \
  "extendedKeyUsage=serverAuth" "subjectAltName=DNS:$HOSTNAME_NAME,IP:127.0.0.1" > "$WORK/ext"
openssl x509 -req -days 3700 -sha256 -CA "$WORK/upstream-ca.crt" -CAkey "$WORK/ca.key" \
  -set_serial "0x$(openssl rand -hex 16)" -extfile "$WORK/ext" -in "$WORK/server.csr" -out "$WORK/server.crt"
openssl verify -no-CApath -no-CAstore -CAfile "$WORK/upstream-ca.crt" \
  -verify_hostname "$HOSTNAME_NAME" -purpose sslserver "$WORK/server.crt"
for f in upstream-ca.crt server.crt server.key; do test ! -e "$INPUTS_DIR/$f"; done
cp "$WORK/upstream-ca.crt" "$WORK/server.crt" "$WORK/server.key" "$INPUTS_DIR/"
sha256sum "$INPUTS_DIR/upstream-ca.crt"
)
```

Next create the keys that never leave the server. `ROLES_DIR` is the key agent’s private key directory, outside `<state>`. Run this once, as the service account. It refuses to replace a file. If it stops partway, keep what is there and ask the operator.

```sh
umask 077
cd "$TOOLS"
"$TOOL_NODE" --input-type=module - "$INPUTS_DIR" "$ROLES_DIR" <<'JS'
import { createHash, randomBytes } from "node:crypto"
import { writeFileSync } from "node:fs"
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts"
const [inputs, roles] = process.argv.slice(2)
const put = (file, body) => writeFileSync(file, body, { flag: "wx", mode: 0o600, flush: true })
for (const name of ["channel", "media", "speech"]) put(`${roles}/${name}.bin`, randomBytes(32))
put(`${inputs}/readback.key`, randomBytes(32).toString("hex"))
const token = randomBytes(32).toString("hex")
put(`${inputs}/swarm-auth.txt`, token)
const address = {}
for (const name of ["publisher", "operator", "live-feed", "drawing"]) {
  const key = generatePrivateKey()
  put(`${inputs}/${name}.hex`, key)
  if (name === "publisher") put(`${roles}/publisher.bin`, Buffer.from(key.slice(2), "hex"))
  address[name] = privateKeyToAccount(key).address.toLowerCase()
}
console.log(JSON.stringify({
  address, swarmTokenSha256: createHash("sha256").update(token).digest("hex")
}, null, 2))
JS
```

| File | Use |
| --- | --- |
| `channel.bin` | `keyAuthenticationFile`. |
| `media.bin`, `speech.bin`, `publisher.bin` | The three `keys` entries of both agents. |
| `publisher.hex` | The publisher, which is also the Karaoke issuer. |
| `operator.hex` | The Karaoke operator. |
| `live-feed.hex`, `swarm-auth.txt` | `feedKeyFile` and `nodeAuthTokenFile` for Live. An existing writer may need its own token instead. |
| `readback.key` | `graph.readbackKeyFile`. |
| `drawing.hex` | `rewards.drawingKeyFile`, with the printed `drawing` address as `drawingWallet`. Delete it before signing if the site has no Rewards. |

The printed values are public. Save them with the review record. This step does not make a community key. Use the one chosen in [Choose the community key and deploy the contracts](BARE-SERVER-GUIDE.md#step-2-community-key-and-contracts).

The operator’s four service keys are made separately. See [Create the four service keys](BARE-SERVER-GUIDE.md#four-service-keys).

Choose one path below `/run/` for the private runtime directory. Use the same path for `directories.nativeRuntimeDirectory` and `bindingPolicyBody.nativeRuntimeDirectory`, and mount it read-write at that path in the application container. It must have mode `0700`, belong to the service account and exist again after every boot. The permanent unit creates it at each start with `RuntimeDirectory=`, `RuntimeDirectoryMode=0700` and `RuntimeDirectoryPreserve=yes`. Provisioning and the attended session both run before that unit does, so they need the folder earlier. The administrator therefore also writes a systemd tmpfiles entry in `/etc/tmpfiles.d/`, for example this line. The setup program does the same.

```text
d /run/<name> 0700 <service-user> <service-group> -
```

Settle this path before signing. A change afterwards needs new signatures.

### Confirm the runtime directory

`/run` is emptied at every boot, so this directory must come back by itself. The tmpfiles entry does that at boot, and the permanent unit does it again at each start. Set `RUNTIME_DIR` to the path you chose and `TMPFILES_CONF` to the new file in `/etc/tmpfiles.d/`. Create the directory from that entry now, not with `mkdir`, so that the entry itself is tested.

```sh
sudo systemd-tmpfiles --create "$TMPFILES_CONF"
systemd-tmpfiles --cat-config | grep -F -- "$RUNTIME_DIR"
stat -c '%F %a %u:%g' "$RUNTIME_DIR"
```

The second command must show the entry, and the third must print `directory 700 1000:1000`. Run the last two again after every reboot, before you rely on the site. If the directory is missing or differs, the service refuses with `web2_service_runtime_directory_invalid`. Do not create it by hand. Tell the operator, because the entry is wrong.

### Measure the application container

The policy pins facts about this server, so measure them on it. Do this after the image is loaded. The service account, which may use Docker, creates the private network and one container that never starts, saves its description and removes the container. Keep the network.

Choose `CONTAINER`, `NETWORK_NAME` and the free local port `UPSTREAM_PORT`, for example `29443`. The host files repeat that port, so settle it now. `RELEASE` and `PLANS` are `oci.installedReleasePath` and `oci.planDirectory` from `release-build-manifest.json`. `DAEMON_IMAGE` is the ID that Docker shows for the loaded image.

```sh
umask 077
NETWORK=$(docker network create --driver bridge \
  --label "io.pirate.installation=$INSTALLATION" "$NETWORK_NAME")
CID=$(docker container create --pull=never --name "$CONTAINER" --hostname "$CONTAINER" \
  --read-only --cap-drop=ALL --security-opt=no-new-privileges --restart=no \
  --user 1000:1000 --network "$NETWORK" \
  --label "io.pirate.installation=$INSTALLATION" --label io.pirate.resource=application \
  --publish "127.0.0.1:$UPSTREAM_PORT:8443" --entrypoint "$RELEASE/toolchain/node" \
  "$DAEMON_IMAGE" "$RELEASE/full-launch.mjs" "$PLANS/web2-launch.json")
docker inspect --type container "$CID" > "$CONTAINER_JSON"
docker container rm "$CID"
echo "$NETWORK"
docker info --format '{{.ID}} {{.Name}}'
sha256sum /usr/bin/docker
```

The name that Docker reports must equal the server’s `hostname`. `CONTAINER_JSON` is a new private file of the service account, for example `$PRIVATE_DIR/config/container.json`. Calculate the two digests from it. `CONFIG_ID` is `imageId` from `bootstrap-body.json`, and `STATE` is the state root.

```sh
cd "$TOOLS"
"$TOOL_NODE" --import "$TOOL_LOADER" --input-type=module - \
  "$CONTAINER_JSON" "$CONFIG_ID" "$DAEMON_ID" "$INSTALLATION" "$STATE" <<'JS'
import { readFile } from "node:fs/promises"
import { pathToFileURL } from "node:url"
const { canonicalDigest } = await import(pathToFileURL("deploy/linux/installed-records.ts").href)
const [file, image, daemonId, installationId, stateRoot] = process.argv.slice(2)
const [container] = JSON.parse(await readFile(file, "utf8"))
const machineId = (await readFile("/etc/machine-id", "utf8")).trim()
console.log(JSON.stringify({
  configurationDigest: canonicalDigest({ ...container.Config, Image: image }),
  hostFingerprint: canonicalDigest({ machineId, daemonId, installationId, stateRoot })
}))
JS
```

### Write the host files

The repository has no command that writes these files for you. The operator writes each one as private JSON, mode `0600`, and the reviewer compares it with the approved installation. Paths are absolute and without links.

`PROVISION` has the schema `pirate.linux-web2-host-provision/1`.

| Field | Contents |
| --- | --- |
| `installationId`, `issuerDigest`, `trust` | The installation, and the host issuer’s digest and public record. |
| `managedInputsTrust` | The public record, `keyId` and `spki`, of the key that will sign the publishing packet. |
| `roles` | `requiredRoles`, then `media` and `speech` with `keyRef` and `keyGeneration`, then `publisherCustody` with `keyReference`, `generation` and `publisher`. |
| `directories` | `serviceDirectory`, `controlDirectory`, `wizardDirectory`, `pairingNonceDirectory`, `bindingDirectory`, `nativeRuntimeDirectory`, `web2SigningDirectory` and `provisionStateDirectory`. Each has an [example path](#set-up-docker-caddy-the-account-and-directories). |
| `keyAuthenticationFile`, `keyAgentSocket`, `managedInputsFile` | Paths shared with the key agent. |
| `rpcTransportUrl`, `signingOrigin`, `dns.serverIpv4` | The chain endpoint, the signing site and the server’s public address. |
| `tls` | `upstreamCaFile`, `canonicalIngressCaFile` and `ingressExecutable`, each with its `Sha256` field, plus `canonicalIngressPort`. `serverCertFile` and `serverKeyFile` are optional, and must equal the certificate and key files in `graph.tls` when present. |
| `runtime` | `frontPort` and `innerPort`, two different local ports. |
| `wizard` | `notice`, `deployment`, `configuration` and `policy`. |
| `bootstrapBody`, `bindingPolicyBody` | The unsigned release and policy. The policy holds the `live` and private practice selections, the target and the whole `graph`. |
| `systemd` | `unitName`, `systemDirectory` and `serviceUser`, with optional `keyAgentUnit` and `requireEnabled`. |

`priorCommitment` and `ensMirrorAdmissionFile` are optional. With `ensMirrorAdmissionFile`, `bindingPolicyBody` must have `ensMirrorAdmissionSha256`, the SHA-256 of the exact file. Provisioning refuses another file. Also optional is `temporaryAgent`, which holds the `socket` of the temporary agent.

`bootstrapBody` is the whole of `bootstrap-body.json`, unchanged. `roles.requiredRoles` is the same list as `graph.requiredRoles`. `managedInputsFile` is `<serviceDirectory>/service-secrets/managed-inputs.json`. `requireEnabled` is `false`, because the unit is enabled later. `canonicalIngressCaFile` is the server’s public CA bundle, `/etc/ssl/certs/ca-certificates.crt` on Ubuntu, as its real path.

The next example is a complete `bindingPolicyBody` for a site with paid Live, Study, Karaoke, Dance and Rewards. `<state>` is the state root, `<inputs>` is `<state>/inputs` and `<run>` is the runtime directory. Text in angle brackets is a value to fill in, and addresses are lowercase.

```json
{
  "schema": "pirate.web2-runtime-binding-policy/1",
  "installationId": "<installation ID>",
  "generation": 1,
  "bootstrapArtifactDigest": "<artifactDigest from bootstrap-body.json>",
  "bootstrapSourceDigest": "<sourceDigest from bootstrap-body.json>",
  "issuedAt": 1797900000000,
  "expiresAt": 2113260000000,
  "origin": "https://<hostname>",
  "hostFingerprint": "<measured>",
  "preassignedCommunityKey": "<community key>",
  "publisherCustody": { "keyReference": "publisher", "generation": 1, "publisher": "<publisher address>" },
  "currentAdmissionFile": "<state>/admission/web2-host-admission.json",
  "bindingDirectory": "<state>/plans",
  "nativeRuntimeDirectory": "<run>",
  "graph": {
    "installationId": "<installation ID>",
    "durableScope": "<64 hex, new for this community>",
    "releaseRoot": "<release>",
    "schemaPath": "<release>/workerd.capnp",
    "migrationPlanFile": "<release>/migration-plan.json",
    "requiredRoles": ["application", "database", "objects", "jobs", "scheduler", "assets"],
    "stateRoots": {
      "configuration": "<state>/plans",
      "database": "<state>/data/db",
      "objects": "<state>/data/objects",
      "jobs": "<state>/data/jobs",
      "scheduler": "<state>/data/scheduler",
      "readiness": "<state>/data/readiness"
    },
    "listenAddress": "0.0.0.0:8443",
    "socket": "<run>/control.sock",
    "actors": [],
    "tls": { "certificateFile": "<inputs>/server.crt", "keyFile": "<inputs>/server.key" },
    "readbackKeyFile": "<inputs>/readback.key",
    "probePlanFile": "<inputs>/probe-plan.json",
    "secretBindings": [{ "name": "COMMUNITY_PUBLISHER_PRIVATE_KEY", "path": "<inputs>/publisher.hex" }],
    "applicationBindings": [
      { "name": "APPLICATION_PROFILE_HASH", "text": "<digest of the application profile>" },
      { "name": "RECOGNITION_PROFILE_JSON", "text": "<the recognition profile as one JSON string>" }
    ],
    "allowedOrigins": ["<see below>"],
    "queueConfiguration": {
      "name": "community-jobs", "version": 1, "scope": "<durableScope>", "batchSize": 10,
      "defaultDelaySeconds": 0, "leaseMs": 30000, "maxAttempts": 5, "maxBytes": 16777216,
      "maxEntries": 1000, "retryDelaySeconds": 1
    },
    "maintenanceConfiguration": {
      "name": "community-maintenance", "version": 1, "scope": "<durableScope>",
      "intervalSeconds": 60, "leaseMs": 30000, "retryDelaySeconds": 5
    }
  },
  "target": {
    "installationId": "<installation ID>",
    "daemonId": "<Docker daemon ID>",
    "docker": "/usr/bin/docker",
    "dockerSha256": "<measured>",
    "socket": "/run/docker.sock",
    "dockerConfig": "<state>/docker-config",
    "stateRoot": "<state>",
    "maintenanceDirectory": "<state>/maintenance",
    "resourceDirectory": "<state>/resources",
    "outputDirectory": "<state>/output",
    "cwd": "<state>",
    "environment": { "HOME": "<state>", "PATH": "/usr/bin:/bin" },
    "hostWriters": [],
    "allowedReadOnlyRoots": ["<state>/plans", "<state>/maintenance", "<state>/admission", "<inputs>"],
    "allowedWritableRoots": ["<state>/data", "<state>/native", "<run>"],
    "containers": [{
      "key": "application",
      "name": "<CONTAINER>",
      "imageId": "<imageId from bootstrap-body.json>",
      "configurationDigest": "<measured>",
      "ingress": true,
      "user": "1000:1000",
      "argv": ["<release>/toolchain/node", "<release>/full-launch.mjs", "<state>/plans/web2-launch.json"],
      "roles": ["application", "database", "objects", "jobs", "scheduler", "assets"],
      "network": "<NETWORK, 64 hex>",
      "mounts": [
        { "source": "<state>/plans", "target": "<state>/plans", "readOnly": true },
        { "source": "<state>/maintenance", "target": "<state>/maintenance", "readOnly": true },
        { "source": "<state>/admission", "target": "<state>/admission", "readOnly": true },
        { "source": "<inputs>", "target": "<inputs>", "readOnly": true },
        { "source": "<state>/data", "target": "<state>/data", "readOnly": false },
        { "source": "<state>/native", "target": "<state>/native", "readOnly": false },
        { "source": "<run>", "target": "<run>", "readOnly": false }
      ],
      "ports": [{ "ip": "127.0.0.1", "host": 29443, "container": 8443 }]
    }]
  },
  "ingress": {
    "schema": "pirate.linux-public-ingress/1",
    "origin": "https://<hostname>",
    "upstream": "https://127.0.0.1:29443",
    "upstreamServerName": "<hostname>",
    "upstreamCaFile": "<inputs>/upstream-ca.crt",
    "upstreamCaSha256": "<64 hex>",
    "executable": "<Caddy path>",
    "executableSha256": "<64 hex>",
    "configurationFile": "<state>/Caddyfile",
    "dataDirectory": "<state>/ingress-data",
    "httpPort": 80,
    "httpsPort": 443,
    "tls": { "kind": "public-acme", "directory": "https://acme-v02.api.letsencrypt.org/directory" }
  },
  "privatePracticeTemplate": {
    "schema": "pirate.web2-private-practice-policy/1",
    "learning": {
      "study": true,
      "karaoke": true,
      "contract": "<Learning address>",
      "releaseHash": "<artifactDigest>",
      "speechAdmission": {
        "keyGeneration": "<name>", "dailyUnits": 400, "websiteStudyReservedUnits": 130, "telegramTrialUnits": 150, "perAccountDailyUnits": 40
      },
      "speechBudget": { "service": "operator", "className": "SpeechBudget" },
      "karaokeOperator": {
        "service": "operator",
        "address": "<operator address>",
        "issuerAddress": "<publisher address>",
        "operatorKeyFile": "<inputs>/operator.hex",
        "signerKeyFile": "<inputs>/publisher.hex",
        "stateRoot": "<state>/data/operator",
        "origin": "https://<hostname>",
        "communityAddress": "<controller address>",
        "paymentToken": "<token address>",
        "paymentsContract": "0x0000000000000000000000000000000000000000",
        "paymentChainId": 6343,
        "signatureChainId": 6343,
        "rpcUrl": "<chain RPC address>",
        "realtimeSpeechUrl": "wss://api.elevenlabs.io/v1/speech-to-text/realtime",
        "quoteValidFrom": 1797900000,
        "quoteValidUntil": 2113260000,
        "cutoff": 2113260000
      }
    },
    "dance": {
      "source": "<the whole source object from launch-contracts-result.json>",
      "rendererService": "dance-renderer",
      "rendererStateRoot": "<state>/data/dance-renderer",
      "publisherKeyFile": "<inputs>/publisher.hex",
      "policy": {
        "version": "pirate.dance-private-policy/2",
        "configurationRevision": 2,
        "rulesEpoch": 0,
        "mediaEpoch": 0,
        "captureTtlMs": 600000,
        "rulesDocument": "<rules shown to members>",
        "rubricText": "<how a reviewer judges>",
        "mediaPolicyDocument": "<calculated below>",
        "consent": {
          "version": "<name>", "text": "<consent text>", "termsHash": "<0x and SHA-256 of text>",
          "admission": "admitted", "publicityPolicyHash": "<0x and SHA-256 of the publicity text>"
        },
        "reviewerConsent": {
          "version": "<name>", "text": "<consent text>", "termsHash": "<0x and SHA-256 of text>",
          "admission": "admitted", "publicityPolicyHash": "<0x and SHA-256 of the publicity text>"
        }
      }
    },
    "rewards": { "profile": "<the object from Write the profile>", "drawingKeyFile": "<inputs>/drawing.hex" }
  },
  "live": "<the object from Prepare Live>"
}
```

- Where the example shows a text for `source`, `profile` or `live`, put the object itself there. Leave out the whole block of anything the site does not have.
- Use `privatePracticeTemplate`, not `privatePractice`. Approval 4 turns the template on.
- `issuedAt` and `expiresAt` are milliseconds. Set `issuedAt` to the current time on a whole second, and `expiresAt` to exactly `315360000000` more, which is ten years. The three quote values are the same dates in seconds.
- `allowedOrigins` lists the site’s origin, the RPC origin, each IPFS gateway, the publishing and recognition Workers and `https://api.elevenlabs.io`, plus the origins named in [Prepare Live](#prepare-live) and [Prepare Rewards](#prepare-rewards).
- `probe-plan.json` contains `[]`.
- Both consent texts must include the publicity text, word for word.

#### Path and port rules

The import and provisioning compare these values. Use one path or number for each row.

| Value | Must be identical in |
| --- | --- |
| `<release>` | `oci.installedReleasePath` in `release-build-manifest.json`, `root` in `bootstrap-body.json` and `graph.releaseRoot`. `graph.schemaPath` and `graph.migrationPlanFile` are `<release>/workerd.capnp` and `<release>/migration-plan.json`. |
| `<state>/plans` | `oci.planDirectory` in `release-build-manifest.json`, `directories.bindingDirectory` in `PROVISION`, `bindingDirectory` and `graph.stateRoots.configuration` in the policy. |
| Application `argv` | Exactly `["<release>/toolchain/node", "<release>/full-launch.mjs", "<state>/plans/web2-launch.json"]`, the same as the measured container. |
| `UPSTREAM_PORT` | The `--publish` port when measuring, `target.containers[0].ports[0].host` and the port in `ingress.upstream`. The example uses `29443`. |

A path mismatch stops the import with `target_paths_mismatch`, and a wrong `argv`, image or user with `target_image_mismatch`. Provisioning repeats the path checks with `web2_provision_release_root_mismatch` and `web2_provision_binding_dir_mismatch`. A different port in `ports` creates a container that no longer matches the measurement, and a different port in `ingress.upstream` points Caddy at nothing.

Keep every directory in `PROVISION.directories`, every state root and the key agent’s directory separate from each other and outside the release root. Provisioning refuses with `web2_provision_directory_overlap_refused` when any of these hold.

- A state root in `graph.stateRoots` is inside, or contains, the key agent’s directory (the directory of `keyAgentSocket`) or the release root. The one allowed equality is `graph.stateRoots.configuration` with `directories.bindingDirectory`.
- `web2SigningDirectory` is inside, or contains, the key agent’s directory.
- `provisionStateDirectory`, `wizardDirectory` or `pairingNonceDirectory` is inside, or contains, the release root.

The other directories are not compared by this check. Keep them apart anyway, because each has its own owner and mode checks.

Create every directory named here with mode `0700` under the service account, except the release directory itself, which must be absent while its parent exists. `docker-config` stays empty.

`APPLICATION_PROFILE_HASH` is the `canonicalDigest` of a JSON file that the operator keeps with the review record. Calculate it with `harness/launch-digest.ts record`. Its fields are `schema` (`pirate.stage-linux-application/1`), `installationId`, `origin`, `chainId`, `communityKey`, `communityId`, `controller`, `publisher`, `recognitionProfileHash`, `managedOrigin`, `feedSigningId`, `ipfsGateways`, `release` and `application`. `release` holds `sourceHead`, `sourceTree`, `artifactDigest`, `sourceDigest` and `imageId`. `application` holds `role` (`application`), `module` (`application.mjs`), `sha256`, `source` (`services/community-application.ts`) and `sourceSha256`, all from `bootstrap-body.json`.

Print `mediaPolicyDocument` and the two values for `admission` below from the operator tools folder.

```sh
node --input-type=module - <<'JS'
import { pathToFileURL } from "node:url"
const load = (file) => import(pathToFileURL(file).href)
const { canonical } = await load("packages/community/common.ts")
const { DANCE_PRIVATE_MEDIA_POLICY } = await load("packages/dance/contracts.ts")
const owner = await load("packages/community/owner-policy.ts")
console.log(canonical(DANCE_PRIVATE_MEDIA_POLICY))
console.log(owner.CATALOG_OWNER_POLICY_VERSION, owner.CATALOG_OWNER_POLICY_HASH)
JS
```

#### Wizard settings and enrollment policy

`wizard` in `PROVISION` has this form. Its `policy` is the enrollment policy.

```json
{
  "notice": "<exact notice text shown to the owner>",
  "policy": {
    "schema": "pirate.hosted-enrollment-policy/1",
    "pilotId": "<enrollment service name>",
    "serviceOrigin": "<origin of the enrollment service>",
    "deployment": {
      "schema": "pirate.web2-directory/3",
      "chainId": 6343,
      "directory": "<directory address>",
      "directoryCodeHash": "<0x hash>",
      "directoryAbiSha256": "<0x hash>",
      "sourceCommit": "<commit, 40 hex>",
      "deploymentBlock": "<block number>"
    },
    "registrar": "<address>",
    "funder": "<address>",
    "registrarRevision": "9",
    "noticeSha256": "<0x and SHA-256 of notice>",
    "inviteMaxSeconds": 2592000,
    "challengeSeconds": 2592000,
    "maxSafeBlockAgeSeconds": 600,
    "broadcastRetrySeconds": 30,
    "maxBroadcastAttempts": 1,
    "registrationGas": "8000000",
    "topupGas": "60000",
    "maxFeePerGas": "2000000",
    "maxPriorityFeePerGas": "0",
    "extraFeeCeiling": "4000000000000",
    "extraFeeField": "l1Fee",
    "globalCeiling": "20000000000000",
    "communityCeiling": "20000000000000",
    "recipientCeiling": "0",
    "controllerInitialWei": "0",
    "publisherInitialWei": "0"
  },
  "deployment": {
    "freshness": { "maxSafeBlockAgeSeconds": "600" },
    "ipfsGateways": ["<HTTPS gateway>", "<second HTTPS gateway>"],
    "managedOrigin": "<origin of the publishing Worker>",
    "postingPeriod": "<name>",
    "rpcUrl": "<chain RPC address>",
    "posts": { "address": "<posts contract>", "runtimeCodeHash": "<0x hash>", "deploymentBlock": "<block number>" }
  },
  "configuration": {
    "operatorPayments": "0x0000000000000000000000000000000000000000",
    "signingKeyId": "<feed signing name>",
    "policies": {
      "admission": { "version": "<printed above>", "sha256": "<printed above>" },
      "moderationSigner": "<address>",
      "recognition": "<the recognition profile object>"
    }
  }
}
```

The policy must be the one that the registration service was created with. `policy.maxSafeBlockAgeSeconds` is a number and `deployment.freshness.maxSafeBlockAgeSeconds` is the same value as a string. If they differ, the preflight refuses with `REFUSE_MAX_SAFE_BLOCK_AGE_MISMATCH`. The example leaves 30 days from Connect wallet to the end of the owner’s first two approvals. `challengeSeconds` also limits how old a hosted name proof may be. The `fresh-staging` profile fixes several of these values, listed in [Create the registration service](BARE-SERVER-GUIDE.md#registration-service).
The fields of the policy are explained under [Values for the enrollment policy](#values-for-the-enrollment-policy).

The recognition profile has `schema` (`pirate.recognition-profile/1`), `namespace`, `origin`, `signer`, `providerBindingSha256` and `sha256`. `namespace` is a new random 32-byte value. `providerBindingSha256` is the canonical digest of the catalog binding. `sha256` is the canonical digest of the profile without that field. The catalog binding has `schema` (`pirate.managed-recognition-binding/1`), `namespace`, `catalogOrigin`, `bucketId`, `projectId`, `identifyHost`, `accessKeySha256` and `associationEvidenceSha256`. `associationEvidenceSha256` is explained under [Journal values and evidence digests](BARE-SERVER-GUIDE.md#journal-values-and-catalog-evidence). `accessKeySha256` is `hashJson({ accessKey: ACRCLOUD_ACCESS_KEY })`, not the plain SHA-256 of the key. Calculate it and check all three digests as shown in [Check the recognition binding before signing](#check-the-recognition-binding-before-signing).

`TEMP_AGENT` and `AGENT` both have the schema `pirate.linux-web2-host-agent/1`. They contain `installationId`, `trust`, `issuerDigest`, `controlDirectory`, `agentDirectory`, `socket`, `web2SigningDirectory`, `keyAuthenticationFile`, `signingKeyFile`, `bootstrapFile`, `bindingPolicyFile`, `registrationAuthority` and `keys`. `capturedRoots` and `systemd` are optional, but `AGENT` needs `systemd` because it emits a unit. The agent’s control directory must be private and separate from the service’s. Each entry in `keys` has `ref`, `generation`, `path` and `bytes`. Both files list `media`, `speech` and `publisher`, each with generation `1` and `32` bytes. `registrationAuthority` has `registrar`, `registrarRevision` and `maxSafeBlockAgeSeconds` from the enrollment policy, the last two as strings. `signingKeyFile` is `issuer-ed25519.pkcs8.der` in the issuer directory. `systemd` has `unitName`, `systemDirectory` and `serviceUser`. The two files use different sockets. Leave out `upgrade` on a fresh server. `bootstrapFile` and `bindingPolicyFile` are the signed files, so an agent can only start after signing.

`LIFETIME` is one JSON object for the lifetime check.

| Field | Contents |
| --- | --- |
| `hostProvisionConfig` | The contents of `PROVISION`. The check takes the policy, Wizard and TLS settings from it. |
| `hostAdmission` | `issuedAt` and `expiresAt` in milliseconds, copied from `bindingPolicyBody`. |
| `ownerPublishingGrant` or `managedPublishingRegistration` | The planned publishing terms, with at least `validFrom` and `expiresAt` in seconds. Use `ownerPublishingGrant` with the two dates from `TERMS`, because the registration is not signed yet. The check refuses a bundle with neither. |
| `danceOwnerWindow` | `validFromSeconds` and `expiresAtSeconds`, if the site has Dance. |
| `directoryRegistrar` | `validUntil`, if known. |

`PREFLIGHT` contains that same object as `lifetimes`, and these.

| Field | Contents |
| --- | --- |
| `signingHelper` | `signingOrigin`, [`expectedClosureSha256`](BARE-SERVER-GUIDE.md#step-5-describe-the-services-to-the-server) with `0x`, `openerOrigin` and optional `requiredPurposes`. `openerOrigin` is `http://localhost:<frontPort>`. |
| `enrollment` | `origin`, with optional `probePath`. |
| `wizard` | `origin`, the local Wizard address with its port. Leave this row out before pairing. |
| `rpc` | `url`, `expectedChainId` as `6343`, and `maxSafeBlockAgeSeconds`. |
| `dns` | `hostname` and `expectedIps`. |

Never put a session cookie in this file. The check refuses it.

The provisioning check requires `hostAdmission` inside `lifetimes`. Without it, the `host_admission` row is `REFUSE_MISSING`. The real admission is not signed until the installation, and it then takes its end date from the policy. So use the policy’s own two dates, written out in the policy as numbers. Do not choose others. The lifetime check infers the same window when the object is absent, but add `--require-host-admission` so that both checks read the same thing. `issuedAt` must not be in the future, and at least five years must remain.

### Check the recognition binding before signing

Do this before the host issuer signs anything and before the owner registers on the chain. The signed policy and the registration both carry the recognition profile, and the profile fixes the digest of the binding. A wrong binding is otherwise found only when the cloud commands run, as `recognition_provider_binding_changed`. By then, a corrected binding no longer matches the registered profile.

`binding.accessKeySha256` must be `hashJson({ accessKey: ACRCLOUD_ACCESS_KEY })`. That is `0x` and the SHA-256 of the canonical JSON text `{"accessKey":"<value>"}`, with no spaces and no newline. It is not the SHA-256 of the key by itself, so do not use `sha256sum` on the key. `packages/recognition/provider-binding.ts:19` compares this value, and `harness/managed-install-cloud.ts:91` compares it again with the key that ACRCloud reports for the project, when it reports one.

Run both commands from the operator tools folder. They read `ACRCLOUD_ACCESS_KEY` from Infisical themselves, with the operator’s signed-in CLI profile. `PROJECT_ID` is the operator’s project and `KEY_PATH` is the folder that holds the key, for example `/services/<prefix>/bootstrap`. Never type the key in a command. The first prints the value for `accessKeySha256`.

```sh
node --input-type=module - "$PROJECT_ID" "$KEY_PATH" <<'JS'
import { pathToFileURL } from "node:url"
const { hashJson } = await import(pathToFileURL("packages/community/common.ts").href)
const { openInfisicalCli } = await import(pathToFileURL("harness/launch-deploy.ts").href)
const [projectId, secretPath] = process.argv.slice(2)
const read = await openInfisicalCli("https://app.infisical.com", process.env)
const accessKey = await read({ projectId, environment: "staging", secretPath, secretName: "ACRCLOUD_ACCESS_KEY" })
if (!accessKey || /\s/.test(accessKey)) throw Error("access_key_missing_or_has_whitespace")
console.log(hashJson({ accessKey }))
JS
```

Put that value in the binding, then calculate `providerBindingSha256` from the whole binding and `sha256` from the profile, in that order. Save the binding as `BINDING`, a private JSON file. The second command reads `BINDING` and the final `PROVISION`. Use the operator’s copy of `PROVISION`, and compare its SHA-256 with the file on the server. It writes nothing and contacts only Infisical. It prints only two public digests and whether each comparison passed.

```sh
node --input-type=module - "$PROVISION" "$BINDING" "$PROJECT_ID" "$KEY_PATH" <<'JS'
import { readFile } from "node:fs/promises"
import { pathToFileURL } from "node:url"
const load = (file) => import(pathToFileURL(file).href)
const { canonical, hashJson } = await load("packages/community/common.ts")
const { validateProviderBinding } = await load("packages/recognition/provider-binding.ts")
const [provision, binding] = await Promise.all(
  process.argv.slice(2, 4).map(async (file) => JSON.parse(await readFile(file, "utf8"))))
const { openInfisicalCli } = await load("harness/launch-deploy.ts")
const [projectId, secretPath] = process.argv.slice(4)
const read = await openInfisicalCli("https://app.infisical.com", process.env)
const accessKey = await read({ projectId, environment: "staging", secretPath, secretName: "ACRCLOUD_ACCESS_KEY" })
if (!accessKey || /\s/.test(accessKey)) throw Error("access_key_missing_or_has_whitespace")
const profile = provision.wizard.configuration.policies.recognition
const { sha256, ...unsigned } = profile
const copies = provision.bindingPolicyBody.graph.applicationBindings
  .filter(({ name }) => name === "RECOGNITION_PROFILE_JSON")
const checks = {
  accessKeySha256: hashJson({ accessKey }) === binding.accessKeySha256,
  providerBindingSha256: hashJson(binding) === profile.providerBindingSha256,
  profileSha256: hashJson(unsigned) === sha256,
  policyCopy: copies.length === 1 && canonical(JSON.parse(copies[0].text)) === canonical(profile)
}
let validateBinding = "ok"
try {
  validateProviderBinding(binding, profile, { host: binding.identifyHost, accessKey, accessSecret: "" })
} catch (error) {
  validateBinding = error.code ?? "failed"
}
const ready = validateBinding === "ok" && Object.values(checks).every(Boolean)
console.log(JSON.stringify({ ready, checks, validateBinding,
  providerBindingSha256: hashJson(binding), profileSha256: hashJson(unsigned) }, null, 2))
if (!ready) process.exitCode = 1
JS
```

Continue only with `"ready": true`. The reviewer records the two digests. If `accessKeySha256` is `false`, correct that field first, then recalculate the other two digests and both copies of the profile. Run the check again after any change to `PROVISION`, the binding or the access key. It takes the identify host from the binding, so compare that host, the bucket and the project with the ACRCloud console yourself. It does not test the access secret or the catalog.

Run this check again before approvals 3 and 4, against the same files. The reviewer makes these comparisons at each point.

| Before | What must pass |
| --- | --- |
| Host signing | The binding check, the host policy, the enrollment policy, the Rewards profile and [the drawing key check](#check-the-drawing-key-on-the-server) |
| Approval 1 | The drawing key check again, with the signed policy |
| Approval 3 | The binding check, the signed registration, recognition settings, package, install config and receiver file |
| Approval 4 | The binding check, the applied publishing attachment and [the activation batch](BARE-SERVER-GUIDE.md#approval-4-turn-on-study-karaoke-and-dance) |

If `recognition_provider_binding_changed` appears after the owner has registered, stop and keep every record. Do not edit the binding or the profile to make it pass. The reviewer first checks whether Infisical holds the wrong access key. If the binding itself is wrong, the registered profile is wrong too, and correcting it needs a new host signature and a new registration.

### Import the release

Check the hashes of the final provisioning and inspection files. Ensure the release parent is private and the installation destination is absent. Run the import as the service account. Use the installed Node and loader for subsequent host commands.

```sh
/usr/bin/python3 -I -B "$RECEIVER_TOOL" import "$INBOX" "$SHIPMENT_SHA256" \
  "$PROVISION" "$PROVISION_SHA256" "$INSPECT" "$INSPECT_SHA256"
NODE="$RELEASE/toolchain/node"
LOADER="$RELEASE/toolchain/node_modules/tsx/dist/loader.mjs"
LINUX="$RELEASE/source/deploy/linux"
```

The import prints one line of JSON. If it contains `ociBindingFile`, which happens only with the containerd image store, run the next command. Otherwise skip it. `RESOURCE_DIR` is `target.resourceDirectory` in the policy, and `CONFIG_DIGEST` is the container’s `imageId` there.

```sh
"$NODE" --import "$LOADER" "$LINUX/docker-image-identity.ts" \
  --action verify-binding --resource-dir "$RESOURCE_DIR" --config-digest "$CONFIG_DIGEST"
```

### Prepare, sign and provision

Confirm Docker is running. The configured socket must be a real local socket with mode `0660` and a nonzero group ID. The attended command below assumes the group is `docker`. Check the configured path itself, as the account that will run `prepare`.

```sh
DOCKER_SOCKET=$(jq -er .bindingPolicyBody.target.socket "$PROVISION")
test "$(realpath -e "$DOCKER_SOCKET")" = "$DOCKER_SOCKET" && echo docker_socket_canonical
stat -c '%F gid=%g group=%G mode=%a' "$DOCKER_SOCKET"
```

Require `docker_socket_canonical`, the type `socket`, a nonzero group ID and mode `660`. `prepare` prints the group as `dockerSocketGid`, so compare the two before signing. Confirm the lifetime and provisioning inputs supplied by the release operator using the matching preflight bundles.

```sh
"$NODE" --import "$LOADER" "$LINUX/web2-lifetime-preflight.ts" --bundle "$LIFETIME" --require-host-admission
"$NODE" --import "$LOADER" "$LINUX/web2-provisioning-preflight.ts" --bundle "$PREFLIGHT"
```

Leave `wizard` out of `PREFLIGHT` for this first run. Only `storage_provider` and `speech_provider` may then refuse, with `REFUSE_MISSING_EVIDENCE`, because the owner has not entered those keys yet. `WAITING` means that the chain’s safe block is old, so run the check again. Resolve any other failures first. The second run comes later, in [Check again with the Wizard](#check-again-with-the-wizard). Do not go on until [the recognition binding check](#check-the-recognition-binding-before-signing) has printed `"ready": true` for this exact `PROVISION`. If the site has Rewards, [the drawing key check](#check-the-drawing-key-on-the-server) must pass too. Choose one fresh attempt ID. Prepare both signing requests and have the issuer check the commitment against the intended installation before signing. The signed files go into a new private output directory outside the issuer and captured roots.

```sh
"$NODE" --import "$LOADER" "$LINUX/web2-host-provision-cli.ts" \
  --config "$PROVISION" --action prepare --attempt "$ATTEMPT" > "$PRIVATE_DIR/config/prepare.json"
HOST_COMMITMENT=$(jq -er .commitmentDigest "$PRIVATE_DIR/config/prepare.json")
jq '{attemptId, installationId, issuerDigest, commitmentDigest, dockerSocketGid}' "$PRIVATE_DIR/config/prepare.json"
jq -r .commitmentDigest "$STATE/provision-state/commitment.json"
```

`HOST_COMMITMENT` is the `commitmentDigest` that `prepare` prints, 64 hex characters without `0x`. `prepare` also saves it in `commitment.json`, so the last two outputs must agree. It covers the exact release and policy that the issuer is about to sign. The reviewer confirms that the installation ID and issuer digest are the intended ones and that `PROVISION` has not changed since the review. If the shell is lost, read the value again from `prepare.json`. Then sign.

```sh
"$NODE" --import "$LOADER" "$LINUX/web2-host-issuer-cli.ts" \
  --action sign --issuer-dir "$ISSUER" --provision-config "$PROVISION" \
  --attempt "$ATTEMPT" --commitment "$HOST_COMMITMENT" \
  --bootstrap-out "$SIGNED_BOOTSTRAP" --binding-policy-out "$SIGNED_POLICY"
```

Next, run the temporary agent once in the background and stop it cleanly. Provisioning needs proof that this exact process has gone. Do all of this in one shell of the service account. Leave the publishing credential out of the temporary configuration.

```sh
umask 077
"$NODE" --import "$LOADER" "$LINUX/web2-host-agent-cli.ts" \
  --action serve --config "$TEMP_AGENT" > "$PRIVATE_DIR/config/temp-agent.log" 2>&1 &
TEMP_PID=$!
for TRY in $(seq 30); do test -S "$TEMP_SOCKET" && break; sleep 1; done
TEMP_TICKS=$(sed 's/.*) //' "/proc/$TEMP_PID/stat" | cut -d' ' -f20)
stat -c '%F %a %U' "$TEMP_SOCKET"
printf "TEMP_PID='%s'\nTEMP_TICKS='%s'\n" "$TEMP_PID" "$TEMP_TICKS" | tee "$PRIVATE_DIR/config/temp-agent.env"
```

The first line must show a `socket` that belongs to the service account, and both numbers must be filled in. `TEMP_TICKS` is the process’s start time, field 22 of `/proc/<pid>/stat`. If the socket is missing after 30 seconds, read `temp-agent.log` and stop. Otherwise stop the agent.

```sh
kill -TERM "$TEMP_PID"
wait "$TEMP_PID" && echo temporary_agent_stopped
```

Require `temporary_agent_stopped`. It should take a few seconds. After a minute without it, stop and ask the operator. Do not use `kill -9`. Then check the shutdown and provision.

```sh
. "$PRIVATE_DIR/config/temp-agent.env"
TEMP_ARGS=(--temp-agent-socket "$TEMP_SOCKET" --temp-agent-pid "$TEMP_PID" --temp-agent-start-ticks "$TEMP_TICKS")
"$NODE" --import "$LOADER" "$LINUX/web2-host-provision-cli.ts" \
  --config "$PROVISION" --action verify-shutdown "${TEMP_ARGS[@]}"
"$NODE" --import "$LOADER" "$LINUX/web2-host-provision-cli.ts" \
  --config "$PROVISION" --action provision --attempt "$ATTEMPT" \
  --bootstrap-signature "$SIGNED_BOOTSTRAP" --binding-policy-signature "$SIGNED_POLICY" \
  "${TEMP_ARGS[@]}"
```

### Check again with the Wizard

After the owner saves both provider keys and before Connect wallet, repeat the server checks as the service account. Use the original bundle without `wizard`. Keep the session in the paired browser.

```sh
"$NODE" --import "$LOADER" "$LINUX/web2-provisioning-preflight.ts" \
  --bundle "$PREFLIGHT" --server-only
```

Every server row must pass. The paired service separately requires both latest saved provider observations to be successful and its home directory to match the signed target at this start. It checks before offering approval 1 and again on receipt. Recheck or replace a refused key. Stop for administrator review if the signed home directory cannot be confirmed.

### Check the drawing key on the server

Skip this if the site has no Rewards. Run it twice as the service account on the server, after the release is imported. The first run is before the host issuer signs, with `POLICY_FILE` set to `PROVISION`. The second is before approval 1, with `POLICY_FILE` set to `SIGNED_POLICY`, the signed `binding-policy.json`. Together they show that the key file still matches what was signed.

It uses the release’s own `verifyWeb2DrawingKeyCustody`, the check that otherwise runs only when the site starts, and `verifyWeb2DrawingKeySelection`, which also covers the Karaoke and Dance directories. Those functions read the key inside this process. Nothing prints, copies or hashes it.

```sh
umask 077; ulimit -c 0
"$NODE" --import "$LOADER" --input-type=module - "$RELEASE" "$POLICY_FILE" <<'JS'
import { readFile } from "node:fs/promises"
import { join } from "node:path"
import { pathToFileURL } from "node:url"
const [release, file] = process.argv.slice(2)
const load = (name) => import(pathToFileURL(join(release, "source/deploy/linux", name)).href)
let result = { ready: false, reason: "check_failed" }
try {
  const { verifyWeb2DrawingKeyCustody, verifyWeb2DrawingKeySelection } = await load("web2-drawing-key.ts")
  const { DRAWING_KEY_BINDING } = await load("web2-private-practice-release.ts")
  const document = JSON.parse(await readFile(file, "utf8"))
  const policy = document.bindingPolicyBody ?? document.body
  const selection = policy.privatePracticeTemplate
  const { profile, drawingKeyFile } = selection.rewards
  if (!profile.drawingWallet || !drawingKeyFile) throw Error("drawing_account_missing")
  await verifyWeb2DrawingKeyCustody({ ...policy.graph,
    applicationBindings: [{ name: "REWARDS_PROFILE_JSON", text: JSON.stringify(profile) }],
    secretBindings: [{ name: DRAWING_KEY_BINDING, path: drawingKeyFile }] })
  await verifyWeb2DrawingKeySelection(policy.graph, selection)
  result = { ready: true, signed: document.body !== undefined, drawingWallet: profile.drawingWallet }
} catch (error) {
  if (/^[a-z0-9_]{3,80}$/.test(error?.message ?? "")) result.reason = error.message
}
console.log(JSON.stringify(result))
if (!result.ready) process.exitCode = 1
JS
```

Continue only with `"ready":true` and the drawing address you expect, and with `"signed":true` on the second run. The refusals are listed under [The drawing account](#the-drawing-account). After setup, check this file only by its size, mode and owner with `stat`. Never open it.

### Prepare the publishing credential

Do this after provisioning and before `emit-unit`, because that command already checks the credential file. Run it once as the service account. Set `CREDENTIAL_FILE` to an unused absolute path in the key agent’s private key directory, outside every captured root. The command refuses an existing file. It prints nothing.

```sh
"$NODE" --input-type=module - "$CREDENTIAL_FILE" <<'JS'
import { randomBytes } from "node:crypto"
import { open } from "node:fs/promises"
const file = await open(process.argv[2], "wx", 0o600)
try {
  await file.writeFile(randomBytes(32).toString("base64url"))
  await file.sync()
} finally {
  await file.close()
}
JS
/usr/bin/sha256sum "$CREDENTIAL_FILE"
```

The file must be 43 bytes with no newline. The private bytes never leave the server. Send the service issuer only the reference `service-auth`, the generation `1` and the printed SHA-256 with `0x` in front.

Add a fourth entry to the `keys` list in the persistent agent configuration, `AGENT`. Keep the existing entries unchanged. Copy `managedInputsFile` and the trust record from `managedInputsFile` and `managedInputsTrust` in the provisioning file. The trust record has only `keyId` and `spki`.

```json
{
  "ref": "service-auth",
  "generation": 1,
  "path": "<absolute CREDENTIAL_FILE>",
  "bytes": 43,
  "attended": {
    "managedInputsFile": "<managedInputsFile from provisioning>",
    "inputsTrust": {
      "keyId": "<managedInputsTrust keyId>",
      "spki": "<managedInputsTrust spki>"
    }
  }
}
```

Do not leave out `attended`. Without it the credential is an ordinary active key and this handoff cannot work. With it, the agent withholds the credential until it has verified the first delivery. The directory that will hold `managedInputsFile` must already exist, belong to the service account and have mode `0700`. The file itself must be absent.

```sh
"$NODE" --import "$LOADER" "$LINUX/web2-host-agent-cli.ts" \
  --action emit-unit --config "$AGENT"
```

It prints `emittedUnitPath`, the file to install in the next section.

### Install the two services

Both unit files already exist, mode `0600`, under the service account.

| Unit | File | Printed by |
| --- | --- | --- |
| Key agent, `AGENT_FILE` | `<controlDirectory in AGENT>/<systemd.unitName in AGENT>`, so `<private>/agent-control/<key agent unit>` | `emit-unit`, as `emittedUnitPath` |
| Web service, `WEB_FILE` | `<provisionStateDirectory>/<systemd.unitName in PROVISION>`, so `<state>/provision-state/<web unit>` | `provision`, as `diagnostics.systemdUnit.emittedUnitPath` |

The administrator checks that both files exist and that neither name is in use, then installs them. The second command must list nothing.

```sh
sudo ls -l "$AGENT_FILE" "$WEB_FILE"
systemctl list-unit-files --no-legend "$AGENT_UNIT" "$WEB_UNIT"
```

```sh
sudo install -m 0644 "$AGENT_FILE" "/etc/systemd/system/$AGENT_UNIT"
sudo install -m 0644 "$WEB_FILE" "/etc/systemd/system/$WEB_UNIT"
```

For this dedicated HTTPS site, check the signed configuration has no shared HNS redirect. Check that Caddy runs as the service user, that 80 and 443 are free and that [the firewall permits them](#open-the-firewall). Read the port limit with `cat /proc/sys/net/ipv4/ip_unprivileged_port_start`. If it exceeds 80, the administrator must allow the service to bind low ports. The settings below grant that capability to the control process and its children. Stop here for shared HNS redirect. That route needs a port floor of 80 or lower first, and the release then takes the capability away from Caddy. The setup program does both checks, see [the low ports](BARE-SERVER-GUIDE.md#open-the-low-ports-for-a-handshake-name).

Keep the generated units unchanged. For the permanent web service, the administrator creates the root-owned directory `/etc/systemd/system/<web-unit>.d` and a root-owned `0644` file named `site.conf` inside it. Substitute the complete web unit name including `.service` and the exact signed home path. If both ports already allow unprivileged listeners, omit the two capability lines here and both capability flags from the attended command below. Leave the key agent unchanged.

```ini
[Service]
Environment=HOME=<signed-home>
AmbientCapabilities=CAP_NET_BIND_SERVICE
CapabilityBoundingSet=CAP_NET_BIND_SERVICE
```

Arrange a period without reboots until setup finishes. Check the effective settings after reloading. Enable both units without starting either one. The second `provision` checks readiness against the existing signed installation and enabled unit. It is idempotent for this same configuration and completed attempt. Do not request new signatures.

```sh
sudo systemctl daemon-reload
systemctl show "$WEB_UNIT" -p Environment -p AmbientCapabilities -p CapabilityBoundingSet
sudo systemctl enable "$AGENT_UNIT" "$WEB_UNIT"
```

Then the service account checks them. Load `temp-agent.env` again if this is a new shell.

```sh
. "$PRIVATE_DIR/config/temp-agent.env"
TEMP_ARGS=(--temp-agent-socket "$TEMP_SOCKET" --temp-agent-pid "$TEMP_PID" --temp-agent-start-ticks "$TEMP_TICKS")
"$NODE" --import "$LOADER" "$LINUX/web2-host-agent-cli.ts" \
  --action verify-unit --config "$AGENT"
"$NODE" --import "$LOADER" "$LINUX/web2-host-provision-cli.ts" \
  --config "$PROVISION" --action provision "${TEMP_ARGS[@]}"
```

The administrator has now enabled both units. Require live enablement and `readiness.ready=true`. Check the fourth key entry once more, then start only the key agent. Confirm the web unit is inactive. An enabled web unit starts at reboot. If a reboot occurs, the permanent unit starts in place of the attended session, and it takes over a lease that the attended service left. Inspect both units first. Before approval 2, the administrator stops the web unit with `sudo systemctl stop "$WEB_UNIT"` and confirms that it is `inactive` and that the lease is gone before another attended session. After approval 2, start nothing and ask the reviewer.

```sh
sudo systemctl start "$AGENT_UNIT"
systemctl is-active "$AGENT_UNIT"
systemctl is-active "$WEB_UNIT"
```

The expected last answer is `inactive`, which returns a nonzero exit code. Do not restart the agent without a reason. If it does restart, the running service checks the new socket and the agent’s identity and goes on by itself. A request made while no agent listens fails, and a later one works. Do not restart the service for it.

### Open the firewall

Ports 80 and 443 must be open in two places. In the hosting provider’s console, allow incoming TCP 80 and 443 to this server if the provider has a firewall. On the server, the administrator checks `ufw`. If it prints `inactive`, skip the other two commands.

```sh
sudo ufw status
sudo ufw allow 80/tcp
sudo ufw allow 443/tcp
```

Do not open the setup ports, the application port or Docker.

### Start the attended session

The attended service must not depend on anyone’s terminal. Run it as a detached unit, as below. Do not use `systemd-run --pty` or `systemd-run --pipe`, including the `--pty` example in [`deploy/linux/README-web2-host-provision.md`](../deploy/linux/README-web2-host-provision.md). With either one, a dropped SSH connection can end the session. The service now treats `SIGHUP` as a normal stop and releases its lease, but the owner’s session is lost all the same.

The owner needs a terminal and the SSH command. The code’s 24 hours begin when the setup page starts, not when the owner receives the code.

The administrator runs this, in the administrator’s own shell with [the shared values](#save-the-values-both-accounts-use) loaded. The service account does not run it and needs no `sudo`. `sudo` may ask for the administrator’s password, and then starts the service as the service account. `SIGNED_HOME` must be the same home path as for the permanent service. Only one controller can run at a time.

```sh
sudo -v
SESSION_OUT=$(sudo -u "$SERVICE_USER" mktemp -d -p "$PRIVATE_DIR" attended.XXXXXX)
sudo -u "$SERVICE_USER" install -m 0600 /dev/null "$SESSION_OUT/stdout"
echo "$SESSION_OUT"
sudo systemd-run --service-type=exec \
  --unit=pirate-web2-attended --uid="$SERVICE_USER" \
  --property=SupplementaryGroups=docker --property=UMask=0077 --property=LimitCORE=0 \
  --property=KillMode=control-group --property=SendSIGKILL=yes --property=TimeoutStopSec=90 \
  --property=StandardInput=null --property=StandardError=journal \
  --property="StandardOutput=file:$SESSION_OUT/stdout" \
  --property=AmbientCapabilities=CAP_NET_BIND_SERVICE \
  --property=CapabilityBoundingSet=CAP_NET_BIND_SERVICE \
  --setenv=HOME="$SIGNED_HOME" --setenv=PATH=/usr/bin:/bin \
  --setenv=PIRATE_WEB2_ATTENDED=1 \
  "$NODE" --import "$LOADER" "$LINUX/web2-service-boot.ts" \
  "$SERVICE_DIR/web2-local-installation.json"
```

Note the printed directory. After a lost login, set `SESSION_OUT` to it again. The command returns at once and the service keeps running when you log out. The pairing code goes to the private file and not to the journal. Next, [check the code and the pairing](#check-the-code-and-the-pairing).

### Check the code and the pairing

The file stays empty while the service checks the release and its own files. Wait for the code with this. It stops by itself after two minutes.

```sh
for TRY in $(seq 60); do
  if sudo grep -q '^Private pairing code' "$SESSION_OUT/stdout"; then echo code_ready; break; fi
  if test "$(systemctl show pirate-web2-attended.service -p ActiveState --value)" != active; then echo attended_not_running; break; fi
  sleep 2
done
```

On `code_ready`, show the file. It has a forwarding command, a line “Then open” with a link that connects by itself and a line “Private pairing code”. While nobody has paired, a new line with an expiry time is added when the old code runs out, so use the last one.

```sh
sudo cat "$SESSION_OUT/stdout"
```

Give the owner only the code and the port, by phone or in a private message to them alone. The code works once, for 24 hours, and only through the SSH tunnel. Do not send the file or put the code in a group chat, a ticket or a log.

If it printed `attended_not_running`, or nothing after two minutes, the file will not help. The reason is in the journal.

```sh
systemctl show pirate-web2-attended.service -p ActiveState -p Result -p ExecMainStatus -p MainPID
sudo journalctl --no-pager -n 50 -u pirate-web2-attended.service
```

| Journal text | Meaning |
| --- | --- |
| `web2_docker_socket_access_denied` | The Docker socket’s group is not `docker`. Recheck it as in [Prepare, sign and provision](#prepare-sign-and-provision). |
| `web2_service_home_mismatch` | `SIGNED_HOME` is not the signed value. |
| `web2_service_runtime_directory_invalid` | [The runtime directory](#confirm-the-runtime-directory) is missing or has the wrong owner or mode. |
| `web2_service_control_owner_still_active`, `EADDRINUSE` or a code that ends in `not_reclaimable` | Another service holds the lease or a port, or an earlier one left something that is not certainly dead. See [After an unclean exit](#after-an-unclean-exit). |
| “Waiting for network confirmation; service will retry startup.” | The chain’s safe block was too old. This unit does not retry by itself. When [the safe-block check](BARE-SERVER-GUIDE.md#connect-the-wallet) passes and `sudo test -e "$CONTROL_DIR/active-web2-service.json"` finds no lease, run `sudo systemctl reset-failed pirate-web2-attended.service` and start again. |
| “Service still owns unresolved process custody.” | The start failed and the service is holding on to what it began. Do not start another. Ask the operator. |
| Nothing, and the unit is `active` | It is still starting. Wait two more minutes, then ask the operator. |

Two minutes is a cautious limit, not a measured one. In the recorded run, opening the Wizard took 27 seconds in all. If the unit is `failed` for any other reason, treat it as [an unclean exit](#after-an-unclean-exit) before you try again.

To see whether pairing has worked, run this on the server at any time. It uses no code and does not count as an attempt.

```sh
curl --silent --output /dev/null --write-out '%{http_code}\n' --max-time 5 --ipv4 "http://localhost:$FRONT_PORT/"
sudo find "$STATE/pairing" -type f -name 'paired-*.json' | wc -l
```

| Page | Files | Meaning |
| --- | --- | --- |
| `000` | Any | The setup page is not listening. Look at the unit and the journal. |
| `200` | `0` | Waiting. The code is still valid, so the owner can try it again. |
| `403` | `0` | The code has expired or was tried ten times, and nobody has ever paired. [Get a fresh code](#get-a-fresh-code-before-pairing). |
| `403` | `1` | Pairing succeeded. Never restart the session for a code. |
| Any other pair | | Stop and ask the reviewer. |

The service writes one `paired-….json` file at the moment it accepts a code. In the browser, success means that the address becomes `/?setup=linux-web2` and the Wizard opens on “Name your community”. If the server shows `403` and `1` but the owner still sees no Wizard, the code was used and the reply was lost. Do not restart. Ask the operator.

Once pairing has worked, delete the output directory. The running service does not need it.

```sh
case "$SESSION_OUT" in "$PRIVATE_DIR"/attended.??????) sudo rm -r -- "$SESSION_OUT" ;; *) echo wrong_directory ;; esac
```

### Get a fresh code before pairing

This unit has no terminal, so it cannot accept `pair`, although the page “Pairing code required” also mentions it. The service adds a new code as the last line of the output file when the old one’s 24 hours are over, or 30 minutes after ten wrong tries. The output file must stay in place with mode `0600`, or no new code is written. If you cannot wait, a clean stop and a new start also give a new code. Use this section only while the check above shows `0` files. Nothing is installed or on the chain at that point, so a clean restart loses nothing. The checks in [Stop the attended session](#stop-the-attended-session) are for the end of setup and do not apply here.

First stop it and wait.

```sh
if test "$(sudo find "$STATE/pairing" -type f -name 'paired-*.json' | wc -l)" = 0
then sudo systemctl kill --kill-whom=main --signal=SIGTERM pirate-web2-attended.service
else echo already_paired_do_not_continue; fi
for TRY in $(seq 60); do
  STATE_NOW=$(systemctl show pirate-web2-attended.service -p ActiveState --value)
  case "$STATE_NOW" in
    inactive) if sudo test -e "$CONTROL_DIR/active-web2-service.json"; then echo lease_still_present; else echo released; fi; break ;;
    failed) echo failed; break ;;
    *) echo waiting; sleep 2 ;;
  esac
done
```

Continue only on `released`. After `already_paired_do_not_continue`, press Ctrl+C and leave the service alone. On `lease_still_present`, `failed` or two minutes of `waiting`, change nothing more and follow [After an unclean exit](#after-an-unclean-exit).

Then delete the old output directory with the command above, make sure the owner is ready, and run the start command again from the top of [Start the attended session](#start-the-attended-session). The owner can keep the same tunnel and port. They reload the page and enter the new code.

Before the owner goes on, confirm the launcher and its child have the signed `HOME` and expected port permissions. Once the site starts, verify the owners of both listening sockets with `sudo ss -lntp`. Return to [Open the Wizard](BARE-SERVER-GUIDE.md#open-the-wizard), and read the [Wizard page notes](#wizard-page-notes).

### Stop the attended session

Do this on purpose, once, after approval 4 is confirmed. For a new pairing code before setup, use [the short procedure](#get-a-fresh-code-before-pairing) instead. First, as the service account, confirm that revision 2 is active and that the unit’s main process is the launcher.

```sh
umask 077
env -u NODE_PATH -u NODE_OPTIONS "$NODE" --import "$LOADER" "$LINUX/web2-host-inspect-cli.ts" \
  "$SERVICE_DIR/web2-local-installation.json" > "$EVIDENCE/inspect-before-stop.json"
jq -e '.installation.configurationRevision.activeRevision == 2' "$EVIDENCE/inspect-before-stop.json"
systemctl show pirate-web2-attended.service -p MainPID -p ExecMainStartTimestamp
ps -o pid,user,args -p "$(systemctl show pirate-web2-attended.service -p MainPID --value)"
```

Then the administrator signals only that process.

```sh
sudo systemctl kill --kill-whom=main --signal=SIGTERM pirate-web2-attended.service
```

The launcher passes the signal on, and the service closes the site, its sockets and its lease in order. `systemctl stop` also sends `SIGTERM`, but to every process in the unit at once, and it kills whatever is left after a time limit. Use the command above for this unit. The application container keeps running, which is expected.

The administrator repeats this check until it prints `attended_released`. It says what it is waiting for. Do not start the permanent unit before that. If it still says `waiting` after five minutes, treat it as stalled and ask the reviewer. That limit is a precaution, because no normal time has been measured.

```sh
(
set -eu
STATE_NOW=$(systemctl show pirate-web2-attended.service -p ActiveState --value)
test "$STATE_NOW" = inactive || { test "$STATE_NOW" = failed && echo failed || echo waiting; exit 1; }
for FILE in "$CONTROL_DIR/active-web2-service.json" "$INPUTS_DIR"/community-{pin,speech}.sock
do sudo test ! -e "$FILE" && sudo test ! -L "$FILE" || { echo "still_present ${FILE##*/}"; exit 1; }; done
for FILE in "$INPUTS_DIR"/community-{telegram,dance-renderer}.sock
do sudo -u "$SERVICE_USER" /usr/bin/python3 -I -c '
import os, socket, stat, sys
folder, name = os.path.split(sys.argv[1])
os.chdir(folder)
try:
    st = os.lstat(name)
    if not stat.S_ISSOCK(st.st_mode) or st.st_uid != os.getuid(): sys.exit(1)
    with socket.socket(socket.AF_UNIX) as s:
        s.settimeout(2)
        s.connect(name)
except (FileNotFoundError, ConnectionRefusedError):
    sys.exit(0)
sys.exit(1)
' "$FILE" 2>/dev/null || { echo "still_in_use ${FILE##*/}"; exit 1; }; done
LISTENERS=$(sudo ss -Hlnt '( sport = :80 or sport = :443 )')
test -z "$LISTENERS" || { echo port_still_in_use; exit 1; }
echo attended_released
)
```

A Dance or Telegram socket that refuses connections may stay after a clean stop, and the next start replaces it. If the unit is `failed`, or is inactive while the check prints `still_present` or `still_in_use`, treat it as [an unclean exit](#after-an-unclean-exit).

## File formats

The guide builds these files with commands. The tables say what each field means and what is refused.

### Setup choices and services

| `choices.json` | Meaning |
| --- | --- |
| `schema`, `hostname`, `serverIpv4` | `pirate.web2-host-setup/1`, the lowercase hostname and the public address |
| `communityKey` | `0x` and 64 lowercase hex characters. Without it, setup makes one |
| `shipment` | `sha256`, with `directory` or an HTTPS `url` |
| `features` | Any of `study`, `karaoke`, `dance`, `live`, `rewards`, `telegram`. `study` and `karaoke` need `dance`. `telegram` adds the Wizard's optional step for a bot, and has no part in `services.json` |
| `drawingSender`, `installDocker` | `true` or `false`, by default `false` |
| `serviceUser` | Leave it out. Setup uses the account with ID `1000`, or creates `pirate` if there is none |
| `services`, `recognition` | Added in step 6. `file` and `sha256`, and `binding` and `credentials` |
| `caddy`, `ports` | A local copy of Caddy, and `front`, `inner` and `upstream` |
| `hnsHostname` | One Handshake name of two labels that redirects to `hostname`. Leave it out if the owner enters it on [the names page](BARE-SERVER-GUIDE.md#choose-the-names). Needs `net.ipv4.ip_unprivileged_port_start` at 80 or lower, see [the low ports](BARE-SERVER-GUIDE.md#open-the-low-ports-for-a-handshake-name) |
| `ensName`, `ensKey`, `ensRpcUrl` | The ENS name of the site. Setup makes and signs its page. Not together with `ensMirrorAdmissionFile`. See [ENS name](BARE-SERVER-GUIDE.md#ens-name) |
| `reportUrl` | The `https` address of a page where visitors report a post, on a domain name and without `?` or `#`. Ask the community owner for it. Without it the site shows no Report. You can change it until setup shows the review. Once the owner has signed the plan it is fixed: no upgrade can add, change or remove it. So name a page that the owner controls and can keep at that address |
| `ensMirrorAdmissionFile` | Path of the host-signed ENS mirror admission, a private file of the service account. Needs `mirrors` in `services.json`, 1 to 16 CIDs with the `rootCid` of the admission |

The commitment covers the exact bytes of the admission. A fault in the redirect or in the admission at a later start switches off only that name. The journal says `hns_redirect_disabled` or `ens_mirror_disabled` with a reason, the host inspection shows the same under `names`, and the site itself still starts. `ingress_port_in_use` in the journal means that another program holds port 80 or 443.

After the first run, only `services`, `recognition`, `caddy` and, until the review, `ensName`, `ensKey`, `ensRpcUrl`, `ensMirrorAdmissionFile` and `reportUrl` may change. Any other change stops with `choices_changed`.

| Setup code | Meaning |
| --- | --- |
| `setup_part_changed`, `setup_program_not_from_this_release` | Extract the program and its folder again from this shipment |
| `dance_tools_missing` | Dance needs `ffmpeg` and `ffprobe` of the same version 6.1 with the encoders `libx264` and `aac`. Run `sudo apt-get install --yes ffmpeg`, then setup again |
| `service_user_must_be_uid_1000` | `serviceUser` names an account, but `existing` has ID `1000`. Remove `serviceUser` |
| `state_directory_not_empty`, `release_already_installed`, `port_in_use` | This is not a new host. Nothing was changed |
| `state_owner_mismatch` | Another installation owns the state folder. Nothing in it was changed. Do not continue this setup |
| `state_owner_missing`, `state_owner_invalid` | Setup cannot prove that the state folder belongs to this installation, because `installation-owner.json` is missing or damaged. Nothing in it was changed. Find out which installation made the folder before you do anything else |
| `host_setup_identities_incomplete` | Key creation was interrupted. Ask before you remove anything |
| `host_setup_drawing_sender_unsupported_by_release` | The release was built without `drawingSender`. No key was made |
| `command_failed` | A release command refused. `command` names it and `reason` has its code |
| `host_setup_recognition_identify_host_mismatch` | The binding is for another provider host |
| `recognition_credentials_not_private` | The key file must be a regular file with mode `0600`. It was removed, so send it again |
| `inputs_changed_after_prepare` | The services file or the ENS name changed after the review began |
| `host_not_ready` | The units were not accepted. The reasons are listed |
| `attended_service_stopped`, `attended_stop_failed`, `attended_not_released` | Follow [After an unclean exit](#after-an-unclean-exit) |
| `attended_output_missing` | The service runs, but its output file is gone. No new code can be written |
| `controller_already_running` | The permanent service is running. After an unplanned reboot, see [step 6 of the guide](BARE-SERVER-GUIDE.md#step-6-review-sign-and-open-the-setup-page) |

### Registration service request

| Field | Value |
| --- | --- |
| `directory` | Absolute path of a new empty directory, mode `0700`, that does not hold the request. |
| `prefix` | A new name for this service, `pirate-` plus up to 48 lowercase letters, digits or hyphens, not ending in a hyphen. It becomes the Worker’s name, and the database is `<prefix>-hosted-db`. Use a different one from `inputs.prefix` in `PACKAGE_INPUT`, which also names a Worker. |
| `accountId` | The Cloudflare account ID, 32 lowercase hex characters. |
| `projectId` | The UUID of the Infisical project whose `staging` environment holds the state password under `/runner`. It is not a Cloudflare ID. |
| `registrarReference` | The name of the registrar key in that project, in capitals, digits and underscores. Never the key. |
| `policy` | The enrollment policy. |
| `rpcUrl`, `configurationGateway` | HTTPS addresses without login, query or fragment. The gateway ends in a slash, and so does an RPC address that has no path. |

The policy must also follow these rules, or `plan` refuses with `bootstrap_policy_invalid`.

- `serviceOrigin` is `https://<prefix>.<account’s Workers subdomain>.workers.dev`.
- `maxBroadcastAttempts` is `1`, and `controllerInitialWei` and `publisherInitialWei` are both `"0"`. The service therefore never funds the publisher. See [Fund the publisher](BARE-SERVER-GUIDE.md#step-6-review-sign-and-open-the-setup-page).
- `registrarRevision` is `"9"`, unless you use the profile below. For another revision, add the reviewed number to the request as `registrarRevision`, beside `policy`. The registrar must have room. Read it first, as in step 4 of the guide.

For a new staging directory with its own unused registrar, add `"profile": "fresh-staging"` to the request. These rules then replace the revision above, and a mistake refuses with `bootstrap_staging_policy_invalid`.

- `prefix` starts with `pirate-stage-`, `pilotId` is exactly the prefix, and `registrarReference` starts with `STAGING_`.
- `registrarRevision` is `"1"`, `inviteMaxSeconds` and `challengeSeconds` are `604800`, `maxSafeBlockAgeSeconds` is `600` and `maxPriorityFeePerGas` is `"0"`.
- The registrar has never sent a transaction, and its grant has no registrations and more than seven days left. Otherwise the refusal is `bootstrap_staging_grant_unavailable`.

### Values for the enrollment policy

The numbers in the guide’s policy are the ones the recorded installation used on chain `6343` on 21 December 2026. Amounts are decimal strings in wei. The operator of the registration service chooses them and the reviewer accepts them.

| Field | Where it comes from |
| --- | --- |
| `deployment`, `posts` | [The shared contracts](BARE-SERVER-GUIDE.md#step-2-community-key-and-contracts) |
| `registrar`, `registrarRevision` | The directory itself, printed in step 4 of the guide. The registrar’s key must be the secret that `registrarReference` names |
| `funder` | The public address that the operator of the service set aside for top-ups. It sends nothing here, because both initial amounts are `"0"` |
| `registrationGas`, `maxFeePerGas` | Gas limit and highest fee of the one registration transaction. The base fee must be at or below `maxFeePerGas` |
| `topupGas` | Gas limit of a top-up. Must be above zero although no top-up is sent |
| `extraFeeField`, `extraFeeCeiling` | `l1Fee` and the highest data fee to accept. With `none`, the ceiling must be `"0"`, and a receipt that shows a data fee stops with `unexpected_receipt_extra_fee` after the transaction was sent |
| `globalCeiling` | All that this service may ever reserve for registrations and top-ups |
| `communityCeiling` | The most reserved for one community |
| `recipientCeiling` | The most reserved for top-ups to one address. `"0"` is right when nothing is sent |

One registration reserves `registrationGas` times `maxFeePerGas`, plus `extraFeeCeiling`. Here that is 8,000,000 × 2,000,000 + 4,000,000,000,000 = 20,000,000,000,000 wei, or 0.00002 test ETH. `globalCeiling` must be at least that, and `communityCeiling` too. The reservation is charged in full and never returned, so the example allows exactly one registration. Multiply `globalCeiling` by the number of communities this service will register. The registrar’s balance must cover one reservation.

### Registration request

`REQUEST` is a private JSON file, mode `0600`, with exactly these four fields.

| Field | Value |
| --- | --- |
| `deployment` | Absolute path of the installed enrollment package directory. It contains `alchemy.run.ts` and `.alchemy/state`. |
| `journal` | Absolute path of a separate empty directory with mode `0700`. Use the same one for every command below. |
| `target` | `accountId`, `workerId`, `databaseId`, `projectId`, `registrarReference` and `packageDigest`, all from the `target` in `complete.json`. `projectId` is the Infisical project UUID. The digest is the SHA-256, with `0x`, of the exact `managed-web2-package.json`. |
| `selection` | `hostInstallationId`, `trust`, `hostPolicy` and `preparation`. |

In `selection`, `trust` is the host issuer’s `keyId` and `spki`, and `hostPolicy` is the whole signed binding policy from [Prepare, sign and provision](#prepare-sign-and-provision). `preparation` holds only `profile`, `config` and `uri` from `plan` in the Wizard’s `web2-wizard-original.json`, plus `noticeSha256` from the approved service policy. That plan exists only after the owner has connected the wallet, so prepare everything else beforehand. Never copy the whole Wizard file, which contains signatures.

### Approve a primary Handshake site

Only for a site whose own address is a Handshake name. Its registrar must name this one site before registration opens, and again before each later recheck. Do this after approval 1 and before `plan` of the opening. It uses none of the 15 minutes. Use the tools of the release that you install, because [the handoff program](BARE-SERVER-GUIDE.md#a-handshake-main-address-needs-the-handoff-program) that such a site needs refuses a registrar from other tools.

`SITE_REQUEST` is a private JSON file, mode `0600`, with `deployment` and `target` as in the registration request, `journal` as a new empty directory with mode `0700`, and `site` with these fields.

| Field in `site` | Where it comes from |
| --- | --- |
| `origin`, `communityId`, `installationId` | `.plan.config.app.origin`, `.plan.profile.communityId` and `.plan.profile.installationId` in `$STATE/wizard/web2-wizard-original.json` |
| `enrollmentId` | `.prepared.enrollmentId` in the same file |
| `ipv4`, `hostFingerprint` | `.body.ingress.tls.placement` in `$KEYS/signed/binding-policy.json` |
| `spkiSha256` | The digest printed by the command below |
| `features` | The list `features` from the site’s `choices.json`, for example `["study", "karaoke", "dance"]`, or `[]` for songs only. Needed only if the registrar’s route for this site has no [`practice` pin](../deploy/linux/README-hns-verifier.md). Name it as it is: the registrar cannot check it |
| `previousSequence` | The number `0` for the first approval. For a recheck or a new server, the newest approval in the registrar’s database. It must not be lower than `.body.sequence` in `$STATE/wizard/primary-approval.json` of the site. If it is, the registrar’s operator first [puts the missing approvals back](self-hosting/community-return.md#a-community-with-a-handshake-address) |

`hostFingerprint` and `spkiSha256` are 64 lowercase hex characters without `0x`. The administrator prints the second from the certificate that the signed policy names. It is the digest of the public key, not of the certificate.

```sh
CERT="$(sudo jq -er .body.ingress.tls.entrance.tlsCertFile "$KEYS/signed/binding-policy.json")"
sudo openssl x509 -in "$CERT" -pubkey -noout | openssl pkey -pubin -outform DER | sha256sum
```

```sh
node harness/enrollment-origin-cli.ts site-plan "$SITE_REQUEST"
node harness/enrollment-origin-cli.ts site-apply "$SITE_REQUEST" "$SITE_REVIEW"
```

The reviewer compares `site`, `change` and `previous` in the first answer and approves its `review` as `SITE_REVIEW`. Go on only after `approved`. After any other answer, repeat the same `site-apply`. It looks before it goes on. Use the printed `target` in every later request, the opening included. The `target` in `complete.json` is refused from then on with `stock_package_changed`.

| Stop | What to do |
| --- | --- |
| `site_sequence_outdated` | Plan again with the printed `newestSequence` and a new `journal` |
| `site_practice_pin_missing` | The site has Study, Karaoke or Dance, and the registrar’s route for it has no `practice` pin. Nothing was changed. The site could open, but once these are on, the registrar would refuse it every later approval, so it could never come back on another server. The registrar’s operator first adds the [reviewed pin](../deploy/linux/README-hns-verifier.md) to the route |
| `site_features_missing` | The registrar’s route has no `practice` pin, and `site` does not say which activities the site has. Nothing was changed. Add `features` and plan again |
| `site_registrar_open` | The registrar is open. Nothing was changed. Close it and follow [the order for opening again](#open-registration-again-for-a-primary-handshake-site) |
| `approved_site_mismatch` from `plan` or `arm-service` | The address, host or key in the list is not the one in the signed policy. Nothing was opened. Correct `site` and run both commands again with a new `journal` |

For a recheck, first finish `observe` of the earlier opening to `closed`, because its journal names the old package. `harness/launch-setup.ts` does not do these steps and cannot open registration for such a site.

#### Open registration again for a primary Handshake site

The list cannot change while the registrar is open. A request that the service accepted before it was closed can still claim the registration until the end time of that opening, 15 minutes after `arm-service` started. An earlier `prepared` therefore proves nothing.

After `disarm` answers `contained`, wait until 20 minutes after the last `arm-service` command ended, then run `observe` with the old `REQUEST` and `REVIEW`: only if it says `prepared` may you correct the list with `site-apply` if needed and open once more with a new journal and a new `plan`; after any other answer do not open again and ask the reviewer.

1. Close the service. Repeat the same command only after `disarm_outcome_unknown`.

   ```sh
   node harness/enrollment-origin-cli.ts disarm "$REQUEST" "$REVIEW"
   ```

2. When the 20 minutes have passed, look once. Do this before any `site-apply`, because the old journal names the old package.

   ```sh
   node harness/enrollment-origin-cli.ts observe "$REQUEST" "$REVIEW"
   ```

3. Only after `prepared`, and only if the list is wrong, correct `site` in `SITE_REQUEST` and give it a new `journal`. The reviewer approves the new `review` as `SITE_REVIEW`.

   ```sh
   node harness/enrollment-origin-cli.ts site-plan "$SITE_REQUEST"
   node harness/enrollment-origin-cli.ts site-apply "$SITE_REQUEST" "$SITE_REVIEW"
   ```

4. Keep the old request and its journal. Write a new `REQUEST` with a new empty `journal`, and with the `target` that the last `site-apply` printed. The reviewer approves the new `review` as `REVIEW`.

   ```sh
   node harness/enrollment-origin-cli.ts plan "$REQUEST"
   node harness/enrollment-origin-cli.ts arm-service "$REQUEST" "$REVIEW"
   ```

`claim-unresolved` means that the site has already claimed its registration. No command releases that claim.

### Registration input

The service issuer writes the registration input with the schema `pirate.managed-registration-input/1`.

| Field | Contents |
| --- | --- |
| `admissionReference` | The reference for this admission. |
| `deployment` | The community’s deployment record. |
| `scope` | `enrollmentId`, `hostInstallationId`, `controller`, `ownerWallet`, `policy` and `publisher`. |
| `grant` | Exactly `limits`, `validFrom` and `expiresAt`, from the accepted terms. `limits` has `songs`, `pinAdds`, `pinBytes`, `recognitionRequests` and `postFeeWei`. |
| `configurationSha256` | The digest of the registered configuration. |
| `registrationOriginal` | The exported object. |
| `custody` | `keyReference` and `generation` of the publisher key. |
| `credential` | The `keyReference`, `generation` and `sha256` that the administrator sent. |
| `moderation` | `budgetPeriod` and `requestCap`. |

### Package request and install config

`PACKAGE_INPUT` has two fields. `directory` is a path that does not exist yet. `inputs` holds `prefix`, `planId`, `publishing`, `recognition`, `trust` and the four migration names `admissionMigrationName`, `admissionWindowRotationMigrationName`, `recognitionMigrationName` and `recognitionOperationsMigrationName`. Leave out the signing helper. `prefix` names the publishing Worker, and `<prefix>-recognition` the other one. It must differ from the registration service’s prefix, because that service’s Worker already uses its own.

`planId` is a new `0x` value for this cloud stack, not the host’s plan ID. `publishing` has exactly these fields.

```json
{
  "schema": "pirate.managed-publishing-service/1",
  "origin": "<HTTPS origin of the publishing Worker>",
  "journal": { "epoch": "<0x and 64 hex>", "restoreAnchorSha256": "<0x and 64 hex>" },
  "registrations": ["<the signed registration record>"],
  "disabledAdmissionReferences": [],
  "privatePracticeTargets": { "<community ID>": "<Learning address>" }
}
```

`journal` has the same two fields as the recognition settings, with [values of its own](BARE-SERVER-GUIDE.md#journal-values-and-catalog-evidence). `registrations` holds the signed registration objects, at most 100, each for this `origin`. `privatePracticeTargets` is an object, not a list. Each key is a community ID, `0x` and 64 lowercase hex characters, and each value is that community’s Learning contract, `0x` and 40 lowercase hex characters. Upper-case hex is refused with `managed_service_configuration_unavailable`. Each migration name has four digits, an underscore and a short lowercase name ending in `.sql`. The fourth one installs the recognition gate alerts, and its number must be higher than `recognitionMigrationName`. These names satisfy the rules in this release.

```json
{
  "admissionMigrationName": "0005_managed_publishing_admission.sql",
  "admissionWindowRotationMigrationName": "0006_managed_publishing_admission_window_rotation.sql",
  "recognitionMigrationName": "0001_shared_recognition.sql",
  "recognitionOperationsMigrationName": "0002_recognition_operations.sql"
}
```

A site with songs only has no Learning contract and leaves out `privatePracticeTargets`. On any other site, because approval 4 activates a second configuration, `privatePracticeTargets` must pin this community’s Learning contract, from `launch-contracts-result.json`, under the community ID calculated in [Choose the community key and deploy the contracts](BARE-SERVER-GUIDE.md#step-2-community-key-and-contracts).

`CONFIG` can only be completed after `package` has run. It has exactly these fields.

| Field | Contents |
| --- | --- |
| `packageDir` | Absolute path of the `deployment` directory that `package` created. |
| `stateDir` | A separate empty directory with mode `0700`. Only the commands and the named records go in it. [Never send command output there](#keep-command-output-out-of-the-state-directory). |
| `profileHash`, `registrationDigest` | The values that `package` returned. |
| `accountId`, `cloudTokenId`, `bootstrapTokenId` | Cloudflare IDs of 32 hex characters, from [Create the cloud tokens](BARE-SERVER-GUIDE.md#cloudflare-tokens). The two token IDs must differ. They are not the tokens. |
| `installationId` | The host installation ID. |
| `serviceTrust`, `hostTrust`, `inputsTrust` | Public records of the service issuer, the host issuer and the packet signer. The first and last are `service-trust.json` and `inputs-trust.json` from [the service keys](BARE-SERVER-GUIDE.md#four-service-keys). |
| `publisherPolicy` | The enrollment policy, the same object as `wizard.policy` in `PROVISION`. Its directory must match the registration. |
| `planId`, `planDigest` | From `.installPlan` in the Wizard’s `web2-wizard-original.json`. The digest has no `0x`. |
| `draftDigest` | From the command below, with `0x`. |
| `custody` | `bindingDigest` from `package`, `writers` with the single entry `<prefix>-recognition`, and `inventoryDigest` from the catalog assignment. |

The host’s plan is `web2-original.json` in the host plan directory. It can contain the owner’s signature, so move the copy only over the private route.

```sh
node harness/launch-digest.ts draft --file "$PLAN_COPY" --sha256 "$PLAN_SHA256" \
  --plan-id "$PLAN_ID" --plan-digest "$PLAN_DIGEST"
```

The catalog assignment is `catalog-custody.json` in `stateDir`. The operator writes it only after checking that nothing else can write to that ACRCloud catalog. [Journal values and evidence digests](BARE-SERVER-GUIDE.md#journal-values-and-catalog-evidence) explains `evidenceDigest`.

```json
{
  "schema": "pirate.managed-catalog-custody/1",
  "accountId": "<same as CONFIG>",
  "installationId": "<same as CONFIG>",
  "profileHash": "<same as CONFIG>",
  "binding": "<the whole binding object from the signed recognition settings>",
  "writer": "<prefix>-recognition",
  "httpWriters": [],
  "scheduledWriters": [],
  "queueWriters": [],
  "externalWriters": [],
  "evidenceDigest": "<digest of the evidence record for this check, with 0x>"
}
```

`binding` is an object, not a string. `inventoryDigest` is the `canonicalDigest` that this prints.

```sh
node harness/launch-digest.ts record --file "$STATE_DIR/catalog-custody.json" --sha256 "$CUSTODY_SHA256"
```

### Bootstrap plan and approvals

`validUntilMs` in the plan is a Unix time in milliseconds and the last moment at which creation may start. The launcher needs a full 15-minute window. The key for `managed-machine.ts` approvals is `hashJson` of an object with exactly these six keys.

| Key | Value |
| --- | --- |
| `accountId` | `accountId` in `CONFIG`. |
| `prefix` | `inputs.prefix` from `PACKAGE_INPUT`. |
| `profileHash` | `profileHash` in `CONFIG`. |
| `packageDir` | `packageDir` in `CONFIG`, as an absolute path. |
| `bindingDigest` | `custody.bindingDigest` in `CONFIG`. |
| `operation` | The action, for example `attach`. |

After a script-only Worker update, export `PIRATE_MANAGED_WORKER_UPDATE_STATE` and `PIRATE_MANAGED_WORKER_UPDATE_RECEIPT` for the launcher and add two keys with the same values: `workerUpdateState`, the state folder, and `workerUpdateReceipt`, the receipt digest that the update printed. Without an update, set neither variable and neither key. The publishing automation token has no zone permission, so leave `zoneIds` empty in the update target; the receipt then records `no zone checked`.

### Receiver file

The operator writes one private receiver file with exactly these fields. Take the installation ID, inputs path, trust record and plan digest from independent host records, not from the packet. Hashes are lowercase.

```json
{
  "schema": "pirate.attended-managed-import/1",
  "installationId": "<host installation ID>",
  "managedInputsFile": "<same path as in the agent entry>",
  "inputsTrust": {
    "keyId": "<same keyId as in the agent entry>",
    "spki": "<same spki as in the agent entry>"
  },
  "planDigest": "<64 hex characters, no 0x>",
  "registrationHash": "<original registration transaction hash with 0x>",
  "credential": {
    "keyReference": "service-auth",
    "generation": 1,
    "sha256": "<credential SHA-256 with 0x>"
  },
  "sealDigest": "<sealDigest from seal, with 0x>"
}
```

## Approval and handover notes

### Recheck a reloaded activation

If the owner’s page was reloaded before approval 4, make a new copy of the batch, `NEW_COPY`, and run this with the first `requestDigest`. `digest_changed` is a stop. Do not run `before` again to get past it.

```sh
node harness/launch-approval4.ts recheck --request-digest "$REQUEST_DIGEST" \
  --result "$RESULT" --result-sha256 "$RESULT_SHA256" --result-format stock \
  --plan "$STOCK_PLAN" --plan-sha256 "$STOCK_PLAN_SHA256" \
  --batch "$NEW_COPY" --batch-sha256 "$NEW_COPY_SHA256" --controller "$CONTROLLER"
```

### Keep evidence of the run

The administrator saves these readings on the server after the permanent service has started. They change nothing. Never print, copy or hash a private key for a record.

```sh
(
set -eu; umask 077; ulimit -c 0; set -o noclobber
systemctl show "$WEB_UNIT" "$AGENT_UNIT" \
  -p Id -p ActiveState -p SubState -p MainPID -p InvocationID -p NRestarts > "$OUT/units.txt"
release_run web2-host-inspect-cli.ts "$INSTALLATION_FILE" --chain-read > "$OUT/inspect.json"
jq '{installation, leases, explanations}' "$OUT/inspect.json"
)
```

Both units must be `active` and `running` with `NRestarts=0`, and the active revision must be `2`. A rising `NRestarts` means the unit is failing and being started again every five seconds. After a crash or a reboot a small number that stays the same is normal.

From a machine outside the server’s network, save the certificate and the public answers. `EVIDENCE` is a private folder there.

```sh
(
set -eu; umask 077; ulimit -c 0; set -o noclobber
openssl s_client -verify_return_error -verify_hostname "$SITE_HOSTNAME" -connect "$SITE_HOSTNAME:443" \
  -servername "$SITE_HOSTNAME" < /dev/null 2> "$EVIDENCE/tls.log" | openssl x509 > "$EVIDENCE/leaf.pem"
openssl x509 -in "$EVIDENCE/leaf.pem" -noout -issuer -enddate -fingerprint -sha256
curl --fail --silent --show-error --max-time 30 "https://$SITE_HOSTNAME/health?firstSong=wait" > "$EVIDENCE/health.json"
jq -e '.infrastructure == "provisioned" and .signIn == "available"' "$EVIDENCE/health.json"
)
```

Record the UTC time of the first outside answer separately.

### Keep command output out of the state directory

`stateDir` holds the installation’s own journal. Send the output of every command to a different private directory, `RUN_OUT`, and never redirect it to a file in `stateDir`. The shell creates or empties that file before the command starts.

`attach` saves `attached.json` and never replaces a file that is already there, so `--action attach > "$STATE_DIR/attached.json"` ends in `install_destination_conflict`. `health` writes `publishing-ready.json` itself. Redirecting to that name loses the output, or stops an earlier step with `managed_installation_state`. Redirecting to any other record destroys it.

If this has happened, stop. Do not delete the file and run the command again. Have the reviewer compare the directory with the last good copy first.

## Wizard page notes

- The stock boot prints a template for the SSH command because it clears SSH connection details. Replace `<user>@<this-server>` with your own SSH destination, or use the command in the guide. They do the same thing.
- If a pairing code is refused, try it once more through “Open pairing page”. The detached session cannot issue a fresh code. Before pairing has ever worked, the administrator can [stop it cleanly and start it again](#get-a-fresh-code-before-pairing) for one. Once pairing has worked, never restart it for a code.
- “Connect storage” checks access to the pin list. A real upload is still needed to prove publication works.
- If you see a separate “Setup stopped” page that says “Waiting for network confirmation. Your progress is saved.”, checking has stopped. Wait a few minutes, then choose “Try again”.
- The wait for the service to start after approval 2 is separate from the wait for registration.

## Live messages and limits

These notes belong to the steps in [Run a live stream](BARE-SERVER-GUIDE.md#run-a-live-stream).

- Reserving: every payer, also a host who pays, reserves on the invitation link. The host’s page finds the reservation by itself. If Swarm prices are updating, the page waits up to 90 seconds and nothing is reserved yet.
- Approving: if the wallet already allows a different amount, the page says “Change the approved amount” and shows the old amount. Approving replaces it with the exact amount. The approval stays in place until it is spent or revoked.
- Buying: while the page says “Checking your payment”, leave it. If it says “Couldn’t find your payment” or “Couldn’t check your payment”, do not pay again.
- Verifying: both Gnosis endpoints must agree that the purchase is final, so this can take several minutes. The page checks by itself while the price holds and after a purchase was sent: quickly at first, then about every 10 seconds, and not while it is hidden. After 5 minutes, or when the checks keep failing, it shows “Check again” and goes on once a minute.
- Opening the camera: the result expires. If the page says “Checked a while ago”, choose “Check again”.

The page prices the order again before each payment. If the Swarm price has risen by more than about 6.7 percent since the reservation, it says “This price changed”. No storage has been bought. When the quote expires, start again with a new invitation.

If storage no longer covers a full replay, the page sets that order aside and asks for a new one. The earlier payment is not returned.

During the broadcast, the camera page sends a file again when the connection fails or the server gives a temporary error. It keeps trying for up to 20 seconds for each file, with waits that grow from a quarter of a second to 2 seconds. If a file is still not confirmed, or the server refuses it outright, the page stops recording and says “Live stopped” Keep the page open, restore the connection and choose “End live” at once, because the site accepts that for only about 30 seconds. Viewers see a lost broadcast end after about 100 seconds, or after about two minutes when storage is slow. After a lost connection, “End live” sends the remaining files again. If it says “Couldn’t end live” or “Couldn’t confirm the end”, choose it once more.

An active broadcast is shown on the home page as well as at its post address. Viewers of the same broadcast share the public playlist reads.

## Run Rewards

### Fund the prizes

1. Send the approved amount of the prize token from another account to the payout account. Compare the token address with `token` in the profile. Cover the full prize of every drawing that can be open or unpaid at once. Keep the balance small.
2. Check that the payout account also holds test ETH, and top it up before it runs out. Every prize payment sets sponsorship to false, so without test ETH the payment cannot be sent. The estimate for the drawing account does not cover this account.
3. Wait for the deposit to reach the safe block.
4. The operator signs in with the program wallet and opens `/operator/rewards`. Under “Record reserve funding”, choose “Prefunded reserve”, enter the deposit’s transaction hash in “Incoming prize token transaction” and its log index in “Transfer log index”, and choose “Verify incoming funds” once.
5. Choose “Audit outgoing transfers”. Repeat it until it has caught up. Stop if anything appears under “Unmatched outgoing transfers”. A known fee paid in the prize token can be recorded with “Record operator cost”.

### Open a drawing

Use the Drawing panel on `/operator/rewards`, signed in with the program wallet. The older console calls to `/offers/*` now refuse with `reward_drawing_managed`.

1. If the panel asks for test ETH, send it to the drawing account first. No gas line means that there is enough.
2. Choose the song under “Song”, then “Entries open” and “Entries close”. Entries must open at least 30 minutes from now and close after they open. The round is the first public random result at or after the close plus `delayMs`.
3. Have the reviewer compare the song and times, then choose “Open drawing” once.

The site sends the opening transaction from the drawing account, waits for the safe block and attaches it before entries open. Only one drawing can run at a time. If the panel says “Another drawing is still in progress. Finish it first.”, finish that one.

### Close and seal it

The seal fixes the list of entries before the random result exists. The site does this by itself on its 60-second maintenance clock. After the close, once the chain confirms that time, it closes entries, sends the seal from the drawing account and confirms it. After the random result is public it settles the drawing. If no source gives the random value, the site logs `reward_round_no_source`, tries again on the next tick, and the panel says that the drawing is waiting for the random value. Waiting does not change the result. A drawing takes at most 500 entries.

Nobody needs to be present. Check the panel after the close and again after the result. It shows a button only when a step is two ticks late or blocked: “Continue opening”, “Close entries”, “Continue sealing”, “Settle drawing” or “Record missed drawing”. Choose it once and refresh. If the panel says “The seal deadline passed. This drawing pays nobody.”, the site records the missed drawing itself after the deadline. Never send a transaction from the drawing account by hand.

### Pay a winner

1. The operator finds the winner under “Ready claims” and chooses “Prepare payment” once.
2. Compare the recipient, amount, token, chain and sender with the approved payment. The sender must be the payout account.
3. The payout holder chooses “Approve in wallet”. The wallet asks to allow the exact amount and to pay it, in one approval. The signing window is asked for the payout account by address. If the page says “Wrong wallet account. Open the From account <address> to continue.”, open that account. If it says “Wrong wallet network. This payment uses MegaETH testnet.”, switch networks. The payment stays open for review in both cases.
4. If the window closes or gives no answer, leave the page open: it checks that payment by itself. After 15 minutes it offers “Check again” on the same payment. Do not prepare another payment and do not send the prize by hand. A manual transfer does not mark the prize as paid. If the page says “Couldn’t confirm the payment” and the reviewer agrees to try again, choose “Review retry” on that same payment under “Recorded payments”, then “Approve in wallet”.
5. Wait until the payment reads “confirmed”. “Submitted” is not proof.

### Verify and keep the record

Look up the payment transaction. It must hold one `Paid` event from the payment contract with the payout account, winner, token and amount, followed by exactly one transfer of the prize to the winner. Check that the winner’s balance rose by the same amount. Run “Audit outgoing transfers” again and confirm that nothing is unmatched.

Save the drawing terms, the opening and seal transaction hashes from the drawing account, the round, the payment ID and transaction hash, the block number, sender, recipient, token, amount and confirmation time. The site keeps those two hashes in `reward_drawing_intents`. Copy the hashes, never the signed transaction bytes stored with them. Do not save session cookies, request headers, palm check links or codes, wallet recovery details or signed transaction bytes.

## Clear a stalled song check

This is for the operator of the shared recognition service. [`docs/self-hosting/recognition-recovery.md`](self-hosting/recognition-recovery.md) has the full rules and limits.

The service repeats an unclear lookup by itself for about a day, after 1, 2, 4, 8, 16 and 30 minutes and then hourly, and lets other songs pass while one waits. It ends a song by itself when the repeats are used up, when a lookup stays without an answer for ten minutes, or when the provider cannot make a fingerprint from the audio. Nothing is published then, and the creator may submit again. While an upload has no answer, it looks for the file once a minute. When one song has held the queue for more than ten minutes, it logs `recognition_gate_alert` and saves it in `shared_recognition_gate_events`, then repeats the alert each hour while the hold lasts. The status `waiting` means that songs wait for their next lookup and go on by themselves, and `refused` that the service ended one song. Nothing sends that alert to a person, so watch the log or read the table. An alert is not permission to act.

Each action goes through `harness/managed-machine.ts` with the machine login and `MACHINE_ARGS` from [step 9 of the guide](BARE-SERVER-GUIDE.md#initialize-and-seal). It needs its own approval, named `MANAGED_ACCESS_APPROVAL_RECOGNITION_INSPECT` and so on, with the target digest for that exact action. A hyphen in the action becomes an underscore in the name. For the two actions that only read, `recognition-inspect` and `recognition-readback`, make the values with the loop in step 9.

An approval for `recognition-resolve` or `recognition-adopt` covers one song with one state of its evidence. It has two more fields, `reservation` and `evidence`, and its target digest includes both. Make it only after the review of the saved output, with the exact `reservationId` and `evidenceSha256` from it. Another song, or changed evidence, needs a new approval.

```sh
for ACTION in recognition-resolve; do
  NAME=${ACTION^^}; echo "MANAGED_ACCESS_APPROVAL_${NAME//-/_}"
  node --input-type=module - "$CONFIG" "$PUBLISHING_PREFIX" "$ACTION" "$MANAGED_COMMITMENT" "$AUTOMATION_PROJECT" 1 \
    "$RESERVATION_ID" "$EVIDENCE_SHA256" <<'JS'
import { readFile } from "node:fs/promises"
import { pathToFileURL } from "node:url"
const { hashJson } = await import(pathToFileURL("packages/community/common.ts").href)
const [file, prefix, operation, commitment, projectId, hours, reservation, evidence] = process.argv.slice(2)
const { accountId, cloudTokenId, profileHash, packageDir, custody } = JSON.parse(await readFile(file, "utf8"))
const targetDigest = hashJson({ accountId, prefix, profileHash, packageDir, bindingDigest: custody.bindingDigest,
  operation, reservation, evidence })
console.log(JSON.stringify({ scope: "existing-only", commitment, targetDigest, projectId, cloudTokenId,
  validUntilMs: Date.now() + Number(hours) * 3600000, reservation, evidence }))
JS
done
```

Use `recognition-adopt` in the first line for an adoption. The reviewer prints the same line from their own copy of the saved output, and the two differ only in `validUntilMs`. The first command below only reads.

```sh
node harness/managed-machine.ts --action recognition-inspect "${MACHINE_ARGS[@]}"
```

| Result | Action |
| --- | --- |
| `clear` | No song is holding the queue. |
| `automatic` | The service can still finish. Wait and inspect again. |
| `resolvable`, with `identification_inconclusive`, `identification_unavailable`, `identification_unanswered`, `identification_superseded` or `upload_rejected` | May be resolved, below. |
| `blocked`, with `catalog_effect_uncertain` | Do not resolve. Read back, below. |
| `blocked`, any other reason | Do not resolve. Escalate. |

Only for `resolvable`, and only after a second person has reviewed the saved output, pass back its exact `reservationId` and `evidenceSha256`.

```sh
node harness/managed-machine.ts --action recognition-resolve "${MACHINE_ARGS[@]}" \
  --reservation "$RESERVATION_ID" --evidence "$EVIDENCE_SHA256"
```

Resolving ends that one song. It is never published, and its creator submits it again as a new song. If the connection drops, run the same command again. It reports `alreadyResolved` when the first attempt took effect.

For `blocked` with `catalog_effect_uncertain`, read back the one file the upload would have made. This uploads and deletes nothing.

```sh
node harness/managed-machine.ts --action recognition-readback "${MACHINE_ARGS[@]}"
```

Only `adoptable` may go further. `held` with `absent` or `processing` means read back again later, and `held` with any other reason means escalate. After a second person has reviewed an `adoptable` result, pass back its exact values. The song then keeps the queue until the service has checked the file by sound.

Each manual `recognition-adopt` run can cost one paid recognition check. Agree on that with whoever pays for the ACRCloud account before the first run, and do not run it on a trial basis.

```sh
node harness/managed-machine.ts --action recognition-adopt "${MACHINE_ARGS[@]}" \
  --reservation "$RESERVATION_ID" --evidence "$EVIDENCE_SHA256"
```

If the connection drops, inspect first. The song may already be adopted. If the reviewer agrees, run the same adopt command with the same values, which reports `alreadyAdopted` when the first attempt took effect. Count a repeated run as possibly paid too. If any command refuses, stop. `machine_outcome_unknown` means no clear answer, so inspect again before anything else. Never edit the recognition database, change files in the provider’s console or resend a lookup or upload by hand.

## Read the machine login from Infisical

Skip this if you type the machine login as in [step 9 of the guide](BARE-SERVER-GUIDE.md#initialize-and-seal). `harness/launch-managed-login.ts` reads the login from Infisical and hands it to one command, so that nobody types it. It has not been used live for a new installation.

Use the installation ID made from the hostname, at most 47 characters, without a final `-publish`. The separate publishing prefix starts with `pirate-` and comes from the one recognition writer in the approved configuration.

`LOGIN_PROJECT` is the operator’s Infisical project. Save `INFISICAL_CLIENT_ID` and `INFISICAL_CLIENT_SECRET` there, in `/services/<publishing prefix>/bootstrap`. `--login-project` is required, and it must differ from `--project`, the automation project, so that the login is not kept in the project that it opens. The same project twice is refused with `managed_login_project_reused`.

```sh
clean_env node harness/launch-managed-login.ts --installation "$SITE" health \
  --login-project "$LOGIN_PROJECT" "${MACHINE_ARGS[@]}"
```

The word after the installation is `recover`, `init`, `attach`, `health` or `seal`. `seal` also takes the values in `CUSTODY_PINS`. There is no route for the song actions. The two login variables must not be set in the shell. For another Infisical site or environment, add `--infisical-url` and `--infisical-environment`. They go to the launched command too.

## Recovery notes

- If staging was interrupted, the administrator may run the identical `stage-attended` command with the original approval. If the Wizard lost its reply, inspect its saved selection and any receipt first.
- If the tab, tunnel or attended service is lost after approval 2, or the server reboots before the hand-over, the single session is broken. A restarted key agent alone does not break it. Do not start another one on your own. Preserve the records and have the operator reconcile them first. Losing an SSH login to the server is not such a loss, because the attended service is detached. Never switch to stopped-host delivery, replace the credential or repeat a signature to get past an uncertain result.
- If a wallet, deployment, delivery or post loses its reply, preserve the original operation and look up its status. Do not send it again, erase local state, delete a lock or start a second installation. Keep the original keys, certificates, application data, private configuration and cloud state.
- If a certificate is pending, check DNS and ports 80 and 443 and observe the existing installation. If the chain is waiting, check the original transaction against the safe block. Fast inclusion and safe confirmation can occur minutes apart.
- For a local read-only check, the administrator can run the following. Add `--job "$JOB_ID"` for one known publishing job or `--chain-read` to query the configured RPC. See [`deploy/linux/README-web2-host-inspect.md`](../deploy/linux/README-web2-host-inspect.md).

```sh
release_run web2-host-inspect-cli.ts "$INSTALLATION_FILE"
```

### After an unclean exit

What happens next depends on which service ended.

The permanent service and the key agent repair an ordinary crash by themselves. systemd starts the unit again after five seconds. The new process finds the old lease and takes it over, but only if the lease belongs to the same kind of service, installation, user and PID namespace, and only after it has proved that the old process is gone or that the server has rebooted since. It then removes an old socket only if that socket refuses a connection and no process has it open. A power loss is handled in the same way at the next boot. While a maintenance guard exists, the control service refuses. If the site is back, note the time and the journal. There is nothing else to do.

The attended service is different. Setup never removes a lease or a socket. It answers `attended_not_released` while a lease, a pin or speech socket, or a Dance or Telegram socket that may still be in use is there. A Dance or Telegram socket that refuses connections is accepted, because the next start replaces it. What is left depends on the process that was lost.

| What ended | What is left | What setup says |
| --- | --- | --- |
| The launcher, which is the unit’s main process | Normally nothing. systemd sends `SIGTERM` to the rest of the group, and the controller treats that as a normal stop. The unit is still `failed` | `--stop-attended` answers `attended_stop_failed`. Setup without that flag clears the failed unit and starts a new session |
| The controller, the launcher’s child | `<state>/control/active-web2-service.json` and the `community-*.sock` files in `<state>/inputs`. Caddy and the ports are closed with the group | `attended_not_released`, with the names of what is left, except Dance and Telegram sockets that refuse connections |
| The whole server | The same files. The permanent unit then starts at boot and takes them over | `controller_already_running` |

The first two rows were seen in an isolated Ubuntu 24.04 virtual machine with the real setup program, systemd, Caddy and lease code, and a stand-in for the Wizard. After the controller was killed, starting the permanent unit took over the lease, and the page answered. For the third row, a clean reboot during the attended session gave `controller_already_running`. A power loss during the attended session was not tried. None of this has been seen on a real server.

Before approval 2 a new attended session is allowed when setup itself accepts it. After approval 2 the reviewer decides, even if nothing is left, because the owner’s session is broken. The application container keeps running in every case. That alone does no harm.

If the attended service leaves files, or a permanent unit keeps failing, treat it as an incident. The permanent unit restarts every five seconds and hides the first error. If it is looping, stop it with `sudo systemctl stop "$WEB_UNIT"`. Leave the key agent and the container alone. Then the administrator collects the facts without changing anything.

```sh
systemctl show pirate-web2-attended.service "$WEB_UNIT" "$AGENT_UNIT" \
  -p Id -p ActiveState -p SubState -p Result -p ExecMainStatus -p MainPID -p NRestarts
sudo journalctl --no-pager -n 100 -u pirate-web2-attended.service -u "$WEB_UNIT"
sudo stat -c '%n %F dev=%d ino=%i links=%h uid=%u mode=%a size=%s' \
  "$CONTROL_DIR/active-web2-service.json" "$INPUTS_DIR"/community-{pin,speech,telegram,dance-renderer}.sock
sudo jq '{operationId, installationId, holder}' "$CONTROL_DIR/active-web2-service.json"
readlink /proc/self/ns/pid
sudo ss -lntp '( sport = :80 or sport = :443 )'
sudo ss -xlp
sudo docker ps --all --format '{{.Names}} {{.Status}}'
```

Then add one inspection.

```sh
umask 077
release_run web2-host-inspect-cli.ts "$INSTALLATION_FILE" > "$OUT/inspect-incident.json"
jq '{leases, explanations}' "$OUT/inspect-incident.json"
```

| Code in the journal | Meaning |
| --- | --- |
| `web2_service_control_owner_still_active` | The process that holds the lease still runs |
| `web2_service_control_owner_not_proven_dead` | It could not be shown that the old process is gone |
| `web2_service_control_lock_not_reclaimable` | The lease belongs to something else, such as an upgrade or an offline tool, or has an unexpected form |
| `deployment_in_maintenance_reconcile_original_operation` | A maintenance guard exists, so an upgrade or backup was not finished |
| `community_socket_not_reclaimable`, `web2_agent_socket_exists` | A socket is still in use, or it is not certainly a dead one of this service |

`stale_control_lock_holder_dead` in the inspection means that the recorded process has gone. Never delete the lease, a socket or any other state on your own. Give the facts to the reviewer, who decides the recovery. If only the attended service left files and the installation is complete, with `observe` at `closed`, one option is to start the permanent unit, which makes the takeover checks itself. In every other case the recovery has to show at least the following first.

1. The recorded holder and its Caddy process are gone, judged by process ID and start ticks in the same PID namespace.
2. No maintenance guard exists, and nothing listens on ports 80 and 443 or on the four sockets.
3. Each file is still the one that was inspected, by device, inode and digest.

Record what was changed and when. Count the outage separately from setup time.
