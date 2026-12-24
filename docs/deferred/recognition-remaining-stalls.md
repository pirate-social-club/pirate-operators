# Recognition: stalls that remain

One bad song should never stop the songs of others. The service ends most such
songs by itself, as described in
[recognition recovery](../self-hosting/recognition-recovery.md). One case is
left. It was found by reading the source and has not been seen in use.

## A cancelled song whose file cannot be deleted

When a song is cancelled, the service deletes its file from the provider, and
the recording stays in `deleting` until that has worked. If the provider refuses
the deletion for good, the recording stays there and no other song is
identified. A failed recording holds others up for at most ten minutes in the
same situation.

A possible repair is to give `deleting` the same limit and the same `file_left`
alert.

The alert about a gate that is held for more than ten minutes tells the
operator, who can release the song. The next songs then go on after at most ten
more minutes.
