# Documentation

Start with the guide for your task. A page describes how things work now. Old notes and records are in Git history, not here.

## Run a community

- [From a bare server to a working community site](BARE-SERVER-GUIDE.md): the whole first installation, from an empty Linux server to the first song.
- [Reference for the guide](BARE-SERVER-REFERENCE.md): Live and Rewards, file formats and server recipes that the guide links to.
- [Set up a new host](self-hosting/host-setup.md): the one command on the server, and the order of the work around it.
- [Setup with one start](self-hosting/launch-setup.md): the one command on the operator's computer. [The publishing handoff](self-hosting/launch-break.md) describes its middle part, and [Timed install](self-hosting/timed-install.md) lists every command of a measured install.
- [Upgrade your community](self-hosting/upgrade.md): to a new version, or back to the old one.
- [Keep a copy away from the server](self-hosting/community-copy.md) and [bring a community back](self-hosting/community-return.md) from that copy.
- [Publishing limits](self-hosting/publishing-limits.md): what each signed limit counts, and what happens at its end.
- [Recognition recovery](self-hosting/recognition-recovery.md): what a stalled song check repairs by itself, and what an operator may do.
- [What the private practice service keeps](practice-data.md): every kind of record from Study and Karaoke, and when it is deleted.
- [Accepted limits and later work](deferred/README.md)

## Parts of an installation

- [Fresh managed publishing and recognition](self-hosting/managed-install.md): package, deployment and delivery for one installation.
- [Launch check commands](self-hosting/launch-commands.md) and [launch contract sends](self-hosting/launch-contracts.md)
- [Shared contracts on chain 6343](self-hosting/shared-contracts.md): the recorded addresses, and the live checks that are still needed.
- [Create the four operator roles](create-install-roles.md): the keys of a new installation.
- [Create the registration service](self-hosting/enrollment-bootstrap.md): the Worker that enters new communities on the chain.
- [Open, follow and close registration](self-hosting/enrollment-origin-cli.md): the commands for one new community.
- [How the registration service works](self-hosting/pirate-hosted-enrollment.md): its requests, the approval and its limits.
- [Journal values and evidence digests](self-hosting/journal-values.md): what publishing and recognition need before their first start.
- [Cloudflare API token permissions](self-hosting/cloudflare-token-permissions.md): which token each command uses, and why.
- [Deploy a signing site](self-hosting/operator-signing-helper-cli.md): for the operator of the site where owners approve.
- [The Handshake name on the server](self-hosting/shared-ingress.md): certificate, redirect and how to check them.
- [The listening page of an ENS name](self-hosting/listener-publication.md): a separate token for the name, and the renewal.
- [Desktop tool for stopped-host delivery](self-hosting/wizard-operator-launch.md): a normal setup does not use it.

Two parts have code that no setup can switch on yet: [voice examples for the Telegram bot](self-hosting/telegram-reference-clips.md) and [free `.pirate` names for members](hns-assignment-2-claim-zone.md).

## Build and release

- [Builder notes](BARE-SERVER-BUILDER.md): building the release, the operator tools and the shipment.
- [Operator tools without a source checkout](self-hosting/operator-tools.md)
- [Release shipment](self-hosting/web2-release-shipment.md)
- [Run named tests on a branch](draft-runs.md)
- [Web app](../apps/web/README.md) and its [Storybook catalog](../apps/web/docs/storybook-catalog/README.md)
- [Setup wizard](../apps/community-wizard/README.md)
- [Where copied files came from](source-provenance.md)

## Contracts and records

- [Contracts](contracts/README.md): which ones a community uses, which ones it does not, and what a change means.
- [Community directory](contracts/community-directory.md): identity, accounts, registration and the configuration file.
- [Community posts](contracts/community-posts.md): who may publish, and what a manifest contains.
- [Browser client and community server](community-web-client.md): sessions, what other sites may read, the Karaoke socket, page addresses, languages, headers and the `.eth` page.
- [Private song data for the managed services](web2-canonical-service-transport.md): the signed requests that read an accepted song from a community.
- [Karaoke results and operator payments](operator-payments.md): ticket, timing, line scores and the signed result.
- [Palm check for prizes](palm-check.md): request, proof and limits.

## Keeping this folder right

Change the page together with the code it describes. Do not add dated notes, handoffs, review records or test evidence: they belong in the pull request. When a page is no longer true and nobody needs it, delete it and its line here.
