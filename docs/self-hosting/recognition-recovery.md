# Recognition recovery

Every community that uses one shared recognition service waits at the same
gate. The song at the gate is identified, then its recording is added to the
provider catalog, then the gate opens for the next song. A song that only waits
to be looked up again does not keep the gate. If the song at the
gate cannot finish, no community can publish a new song through that service.
Songs that are already public keep playing and are not affected.

This runbook covers what the service repairs by itself, what an operator may
resolve, and what must stay closed.

## Manual limits

Read these before doing anything.

1. Never edit, insert or delete rows in the recognition database by hand, and
   never clear `shared_recognition_original_gate` directly. The gate is what
   stops two songs from entering the catalog against stale evidence.
2. Never delete, upload or rename a file in the provider console to unblock the
   queue. A file there may belong to an accepted or public song.
3. Never resend an identification or an upload by hand. Only the service sends.
4. Never resolve a reservation whose catalog upload has no known answer. A
   missing answer, a timeout or an empty console search does not prove that
   the provider stored nothing.
5. Resolve one reservation at a time, from an inspection made just before, and
   only with the recovery command below. If it refuses, stop. Do not retry with
   different values and do not look for another way in.
6. Resolving ends that one song. It is never published. Its creator submits it
   again as a new song. Nothing resolves in the song's favour.
7. Adopt a catalog file only with the command below, after its own readback. A
   file you can see in the console is not enough.

## What the service repairs by itself

An identification is a lookup. It does not change the provider catalog, so an
answer that says nothing about the song can be asked for again. The service
repeats the lookup after every answer except codes 0, 1001 and 2004, and when no
answer came within ten minutes. So the songs go on by themselves once the key,
the account or the provider is repaired. It also repeats the lookup when the
saved answer was a match or no match but the catalog has changed since, because
no decision may rest on an outdated answer. Both count towards the same limit.

It waits at least 1, 2, 4, 8, 16 and 30 minutes and then an hour before each
further repeat, 29 repeats in about a day. The song gives up the gate while it
waits, so other songs go on, and takes it again only to send. All repeats keep
the original operation identity, authorization and quota charges. Each repeat checks the owner window and current authority again, is
journaled before it is sent, and keeps the hash of every earlier answer, and the
text of the first five, beside the new one.
The provider may still count each repeat as a request.

The service does not repeat code 2004, or an answer whose saved bytes no longer
match their hash. Code 0 that names nothing, or only video sound, is no match. It never repeats this lookup for a song
that already has a recording. What happens to a song that has one is below.

## When the service ends a song by itself

A song without a recording has stored nothing at the provider, so ending it
leaves nothing uncertain. The service ends such a song when:

- The answer is code 2004. It means the provider could not make a fingerprint
  from the audio, and the same audio gives the same answer again.
- The 29 repeats are used up, or seven days have passed since the first lookup,
  for example because the community could not be reached.

The song is not published. Its creator sees that the audio could not be checked
and may submit it again. The service saves the reason with the role `service` in
`shared_recognition_gate_events` and logs one alert with the status `refused`.
Without that table it ends nothing, and the song waits for an operator.

A song that has a recording ends when the worker has marked that recording
failed. A request without an answer is not a failure by itself.

- At once: the provider refused the file with status 400, 411, 413, 415 or 422,
  says that it cannot process the file, or answered the
  check of the stored file and heard something else.
- After an hour: several files carry the title and none is provably ours, or the
  upload was answered with a conflict, 409. Until then an operator can read back
  and adopt.
- After twelve looks and an hour: the provider answers properly, but this one
  file is not right. It is never heard, only an older file of the recording is
  heard, it stays in processing, or it is gone from the listing.
- After twelve looks and an hour: the song's own community is in the way. Its
  publishing window is over, its own allowance is used up, or its server cannot be
  reached.

The hour counts from the first such look. It starts again after a gap of more
than ten minutes between two of them, such as an outage. Only looks at which the
provider answers properly count.

