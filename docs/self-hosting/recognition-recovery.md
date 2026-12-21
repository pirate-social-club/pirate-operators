# Recognition recovery

Every community that uses one shared recognition service waits at the same
gate. The song at the gate is identified, then its recording is added to the
provider catalog, then the gate opens for the next song. If the song at the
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

## What the service repairs by itself

An identification is a lookup. It does not change the provider catalog, so an
answer that says nothing about the song can be asked for again. The service
repeats the lookup when the saved answer is HTTP 429, any HTTP 5xx, or a
successful response whose body is not JSON.

It makes at most five repeats, waiting at least 1, 2, 4, 8 and 16 minutes. All
of them keep the original operation identity, authorization, quota charges and
gate. Each repeat checks the owner window and current authority again, is
journaled before it is sent, and keeps the earlier answers beside the new one.
The provider may still count each repeat as a request.

The service does not repeat a lookup that was sent and never answered, a
readable answer such as code 2004, any other HTTP status, or an answer whose
saved bytes no longer match their hash. It never repeats a catalog upload.

## When to act

Look for `recognition_queue_failure` lines for the same `reservationId` that
continue for more than an hour, or for several songs that all stay pending.
Then inspect. An inspection reads only.

| Inspection result | Meaning | Action |
| --- | --- | --- |
| `clear` | No song holds the gate. | None. Look elsewhere. |
| `automatic` | The service can still finish or repeat this step. | Wait, then inspect again. |
| `resolvable`, `identification_inconclusive` | The provider answered but could not identify the song, for example code 2004. | May be resolved. |
| `resolvable`, `identification_unavailable` | The repeats are used up, or an hour passed since the last one. | May be resolved. |
| `resolvable`, `identification_unanswered` | A lookup was sent at least ten minutes ago and no answer was saved. | May be resolved. |
| `resolvable`, `upload_rejected` | The provider refused the upload with status 400, 401, 403, 404, 405, 411, 413, 415 or 422, and every upload in the journal was either refused that way or never sent. | May be resolved. |
| `blocked` | The catalog effect is uncertain, or the evidence is ambiguous, incomplete or altered. | Do not resolve. Escalate. |

Code 2004 means the provider could not make a fingerprint from the audio.
Sending the same audio again gives the same answer, so the service does not
repeat it.

## Inspect and resolve

Use the reviewed private install config from [managed install](managed-install.md)
and its commitment. The existing-resource credential launcher must select the
exact operation, `recognition-inspect` or `recognition-resolve`. Do not reuse a
credential session issued for another operation.

```sh
node harness/recognition-recovery-cli.ts --action recognition-inspect \
  --config "$INSTALL_CONFIG" --commitment "$INSTALL_COMMITMENT"
```

Save the output in private custody. Check `reservationId`, `status`, `reason`
and the timestamps. A second person or the coordinator reviews the saved output.
Then pass back the exact `reservationId` and `evidenceSha256`:

```sh
node harness/recognition-recovery-cli.ts --action recognition-resolve \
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
again. It reports `alreadyResolved` when the first attempt took effect.

## After resolving

Inspect again. Expect `clear`, or a different reservation at the gate. Confirm
that the next waiting song moves within a few minutes. The resolved song's job
ends as failed with `recognition_original_unresolved`, provided its community
runs a release that knows that code. An older community keeps showing it as
pending, and nothing is published in either case.

## Refusals

| Code | What to do |
| --- | --- |
| `recognition_recovery_evidence_changed` | Something moved since the inspection. Inspect and review again. |
| `recognition_recovery_not_resolvable` | The state is `automatic` or `blocked`. Follow the table above. |
| `recognition_recovery_installation_changed` | The database does not match the reviewed package. Stop and check the config. |
| Any `install_` code | The live service, credentials or config differ from the reviewed installation. Stop, as for any managed command. |

## What still needs escalation

A `blocked` result needs a reviewed repair, not this command. That includes an
upload with no answer, a file the provider holds but failed to process or
verify, several catalog files with one title, a match against a recording the
service does not know, and a catalog that changed after the answer was saved.
A song that is still `queued` at the gate has sent nothing. It reports
`automatic`, and it clears when its community's authority or connection returns.
