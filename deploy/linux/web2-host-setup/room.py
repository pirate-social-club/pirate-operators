"""How much disk setup asks for. The installer of the Swarm writer reads this file
too, so that it never leaves less than setup then wants. It imports nothing."""
GIB = 1024 ** 3
# Left free on each filesystem after the install: the 9 GiB that videos leave for
# upgrades (packages/community-media/room.ts), and room for the first of them.
RESERVE = 13 * GIB
# What setup lays down itself. It counts the real files: 3.7 GiB for the release of
# 2026-12-24. The writer cannot see them, so this must grow if the release does.
INSTALL = 5 * GIB