No song ends while the service itself fails: an upload, a listing or a check is
answered with status 401 to 405, 408, 429 or 5xx, code 3003, any code or status
that is not known, a body that cannot be read, or not at all. The song keeps the
gate. An upload or a check is sent again after 2.5, 4, 8 and then every 10
minutes, and the listing is read once a minute. An upload that may have been
stored is sent again after ten minutes, and only when the listing answers and
does not show it. The alert usually has the reason `catalog_service_failing`.
Repair the catalog token, the bucket or the account; the song then goes on by
itself. All of this is one table in `packages/recognition/provider-answers.ts`.

A song is charged once for its upload and once for its check, however often they
are sent. Reading the listing and removing a file cost nothing. The provider may
still count each request.

If several files are listed, the service uses one that carries the recording's
own marker, and nothing ends. A second one counts as the same recording.

The gate opens with the end. The service then removes the song's file from the
provider, and only files with that recording's own marker. No other song is
identified until that is done, for at most ten minutes. After that the next
songs go on, and the operator gets one alert with the status `file_left`. The
same alert comes when an unclear upload is not listed at the end. Both the
removed and the left file count for nothing if the provider still hears them, so
the same song can be posted again.

The service does not look for a left file again. A song that is posted again
stores a file of its own and never uses the left one. Each file carries the
number of its enrollment, which tells the two apart.

Once every song with some audio has ended and none was ever public, another
creator can post that audio. A public song keeps its place.

A site can also end a song by itself, for example after a failed step. It then
asks the service to cancel that song, so that the song stops nobody else's. It
does so only for a song that failed for good, was never posted and has no post
under way. The site repeats the request after 1, 2, 4 minutes and so on up to an
hour, until the service has signed that the song is over or was never there. A
second request changes nothing. A request to the provider whose outcome is
unknown is settled first. The file of a cancelled song is removed like that of any
other ended song: for at most ten minutes, and then it is left with a `file_left`
alert. An older service refuses the request, and the song
then stays there as before. The site logs each refusal as
`community_ended_song_cancel`.

A community that goes away after its song's first lookup was answered, or whose
permission is over then, keeps the gate for an hour. After that the next songs
go on. Nothing was stored for that song, so it stays, and is looked up again when
its community is back. It ends after a week. A song whose recording is ready
gives up the gate at once in that case.

A match with a file the service does not know, and a saved answer that was
altered, keep the gate for an operator.

While an upload has no answer, the service looks for the file each minute. If
exactly one file carries the recording's title and marker, it carries on with
that file by itself.

## When to act

The service raises a `recognition_gate_alert` when the same song has held the
gate for more than ten minutes, and again each hour while it lasts. The alert
gives the `reservationId`, the inspection result, the reason and how long it has
been held. It names no community, answer or credential. A null `reservationId`
means no song is at the gate but an unsettled recording still closes the catalog.

The same alert has three more statuses, which need no resolution:

- `waiting` with `identification_waiting`: songs wait for their next lookup
  without the gate, and the oldest was first looked up more than ten minutes
  ago. There is one such alert an hour for all of them. It usually means that
  the provider is down or limits requests. Check the provider's status and the
  account's allowance. The songs go on by themselves.
- `refused`: the service ended that song, as described above. If many songs are
  refused, check the provider before their creators submit again.
- `file_left` with `catalog_file_left`: that song has ended, and a file titled
  `pirate-` and its recording identity may still be at the provider. It holds
  nobody up and its creator is not told. Remove the recording named in the note
  soon, because until then an equal song could be missed. Never remove a file whose recording has
  been posted again since, unless its file number differs from the recording's
  `provider_file_id`.

Each alert is saved in `shared_recognition_gate_events` before it is written to
the log, so a lost log line or a restart does not lose it. Nothing sends the
alert to a person yet: watch the log, or read that table. A failure line whose
stage is `gate_watch` means the alert itself is not working.

An alert is not permission to act. Inspect first. An inspection reads only.

