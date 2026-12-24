# Recognition: stalls that remain

One bad song should never stop the songs of others. The service ends most such
songs by itself, as described in
[recognition recovery](../self-hosting/recognition-recovery.md).

A cancelled song whose file the provider never deletes was such a stall. It now
has the same limit as every other ended song: after ten minutes the next songs go
on, and the operator gets a `file_left` alert.

Some songs still hold the gate until an operator releases them. The alert about a
gate that is held for more than ten minutes names the song:

- a song that matches a file the service does not know, or whose saved answer was
  altered;
- a song whose upload the provider always answers with a server error;
- a song that matches two public songs of its own author, or music together with
  one of them.

The release works only for a song that is at the gate.
