# Files left in the recognition catalog

A song can end while its file is still at the recognition provider, because the
removal failed or an unanswered upload was stored late. The service saves one
`file_left` alert for it, as described in
[recognition recovery](../self-hosting/recognition-recovery.md), and an operator
removes the file by hand. No other song uses it or is stopped by it.

Removing such files automatically was built and taken out again on 2026-12-24.
It needs a memory for each file, a lease that no new song can cross, and its
cost charged to the community that left the file. After about twenty left files
of one recording, the listing no longer tells its new file apart.

An upload that is sent again after a lost answer can leave a second file of a
public song. It counts as that song, and is not removed when the song is.

Songs that were being posted while an older recognition service was replaced
are not treated specially. No community has any: the first real one is a fresh
installation.

An upload that fails with a server error for one file only looks like a failure
of the service, so it waits and raises the alert, and nobody else goes on until
an operator releases it.