| Inspection result | Meaning | Action |
| --- | --- | --- |
| `clear` | No song holds the gate. | None. Look elsewhere. |
| `automatic` | The service can still finish or repeat this step. | Wait, then inspect again. If it lasts, the song can be released, below. |
| `resolvable`, `identification_inconclusive` | The provider could not make a fingerprint from the audio. The service normally ends such a song by itself. | May be resolved. |
| `resolvable`, `identification_unavailable` | The repeats are used up, or an hour passed since the last one. The service normally ends or continues such a song by itself. | May be resolved. |
| `resolvable`, `identification_unanswered` | A lookup was sent at least ten minutes ago and no answer was saved. The service normally asks again by itself. | May be resolved. |
| `resolvable`, `identification_superseded` | The catalog changed after the saved match or no match, and the repeats are used up or an hour passed. The song has no recording, so nothing was stored for it. | May be resolved. |
| `resolvable`, `upload_rejected` | The provider refused the upload with status 400, 411, 413, 415 or 422, and no upload in the journal can have been stored. | May be resolved. |
| `blocked`, `catalog_effect_uncertain` | An upload or its verification has no usable answer. | Do not resolve. Run a readback, below. |
| `blocked`, any other reason | The evidence is ambiguous, incomplete or altered. | Escalate, or release the song, below. |

## Inspect and resolve

Use the reviewed private install config from [managed install](managed-install.md)
and its commitment. Run each command through the existing-resource launcher,
`harness/managed-machine.ts`. It reads the Cloudflare token, the state password
and the catalog token from Infisical, and passes them only to the environment of
the recovery command it starts. They never appear in the arguments or the
output. The machine login (`INFISICAL_CLIENT_ID` and `INFISICAL_CLIENT_SECRET`)
must already be in the launcher's environment.

Each action needs its own approval in the automation folder, such as
`MANAGED_ACCESS_APPROVAL_RECOGNITION_INSPECT`, with the same fields as the other
managed actions and the target digest for that exact action. An approval for one
action does not allow another.

The approvals for `recognition-resolve` and `recognition-adopt` have two more
fields, `reservation` and `evidence`, with the exact values from the reviewed
output. Their target digest also includes both:
`hashJson({accountId,prefix,profileHash,packageDir,bindingDigest,operation,reservation,evidence})`.
One approval therefore covers one reservation with one evidence hash. Another
song, or changed evidence, needs a new approval. The two reading actions use the
digest without these fields.

`--project` is the automation project. For another
Infisical site or environment add `--infisical-url` and
`--infisical-environment`.

```sh
node harness/managed-machine.ts \
  --project "$AUTOMATION_PROJECT" --action recognition-inspect \
  --config "$INSTALL_CONFIG" --commitment "$INSTALL_COMMITMENT"
```

Save the output in private custody. Check `reservationId`, `status`, `reason`
and the timestamps. A second person or the coordinator reviews the saved output.
Then pass back the exact `reservationId` and `evidenceSha256`:

```sh
node harness/managed-machine.ts \
  --project "$AUTOMATION_PROJECT" --action recognition-resolve \
  --config "$INSTALL_CONFIG" --commitment "$INSTALL_COMMITMENT" \
  --reservation "$RESERVATION_ID" --evidence "$EVIDENCE_SHA256"
```

The command inspects again and changes nothing unless the evidence is
identical. The change is one database transaction. It marks the reservation
held, keeps every provider answer and quota charge, and opens the gate. For
`upload_rejected` it also marks the refused recording deleted in the local
journal. It contacts the provider only for the read-only project and bucket
checks that every managed command makes, and it deletes nothing there.

If the connection drops before an answer arrives, run the same resolve command
again. It reports `alreadyResolved` when the first attempt took effect, with the
original time in `recordedAt`.

The same transaction saves the reason, the time, the role `operator` and the
reviewed evidence hash in `shared_recognition_gate_events`. Rows there cannot be
changed or deleted. If that table is missing, the command refuses to run. If the
provider's reply arrives after the song was refused, the service notes its hash
once and changes nothing else.

## Release a song that the service keeps

An `automatic` or `blocked` inspection also gives a `releaseSha256` once the song
was looked up more than ten minutes ago. Pass it as `--evidence` to
`recognition-resolve` to end that song and open the gate. It stays the same
while the service goes on trying, so there is time to review it. Use it when one
song holds up all others and waiting does not help, for example when the
provider answers with a server error for this one file only. During an outage of
the provider it helps nobody: the next song would wait as well.

Nothing becomes public by it. The author is told and can post the song again. The
history records `operator_released`. If the song has a recording, the service
then removes its file, or notes it with `file_left`. If the command answers
`recognition_recovery_evidence_changed`, a worker has the recording just then:
try again after two minutes.

