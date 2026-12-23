# Recognition: two stalls that remain

One bad song should never stop the songs of others. The service ends most such
songs by itself, as described in
[recognition recovery](../self-hosting/recognition-recovery.md). Two cases are
left. Both were found by reading the source; neither has been seen in use.

## A stored file that the provider never finds

After an upload the service checks that the provider recognizes the stored file.
The answers 1001 and 2004 mean "not found", which is normal for a short time, so
the service asks again each minute without an end. If the provider lists the
file as finished but never finds it, the recording never becomes ready. No other
song is identified meanwhile.

A possible repair is to end the song after a set time of such answers and remove
its file. It needs a decision on how long a slow index may take.

## A cancelled song whose file cannot be deleted

When a song is cancelled, the service deletes its file from the provider, and
the recording stays in `deleting` until that has worked. If the provider refuses
the deletion for good, the recording stays there and no other song is
identified. A failed recording holds others up for at most ten minutes in the
same situation.

A possible repair is to give `deleting` the same limit and the same `file_left`
alert.

In both cases the alert about a gate that is held for more than ten minutes
tells the operator.
