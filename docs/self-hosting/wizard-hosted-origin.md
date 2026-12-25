# Starting without a web hostname

No site can start this way yet. [Community addresses](../../README.md#community-addresses) has the requirement: an operator can start with only a Handshake name or only an ENS name. Setup still needs a web hostname, and the Handshake and ENS names that work today only add to it. This page is for whoever finishes the work.

The code has one answer to the question how such a site proves its origin. A service gives it an HTTPS address in a DNS zone of the service, `https://c-<40 hex digits>.<zone>`. That is the address of the site. Sign-in, posting and sessions use only this address, and nothing of them moves to another one. The Handshake or ENS name leads visitors there. The registration on the chain does not record the name.

## What exists

| Part | Code |
| --- | --- |
| The Wizard offers the name and keeps the signed answers | `apps/community-wizard/server/web2-hosted-origin.ts` |
| Starts a site with such an address | `deploy/linux/web2-hosted-service.ts` |
| Confirms that the controller has the name | `services/hosted-name-verifier.ts` |
| Reserves the address, with one ledger for each zone | `services/hosted-origin-issuer.ts`, `services/hosted-origin-ledger.ts` |
| Keeps checked copies of the ledger elsewhere | `services/hosted-origin-custody.ts` |
| Finds a reservation again after the server is lost | `services/hosted-origin-recovery.ts` |

Only tests use these parts. No command, setting or page switches them on. Without them, `supportedCommunityAddresses` in the state of the Wizard is empty, and the owner can only choose a web domain. Before anyone switches them on, read the rules for a crash, a restore and a lost copy in `docs/self-hosting/hosted-origin/CUSTODY.md` in Git history at `5f686caf`. They were only rehearsed.

## How it works

1. The address follows from the issuer's key, the zone, the installation ID and the installation's key. So it is known before the host policy is signed, and the policy names it. Another key or ID gives another address. Calculating it reserves nothing.
2. The owner enters a Handshake top-level name or a name that ends in `.eth`, with at most 63 characters. An observer of that name system signs who controls the name now. The verifier accepts this for at most `challengeSeconds` of the registration policy.
3. The issuer checks that signature, asks the server to prove its installation key, and reserves the address in its ledger. A reservation is permanent. A repeat gets the same one, and nobody else ever gets this name or address.
4. The Wizard saves the proof and the reservation before it goes on. After an interruption `resume-prepare` continues with them. Registration then works as with a web domain.

A site with such an address cannot have an ENS listening page.

Several rules hold for the ledger. Only one process may write to it. Each reservation counts only after an independent place has confirmed the new state of the ledger, and a checked copy exists. If the confirmation is missing, the zone stays on hold until an independent operator has made sure that the writer is stopped, and has signed the decision. A copy that is behind the confirmed state never becomes the ledger again. An intact SQLite file alone does not show that it is the newest.

## What is missing

1. Observers that read the present controller of a Handshake or ENS name. The tests use signed stand-ins.
2. A remote place for the ledger's confirmed state and its witness, and a lock for one writer. Both interfaces are synchronous today, so a remote one needs a change.
3. The issuer as a running service, with its DNS zone, routing that checks the host name, and public certificates.
4. A way to suspend or withdraw an address, or to give it a new controller.
5. A release that contains this, and a test on a real server for each kind of name.

## Tests

```sh
node --test test/web2-hosted-origin.test.ts test/web2-hosted-service-entry.test.ts test/hosted-origin-*.test.ts
```

`test/lab/paired-hns.ts` and `test/lab/paired-ens.ts` run the whole setup in a browser with stand-ins. They are not part of any suite.