## Read back and adopt an uncertain upload

Use this only for `blocked` with `catalog_effect_uncertain`. It asks the provider
for the one file this recording would have, using the same listing the service
uses. It uploads nothing, deletes nothing and adds no charge to an allowance.

```sh
node harness/managed-machine.ts \
  --project "$AUTOMATION_PROJECT" --action recognition-readback \
  --config "$INSTALL_CONFIG" --commitment "$INSTALL_COMMITMENT"
```

| Readback | Meaning | Action |
| --- | --- | --- |
| `adoptable` | Exactly one finished file is in the reviewed bucket, with this recording's title, installation, recording and audio hash. No other recording uses it. | Review, then adopt. |
| `held`, `absent` | No such file is listed. This does not prove that the upload was not stored. | Leave it held. Read back again later. |
| `held`, `processing` | The provider has the file and has not finished it. | Read back again later. |
| `held`, `provider_failed` | The provider has the file and could not process it. | Wait. The service ends the song within an hour of the failure. |
| `held`, `ambiguous` | Several files, or more than one page, match. | Escalate. If the recording has failed, the service ends the song after an hour. |
| `held`, `mismatched` | A file has the title but not the marker, bucket or saved identity, or belongs to another recording. | Escalate. |
| `held`, `unavailable` | The provider gave no usable listing. | Check the credential and provider, then read back again. |

After review, pass back the exact values:

```sh
node harness/managed-machine.ts \
  --project "$AUTOMATION_PROJECT" --action recognition-adopt \
  --config "$INSTALL_CONFIG" --commitment "$INSTALL_COMMITMENT" \
  --reservation "$RESERVATION_ID" --evidence "$EVIDENCE_SHA256"
```

The command reads the listing again and changes nothing unless the song, its
journal and the file are all as reviewed. It then records the file and returns
the recording to `processing`. The song keeps the gate. The service verifies by
sound that the file is this song, as it does after any upload, and only then
opens the gate and lets the song publish. If that check is answered and fails,
the service ends the song and removes the file.

When the file was already known and only its verification had no answer, the
service sends that verification again under its first operation and charge. The
provider may still count it as another request.

If the connection drops, run the same adopt command again. It reports
`alreadyAdopted` when the first attempt took effect.

## After resolving

Inspect again. Expect `clear`, or a different reservation at the gate. Confirm
that the next waiting song moves within a few minutes. The resolved song's job
ends as failed with `recognition_original_unresolved`, provided its community
runs a release that knows that code. An older community keeps showing it as
pending, and nothing is published in either case.

## Refusals

| Code | What to do |
| --- | --- |
| `recognition_adoption_not_applicable` | The gate is not held by an uncertain upload, a worker is using the recording, less than ten minutes passed, or the check was answered and failed. Inspect again. |
| `recognition_adoption_evidence_changed` | The song, its journal or the file changed since the readback. Read back and review again. |
| `machine_outcome_unknown` | The recovery command gave no clear answer. Inspect again before anything else. For a change, use the same values again as described above. |
| Any other `machine_` code | The launcher refused before starting the recovery command. Check the inputs, login, approval and token. |
| `recognition_recovery_catalog_token_required` | The credential session has no catalog token. Start one for this operation. |
| `recognition_recovery_audit_unavailable` | The recognition database has no history table. Apply the package's recognition migrations first. |
| `recognition_recovery_evidence_changed` | Something moved since the inspection. Inspect and review again. |
| `recognition_recovery_not_resolvable` | The state is `automatic` or `blocked`. Follow the table above. Only its `releaseSha256` ends such a song. |
| `recognition_recovery_installation_changed` | The database does not match the reviewed package. Stop and check the config. |
| Any `install_` code | The live service, credentials or config differ from the reviewed installation. Stop, as for any managed command. |

## What still needs escalation

These hold the gate, and every community waits, until an operator releases the
song or a reviewed repair:

- A match against a recording the service does not know, or no match for audio
  that another creator has public, or had public before.
- Altered or incomplete saved evidence of a lookup. Unclear evidence about the
  upload of a failed recording does not hold the song: it ends after an hour.
