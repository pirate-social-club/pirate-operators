# Timed install with one start

The commands for one measured install, from an empty server to the open site. The [bare server guide](../BARE-SERVER-GUIDE.md) explains each step, its file formats and what to do when it stops. The release must contain `harness/launch-setup.ts`. Its commands have completed two installs on a test server. Whether the page was followed word for word is not recorded. The numbers in the marks are those of the table of the recorded install, so the two can be compared.

There are two shells, the operator’s and the administrator’s. The owner uses one browser tab. A mark is set before and after each step. A step that stops gets no `end` mark. Write down why, and mark it again when it passes.

## Before the day

These are not part of the time. Finish them first, because a missing key costs more than any step.

1. Accounts, three Cloudflare tokens, two Infisical projects, the recognition catalog and the four service keys, by [step 4](../BARE-SERVER-GUIDE.md#step-4-keys-cloud-accounts-and-registration) of the guide, up to and including the registration policy. Add `INFISICAL_CLIENT_ID` and `INFISICAL_CLIENT_SECRET` of the machine identity to `/services/<publishing prefix>/bootstrap` in the operator’s project.
2. `services.json` and `terms.json`, by [step 5](../BARE-SERVER-GUIDE.md#step-5-describe-the-services-to-the-server). The owner agrees to the terms, and confirms that the song catalog belongs to this site alone.
3. The owner’s MOSS account, Filebase key and ElevenLabs key. The owner can sign in to the DNS provider.
4. The A record of the hostname points to the server.
5. For a site with votes and comments, the public Very app ID for song discussion, agreed in writing with the `service_operator`, apart from `services.json`. A second person has compared it. Without it, do not start such a site. A site started with `--without-comments` needs none.
6. An SSH alias for the administrator, with a checked host key. It works without a password, and so does `sudo`:

   ```sh
   ssh -o BatchMode=yes -o StrictHostKeyChecking=yes "$ADMIN" 'sudo -n true && echo alias_ready'
   ```

## Operator shell

Unpack the operator tools. `ARCHIVE_SHA256` comes from the release builder, not from the copy.

```sh
RUN=/absolute/path/of/a/new/private/folder
umask 077; ulimit -c 0
mkdir -m 700 "$RUN"
mark() { printf '%s %s %s\n' "$(date +%s%3N)" "$1" "$2" >> "$RUN/marks-operator.txt"; }
mark 01-tools start
printf '%s  %s\n' "$ARCHIVE_SHA256" "$ARCHIVE" | sha256sum --check --strict - &&
  mkdir -m 700 "$TOOLS_PARENT" && tar -xzf "$ARCHIVE" -C "$TOOLS_PARENT" &&
  cd "$TOOLS_PARENT/operator-tools" && sha256sum -c --quiet --strict SHA256SUMS && mark 01-tools end
export PATH="$PWD/bin:$PATH" INFISICAL_PROFILE="$OPERATOR_PROFILE"
RPC=https://carrot.megaeth.com/rpc
clean_env() (
  ulimit -c 0
  for NAME in $(compgen -e); do
    case "$NAME" in
      PATH|HOME|TMPDIR|XDG_CONFIG_HOME|XDG_DATA_HOME|XDG_RUNTIME_DIR|DBUS_SESSION_BUS_ADDRESS) ;;
      INFISICAL_PROFILE|INFISICAL_CLIENT_ID|INFISICAL_CLIENT_SECRET) ;;
      *) unset "$NAME" ;;
    esac
  done
  exec env -u _ -u PWD -u OLDPWD -u SHLVL "$@"
)
```

Keep this shell and its login open to the end. The digests of the packages stay in `/run/user/<your user ID>` for this login. Without that folder every command reads all packages again.

Contracts, unless the site has songs only. Write `INPUTS` and the two terms files by [step 2](../BARE-SERVER-GUIDE.md#step-2-community-key-and-contracts), and run its `stock-command` once. Then run this for `learning`, and again for `dance`.

```sh
STEP=learning
N=02; [ "$STEP" = dance ] && N=04
STEP_ARGS=(--step "$STEP" --inputs "$INPUTS" --inputs-sha256 "$INPUTS_SHA256" --terms "$STEP_TERMS" \
  --terms-sha256 "$STEP_TERMS_SHA256" --plan "$STOCK_PLAN" --plan-sha256 "$STOCK_PLAN_SHA256")
mark "$N-$STEP" start
node harness/launch-contracts.ts --action prepare "${STEP_ARGS[@]}"
node harness/launch-contracts.ts --action review --operation "$OPERATION_DIGEST" "${STEP_ARGS[@]}"
node harness/launch-contracts.ts --action send --approve "$REVIEW_DIGEST" "${STEP_ARGS[@]}"
node harness/launch-contracts.ts --action verify "${STEP_ARGS[@]}"
mark "$N-$STEP" end
```

`prepare` prints `OPERATION_DIGEST` and `review` prints `REVIEW_DIGEST`. Repeat only `verify` while it says `waiting`, and set the end mark after the last one. Never repeat `send`. Dance follows Learning at once: neither waits for a safe block. Repeat Dance’s `verify` once just before approval 4, and require `verified` again.

Registration service. `BOOTSTRAP_REQUEST` is the file of [step 4](../BARE-SERVER-GUIDE.md#registration-service).

```sh
mark 08-registration-service start
node harness/launch-safe-block.ts prompt --rpc "$RPC"
node harness/enrollment-bootstrap.ts plan "$BOOTSTRAP_REQUEST"
node harness/enrollment-bootstrap.ts create "$BOOTSTRAP_REQUEST" "$BOOTSTRAP_REVIEW"
mark 08-registration-service end
```

`plan` prints `BOOTSTRAP_REVIEW`. Go on only after `prompt_allowed`, and require `disarmed` from `create`.

## Administrator shell

This part can run beside the operator’s contracts. Copy the six release files, `choices.json`, `services.json` and `recognition-binding.json` to the server. `SHIPMENT_FILES` is the folder with the release files.

Set `HALF_UPLOAD_KBPS` to about half of your upload speed in KB per second, so that the copy does not slow the chain requests. The copy needs `rsync` on both computers, and a small Ubuntu image does not have it. The first line installs it on the server and can ask for the administrator’s password.

```sh
ssh -t "$ADMIN" 'sudo apt-get update && sudo apt-get install --yes rsync'   # in the operator shell
mark 05-copy start
rsync --partial --compress --bwlimit="$HALF_UPLOAD_KBPS" -rp --chmod=D700,F600 "$SHIPMENT_FILES/" "$ADMIN:shipment/"
rsync -p --chmod=F600 choices.json services.json recognition-binding.json "$ADMIN:"
mark 05-copy end
```

On the server, in the home folder. The three digests come from the release builder. For a site with votes and comments, set `DISCUSSION_APP_ID` from the written agreement, never from `services.json`, and `SITE` to the hostname with hyphens in place of dots.

```sh
umask 077
mark() { printf '%s %s %s\n' "$(date +%s%3N)" "$1" "$2" >> "$HOME/marks-server.txt"; }
mark 05-check start
sudo apt-get update && sudo apt-get install --yes jq openssl python3 curl ca-certificates
SHIPMENT="$HOME/shipment"
printf '%s  %s\n' "$SHIPMENT_SHA256" "$SHIPMENT/shipment.json" | sha256sum --check - &&
printf '%s  %s\n' "$RECEIVER_SHA256" "$SHIPMENT/web2-release-shipment-cli.py" | sha256sum --check - &&
/usr/bin/python3 -I -B "$SHIPMENT/web2-release-shipment-cli.py" verify "$SHIPMENT" "$SHIPMENT_SHA256" &&
tar -xf "$SHIPMENT/release-primary.tar" --strip-components=4 \
  release/source/deploy/linux/web2-host-setup-cli.py release/source/deploy/linux/web2-host-setup &&
printf '%s  %s\n' "$SETUP_SHA256" web2-host-setup-cli.py | sha256sum --check - && mark 05-check end
mark 06-first-run start
sudo /usr/bin/python3 -I -B web2-host-setup-cli.py choices.json --require-discussion "$DISCUSSION_APP_ID"
sudo jq -e --arg app "$DISCUSSION_APP_ID" '.choices.discussionAppId == $app' "/var/lib/pirate-web2-setup/$SITE/steps.json" &&
  mark 06-first-run end
```

For a site with votes and comments, setup must print `requiredDiscussionAppId` with the agreed ID, and `jq` must print `true` for the saved record. If a run stops before that, repeat both commands with the option. Do not go on without it, not even to the names page. If the ID is different or setup answers `choices_changed`, stop and follow [the guide](../BARE-SERVER-GUIDE.md#run-setup-for-the-first-time). A site that shall never have comments uses `--without-comments` in place of the option and its ID, leaves out the `jq` command, and sets the end mark by itself.

It ends with `awaiting_services`. For Dance, first install `ffmpeg` 6.1. If `ufw` is on, open ports 80 and 443. For a Handshake or ENS name, run [the names page](../BARE-SERVER-GUIDE.md#choose-the-names) now. Then make `$HOME/server.env` as [the guide](../BARE-SERVER-GUIDE.md#choose-the-names) shows, load it and create its folders.

Give the server its services. `communityId` from the first run must equal `COMMUNITY_ID`.

```sh
. "$HOME/server.env"
mark 09-prepare start
sudo install -m 0600 services.json recognition-binding.json /var/lib/pirate-web2-operator/
digest() { sudo sha256sum "/var/lib/pirate-web2-operator/$1" | cut -d' ' -f1; }
jq --arg s "$(digest services.json)" '. + {
  services: {file: "/var/lib/pirate-web2-operator/services.json", sha256: $s},
  recognition: {binding: "/var/lib/pirate-web2-operator/recognition-binding.json",
    credentials: "/dev/shm/recognition-key.json"}}' choices.json > choices-new.json && mv choices-new.json choices.json
```

The administrator stays logged in with the account that the operator uses, or the server removes the key at once. The operator sends the recognition key into the server’s memory, and the administrator runs setup at once.

```sh
( set -euo pipefail   # in the operator shell
infisical secrets get ACRCLOUD_ACCESS_KEY --projectId "$PROJECT_ID" --env staging --path "$KEY_PATH" --plain --silent |
  jq -cR --arg host "$IDENTIFY_HOST" 'select(length > 0) | {accessKey: ., host: $host}' |
  ssh "$ADMIN" 'umask 077; cat > /dev/shm/recognition-key.json' )
```

```sh
sudo /usr/bin/python3 -I -B web2-host-setup-cli.py choices.json </dev/null
mark 09-prepare end
```

It stops at `awaiting_review`. Compare the values with your record. For a site with votes and comments, the same output must show `requiredDiscussionAppId` with the agreed ID, and the prepared file must pass the discussion check in [step 6](../BARE-SERVER-GUIDE.md#step-6-review-sign-and-open-the-setup-page) of the guide. If either is absent or different, stop: no commitment is approved, and nothing is funded or signed. Then send 0.01 test ETH to `addresses.publisher`, once. Prepare the operator’s settings below before you go on.

## Settings for the one start

In the operator shell. The variables have the names of the guide. `LAUNCH_STATE` is the server’s `STATE` folder, from `echo "$STATE"` there. `OTHER_CATALOGS` holds `{"otherCatalogs":[]}` if the Cloudflare account has no other site.

```sh
DIRECTORY="$RUN/setup"; mkdir -m 700 "$DIRECTORY"
SETTINGS="$RUN/settings.json"; LOOK="$RUN/look.json"
pins() { while [ $# -gt 0 ]; do
  jq -n --arg key "$1" --arg path "$2" --arg sha256 "$(sha256sum "$2" | cut -d' ' -f1)" '{($key): {$path, $sha256}}'
  shift 2; done | jq -s add; }
PINS="$(pins complete "$COMPLETE" policy "$ENROLLMENT_POLICY" rolePlan "$ROLE_PLAN" identities "$ROLE_IDENTITIES" \
  serviceTrust "$SERVICE_TRUST" inputsTrust "$INPUTS_TRUST" services "$SERVICES" binding "$BINDING_FILE" \
  values "$JOURNAL_VALUES" terms "$TERMS" tools "$OPERATOR_TOOLS_JSON" release "$RELEASE_BUILD_MANIFEST" \
  others "$OTHER_CATALOGS" catalog "$ACRCLOUD_READBACK" workers "$WORKERS")"
jq -n --argjson pins "$PINS" --arg directory "$DIRECTORY" --arg site "$SITE" --arg prefix "$PUBLISHING_PREFIX" \
  --arg admin "$ADMIN" --arg state "$LAUNCH_STATE" --arg admission "$ADMISSION" --arg period "$PERIOD" \
  --arg publishingOrigin "$PUBLISHING_ORIGIN" --arg rpcOrigin "https://carrot.megaeth.com" \
  --arg projectId "$PROJECT_ID" --arg automationProject "$AUTOMATION_PROJECT" --arg accountId "$ACCOUNT_ID" \
  --arg cloudTokenId "$CLOUD_TOKEN_ID" --arg bootstrapTokenId "$BOOTSTRAP_TOKEN_ID" --arg clientId "$CLIENT_ID" \
  --arg operatorProfile "$OPERATOR_PROFILE" --arg origin "https://$SITE_HOSTNAME" \
  --arg controller "$CONTROLLER" --arg publisher "$PUBLISHER" --arg communityKey "$COMMUNITY_KEY" \
  '{schema: "pirate.launch-setup/1", $directory,
    approved: {$origin, $controller, $publisher, $communityKey},
    $site, $prefix, $admin, $state, $admission, $period, $publishingOrigin, $rpcOrigin, $projectId, $automationProject,
    $accountId, $cloudTokenId, $bootstrapTokenId, $clientId, $operatorProfile, $pins}' > "$SETTINGS"
```

An Infisical administrator looks at the rights of the machine identity. It may only read its one folder. `CAN_CREATE` is `true` only if the operator’s login may create values there. Otherwise the program stops and waits until the administrator has pasted four values.

```sh
CAN_CREATE=true
jq -n --arg pin "$(sha256sum "$SETTINGS" | cut -d' ' -f1)" --argjson at "$(date +%s%3N)" --argjson can "$CAN_CREATE" \
  '{schema: "pirate.launch-rights/1", $pin, number: 1, previous: null, lookedAtMs: $at, role: "administrator",
    machine: {roles: ["read-this-folder"], groupRoles: [], additionalPrivileges: [], folderGrants: [], temporary: []},
    canCreate: $can}' > "$LOOK"
```

Check all of it before the page is opened. The check needs no server and changes nothing. It names every setting and file that is wrong, with the reason. After a correction, write `SETTINGS` and `LOOK` again and repeat it, until it answers `"ok":true`.

```sh
clean_env node harness/launch-setup.ts --check "$SETTINGS" "$LOOK"
```

## Start the one command

The operator starts the one command before the page is opened and leaves it alone. It needs a terminal. It checks everything that can be checked without the owner, which took 47 seconds in the measured install.

```sh
mark 14-one-start start
clean_env node harness/launch-setup.ts "$SETTINGS" "$LOOK" && mark 14-one-start end
```

Go on when it says “Prepared. Open the setup page now”. It then waits for approval 1, however long that takes.

## With the owner

The time that the owner sees starts here. The administrator opens the page. `COMMITMENT` was printed at `awaiting_review`.

```sh
mark 10-start-page start
sudo /usr/bin/python3 -I -B web2-host-setup-cli.py choices.json --approve "$COMMITMENT" && mark 10-start-page end
. "$HOME/server.env"
echo 'Unattended-Upgrade::Automatic-Reboot "false";' | sudo tee /etc/apt/apt.conf.d/99-pirate-setup-no-reboot
sudo cat "$(sudo jq -er .attended.output "$SETUP/steps.json")"
```

The owner runs `ssh -N -L "localhost:$PORT:127.0.0.1:$PORT" <their login>`, with the port from the administrator, and opens the link in a new tab. The administrator marks what the owner does, or the owner calls it out.

| Mark | From | To |
| --- | --- | --- |
| `11-pair` | link opened | “Name your community” shows |
| `12-name-keys-dns` | that page | “Connect wallet” is offered |
| `13-approval-1` | wallet connected | approval 1 given |
| `15-approval-2` | approval 2 offered | approval 2 given |
| `16-registration` | approval 2 given | “Waiting for publishing” |
| `21-approval-3` | approval 3 given | the page offers approval 4, or is finished |

Between approval 1 and approval 2 the program opens the registration, and the page offers approval 2 by itself. After approval 2 the program closes it, signs, deploys and delivers. The page then offers approval 3. Nobody types a command in between. If the program stops, first follow any printed instruction to close registration. After `registration_work_unresolved` or `registration_claim_unresolved`, do not start it again. Keep the whole `DIRECTORY`, leave the closed registration service unchanged and wait for the reviewer, as in [If registration is unresolved](launch-setup.md#if-registration-is-unresolved). After any other stop, start the same command again with the same files.

Unless the site has songs only, do approval 4 while the program waits. Its restart also starts publishing. The program then ends with “Publishing health confirmed”. The administrator:

```sh
mark 23-approval-4 start
sudo jq -e 'if has("transactionHash") then {schema, transactionHash, requestDigest, batch}
  else error("transaction_hash_absent") end' "$STATE/wizard/web2-activation-sidecar.json" > "$OUT/batch-before.json"
```

The operator copies the file as `BATCH_COPY` and compares it:

```sh
BREAK=$(ls -d "$DIRECTORY"/attempt-*/journal/publishing-break | sort -V | tail -n 1)
sum() { sha256sum "$1" | cut -d' ' -f1; }
node harness/launch-approval4.ts before --result "$RESULT" --result-sha256 "$(sum "$RESULT")" --result-format stock \
  --plan "$STOCK_PLAN" --plan-sha256 "$STOCK_PLAN_SHA256" \
  --batch "$BATCH_COPY" --batch-sha256 "$(sum "$BATCH_COPY")" --controller "$CONTROLLER"
jq -e --arg learning "$LEARNING_ADDRESS" '.plan.config | .configurationRevision = 2 | .learningRecords = $learning' \
  "$BREAK/registration-input.json" > "$RUN/activated-configuration.json"
node harness/launch-digest.ts record --file "$RUN/activated-configuration.json" --sha256 "$(sum "$RUN/activated-configuration.json")"
```

Check the values under `compareByHand` as [the guide](../BARE-SERVER-GUIDE.md#approval-4-turn-on-study-karaoke-and-dance) says. The owner approves once. When the page shows “Your community is live”, set `mark 23-approval-4 end`, copy the file again as `BATCH_AFTER` and run:

```sh
node harness/launch-approval4.ts after --batch "$BATCH_AFTER" --batch-sha256 "$(sum "$BATCH_AFTER")" --request-digest "$REQUEST_DIGEST"
```

## Open the site

The administrator starts the permanent site. Use `ACTIVE_REVISION=1` for a site with songs only.

```sh
mark 25-permanent-site start
ACTIVE_REVISION=2
release_run web2-host-inspect-cli.ts "$INSTALLATION_FILE" > "$OUT/inspect-before-stop.json"
jq -e --argjson revision "$ACTIVE_REVISION" '.installation.configurationRevision.activeRevision == $revision' "$OUT/inspect-before-stop.json" &&
  sudo /usr/bin/python3 -I -B web2-host-setup-cli.py choices.json --stop-attended &&
  sudo systemctl start "$WEB_UNIT" && systemctl is-active "$WEB_UNIT" "$AGENT_UNIT"
```

From the operator’s machine, wait for the first healthy answer. That is the end of setup.

```sh
until curl --fail --silent --max-time 20 "https://$SITE_HOSTNAME/health" | jq -e '.signIn == "available"'; do sleep 2; done
mark 25-permanent-site end
```

## Clean up after the site is open

This is not part of the setup time. The registration is `closed` once its block is safe, 2 to 10 minutes after it was made. The permanent site settles it by itself. The operator repeats this until it says `closed`.

```sh
ATTEMPT=$(ls -d "$DIRECTORY"/attempt-* | sort -V | tail -n 1)
node harness/enrollment-origin-cli.ts observe "$ATTEMPT/request.json" "$(jq -r .review "$ATTEMPT/review.json")"
```

This takes the last `attempt-…` folder. An earlier one belongs to an opening that was closed unused. The Infisical administrator deletes the values that start with `MANAGED_ACCESS_APPROVAL_`. The Cloudflare creation token can be revoked as soon as the program has said “Deployment verified”.

## Collect the times

Both clocks must be synchronized. `timedatectl` says so on each machine. The administrator:

```sh
sudo cat "$SETUP/timing.jsonl" > "$OUT/timing.jsonl"
sudo cat "$SETUP/timing-parts.jsonl" > "$OUT/timing-parts.jsonl"
```

The operator copies them, with `marks-server.txt`, to `$RUN`, and prints the seconds of each step in order:

```sh
sort -n "$RUN"/marks-*.txt | LC_ALL=C awk '$3 == "start" && !($2 in s) { s[$2] = $1; o[++n] = $2 } $3 == "end" { e[$2] = $1 }
  END { for (i = 1; i <= n; i++) { k = o[i]; print k, (k in e) ? (e[k] - s[k]) / 1000 : "no end" } }'
find "$DIRECTORY" -name timing.jsonl -exec jq -r '[.name, .ms / 1000, .ok] | @tsv' {} +
```

A step that was repeated counts from its first start to its last end, with the waits. The second list shows the parts of the one start. The files hold names and times only. Report every step that has no end, and why.
