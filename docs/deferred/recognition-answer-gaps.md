# Recognition: answers that are not told apart

Accepted on 2026-12-24. None has been seen in use.

- A file that was left when its song ended can hide a second encoding of the same sound. If the provider then names only the left file, another creator could make that sound public twice. The operator has the `file_left` alert and removes the file by hand.
- An upload answered with 409 ends its song after an hour without further looks. A 200 with a broken body counts as stored, so its song ends after an hour of not being listed.
- The answers to a listing and to a removal are judged in `catalog-provider.ts`, not in the table of `provider-answers.ts`. A removal answered with 404 counts as done.
- An outage of a whole day at the first lookup uses up its 29 repeats and ends the song. Its creator is told and can post it again.
- While the file of an ended song is still there or still heard, a newly made mp3 of the same sound is refused at the check of its own file, on each try. The first lookup ignores such a file and the check does not. Posting the same mp3 again works. A repair is to let the check ignore the same files.
- A song that matches two public songs of its own author, or commercial music together with one of them, such as a medley, is not decided. It holds the gate until an operator releases it.
