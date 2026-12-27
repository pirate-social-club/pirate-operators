# Proposed registrar package digests

The [hosted draft check](https://github.com/pirate-social-club/pirate-operators/actions/runs/52064790461)
at `b3232176a5bd8f418e731d60073aaa50d94b4cc3` measured the following SHA-256
values. Both enrollment profiles produced the same Worker and source map
of file digests. All 33 selected cases, the type checks and the managed
Worker pin check passed. These values remain proposals for review.

| Artifact | SHA-256 |
| --- | --- |
| Registrar Worker | `0x6eac3c82cd88cc5585fa110a7e16b3d0b6020ab3519a4a20373b33460f916c10` |
| Canonical sourceHashes object | `0xe0b2bf9f36bde05debdb162b41628337b68f8830f056e232b928aedf393de400` |
| Ordinary fixture profile | `0xe73dc94a6e3136e776ed124d2620ee7348033952020e73b40b40a9be2f1e6a6f` |
| Primary fixture profile | `0xa03d9106cb1238918f798055f238403e081bd7cf4ce8ac45210957c6d61e8f11` |

The profiles include disposable identities and runtime inputs. Their digests
change on each run. Use the Worker and source measurements to compare the
two fixture builds. Generate and review a fresh package digest for the
combined release with its selected configuration. The existing publishing
and recognition checks passed without any change to their reviewed pins.
