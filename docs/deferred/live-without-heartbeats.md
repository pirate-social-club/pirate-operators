# Lives that an old page left open

A page sends heartbeats while it is live, and the site ends the live 40 seconds after the last one. Pages from before 13 December 2026 sent none. If such a page was closed without End, its live stays `preparing` or `live` for ever.

New sites cannot get such a row: a start without `x-live-capture` is refused. An older site can still hold one. Then every new live in that community ends with `live_broadcast_active`, and the host has no button for it, because Resume needs a heartbeat too. An upgrade is not held up for long. It counts such a live only for ten minutes after its last media.

Still to build: the site's own recovery ends such a row. It must not end one whose old page still sends media, and it must not lose media that is stored but not yet published. What was published stays as a replay, as after an ordinary lost camera. The place is `expireCapture` in `services/community-live-swarm.ts`, which skips these rows today.
