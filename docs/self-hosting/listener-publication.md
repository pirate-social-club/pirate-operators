# The listening page of an ENS name

An ENS name such as `your-name.eth` opens a page for listening, stored on IPFS. The page has no sign-in. It reads the songs from the site's web address each time it opens and links there for everything else. The web address stays the main address of the community.

For a new site, enter the name and let setup make the page. The guide has [the steps](../BARE-SERVER-GUIDE.md#ens-name), and an installed site gets a name in [an upgrade](upgrade.md#add-a-name). This page is for the two cases that need more: a page that you build and sign yourself, and a token of its own for the name. It also says how the name is renewed.

## What the archive check compares

`apps/web/scripts/check-listener-publication.ts` builds the page from one commit, for one web address and one community, and writes the archive `car/site.car` and a receipt. [Build and check the archive](host-setup.md#build-and-check-the-archive) has the commands and the comparison before you sign.

The check compares both HTML documents, the file list and every size and digest with the release, packs the page a second time and compares every byte of the archive. It uploads nothing and changes no name.

It must start in `apps/web` of a clean checkout of exactly that commit. It refuses changed or extra files, files that Git was told to ignore (`assume-unchanged`, `skip-worktree`), and variables that could change Git or the page title, such as `GIT_DIR` or `LISTENER_SITE_TITLE`. So do not start it from a Git hook.

If it ends with an error, throw the archive away, even if the files exist. The receipt is not signed. It gives nobody the right to publish.

## Optional ENS mirror host setup

The code calls the page an ENS mirror. The server needs an admission for it: a record with the schema `pirate.web2-ens-mirror-admission/1`, signed by the host issuer. With `ensName`, setup makes and signs it. [By hand](host-setup.md#ens-mirror-from-the-first-day), you sign it with `web2-ens-mirror-admission-issuer.ts`.

The admission names the installation, the web address, the whole receipt of the check, the path of the archive and the ENS settings: an HTTPS address for Ethereum, the label of the key at Filebase, and either the exact IPNS key or the permission to create one. The signed host policy holds the digest of the admission file as `ensMirrorAdmissionSha256`, so only exactly this file counts, and a new admission needs a new signed policy. If the file is missing or refused, only the ENS page is switched off. The site itself runs on.

### A token of its own for the name

The key under “Connect storage” also publishes and renews the name. A server can use another Filebase token for the name alone, for example when the IPNS key is in another account. While the file for it exists, only the file counts. A damaged file stops publishing and renewal, and the storage key does not replace it.

Put the token at `<wizardDirectory>/ens-mirror/filebase-ipns.token`. The folder must be private. The file belongs to the service account, has mode `0400` or `0600` and no links, and holds one token of at most 1024 characters, with or without a line feed at the end. Replace it by moving a new file over it. The server reads it again for every use.

Reload the page of the name in the Wizard after you add, replace or remove the file. The Wizard looks only at the owner, mode and size of the file. Whether Filebase accepts the token shows when you choose Publish, which changes nothing if it fails.

Never give a test server a token of the Filebase account that holds a live name, not even for another bucket. See [a Filebase account for each site](../BARE-SERVER-GUIDE.md#a-filebase-account-for-each-site). Keep the token out of backups, evidence and messages.

If the name already points to an IPNS key, give exactly that key and do not allow a new one. Never replace a key because its label cannot be found. First look for it in the account that made it.

### Publishing and renewal

The Content record of the ENS name is `ipns://<key>`. That key points to the page. Publish in the Wizard sets the page behind the key, and the running service renews it, also when the Wizard is closed.

A renewal is valid for seven days. The service renews after 24 hours, looks for overdue work every 15 minutes and after each start, and waits longer after each failure, up to an hour. It renews only the original key and only the page that is already published, and it records success only after it has read the new value back. It never creates a key, uploads a page or changes the ENS name.

After two days without a renewal, or three failures in a row, the Wizard says “Needs attention” and what the owner can do. After seven days it says “This name may no longer open your page.”

The Wizard says Connected only when the ENS name points to the page and `/.well-known/pirate-client.json` on the site's own address lists it. An upgrade [keeps the page](../../deploy/linux/README-web2-upgrade.md#the-page-of-an-eth-name) that the name already shows.
