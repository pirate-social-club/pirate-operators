# Upgrade your community

One command brings a server to a downloaded release. The owner approves once. The site is offline for some minutes, and then the new version is there, or the old version is back with all its data.

You need the folder with the six release files on the server, and the release digest from the release page. Give the folder to root, because root uses its files:

```sh
sudo chown -R root:root /srv/release-folder
sudo chmod -R go-w /srv/release-folder
```

Leave the folder where it is until the command has ended with 0 or 4. A repeat needs it.

Then run:

```sh
sudo community-upgrade /srv/release-folder RELEASE_DIGEST
```

Add `--names` to add a Handshake name or an ENS name, see [below](#add-a-name). Add `--check` to prepare and show the upgrade without stopping anything. Add `--site NAME` if the server has more than one community.

## Add a name

A site that runs can get a name only together with a new release. The command refuses the release that is already installed, so without a newer release there is no way to add one.

```sh
sudo community-upgrade /srv/release-folder RELEASE_DIGEST --names
```

If the command answers `usage`, it comes from an older release that does not know `--names`. Take the program from the new release as in [the first time](#the-first-time), and add `--names` to its last line.

The command first opens a page for the names and prints `readThisFile`. That file holds the SSH command and the link for the owner. The page offers only the kind of name that the site does not have yet. It shows the records to set for a Handshake name at once. The site keeps running, and the command waits until the owner has pressed Finish. Then it prepares the upgrade and opens the page for the approval, which lists the new names. So the owner opens two links and signs once.

If the page is closed early, the command ends with 3. A repeat opens it again, with or without `--names`. To change the names before the upgrade begins, repeat with `--names`. To leave them out, choose Continue without names there.

A Handshake name needs [the low ports](../BARE-SERVER-GUIDE.md#open-the-low-ports-for-a-handshake-name). The command stops with `hns_unprivileged_ports_required` until they are open, and keeps the names. An ENS name is published after the upgrade, from Status in the Wizard. If the name already shows other IPNS content, clear its Content record in the ENS app first.

An upgrade cannot change or remove a name that the site has.

## The first time

A server has the command after its first upgrade. For that one, take it from the release, after comparing the digest:

```sh
cd /srv/release-folder
echo "RELEASE_DIGEST  shipment.json" | sha256sum --check - &&
python3 -I -c 'import json; print(json.load(open("shipment.json"))["files"]["release-primary.tar"]["sha256"], "", "release-primary.tar")' |
  sha256sum --check - &&
tar -xOf release-primary.tar release/source/deploy/linux/web2-upgrade-host-cli.py | sudo tee /root/community-upgrade.py >/dev/null
sudo /usr/bin/python3 -I -B /root/community-upgrade.py /srv/release-folder RELEASE_DIGEST
```

Whatever copy starts, it takes the program for this upgrade from the release with that digest.

## What happens

The command checks the release, the site and the free space, copies the release beside the running one, and prepares the upgrade. The site still runs. It then prints `readThisFile`. Only root and the service account can read that file, so open it with `sudo cat`. It holds one SSH command and a link to the owner's page. The page listens only on the server itself, so the owner needs an SSH login or help from the operator. Run the SSH command on the computer with the owner's wallet, then open the link there. If it was sent in a message, copy it into the address bar. If you reach the server through a router or a jump host, use your usual address in the SSH command.

The page shows the version and the release digest. Compare both with the release page before you approve with the owner's wallet.

Sometimes the network has not confirmed a recent state yet. The page and the command then wait up to ten minutes and try again by themselves. If the command still ends with `web2_upgrade_approval_chain_late`, repeat it later. The site keeps running, and the approval stays good.

The upgrade asks the network once more after the site has stopped. If the network is late at that moment, the site stays closed for up to ten minutes more. After that the old version returns, and the owner must approve again.

On a site with paid Live, the command does not stop the site while a live runs, a paid live has not been broadcast, or a replay is not finished. It ends with 1 and `live_work_unfinished`, and `next` says what to wait for. On a site with prizes it ends the same way with `reward_payment_unfinished` while a prize payment from an earlier version is open in the wallet: settle it on the running site first. An approval that the owner has given stays good. If such work begins in the last moment before the stop, the old version returns and the command names it as `reason`.

After the approval the command stops the site, backs up its database, starts the new version and checks it. The site opens only after that check, so going back loses nothing that a visitor did.

## If it is interrupted

Before the site stops, repeat the same command. It goes on where it was. After the site has stopped, a restart of the server goes on by itself, and you can also repeat the command. It never begins an upgrade that the owner has not approved.

| Exit code | Meaning |
| --- | --- |
| 0 | The new version runs, or `--check` passed |
| 1 | Refused. This run stopped nothing. Read `error` and `next`. With `upgrade_already_running`, another run is at work, and the site may be down until it ends |
| 3 | The owner's page was closed. Repeat the command to open it again |
| 4 | The old version is back. A repeat asks the owner again |
| 5 | The site may be down. Read the message and repeat the command |

The way back waits while the new version still has jobs in its queue, because going back would lose them. The command then ends with 5 and `going_back_incomplete`. A repeat first tries the new version again, which can finish those jobs.

The warning `public_address_not_reached` means that the site answers on the server, but the server cannot reach it at its public address. That is normal behind some routers. Open the site from another network to be sure.

After each start, the server tries at most six times to finish by itself. Then it waits for you to repeat the command.

## What it does not do

It changes only the version, and adds the names that the owner chose with `--names`. A new Docker program, a new bot or turning on paid Live need their own steps. A site that already has paid Live keeps its Live settings. An approval is good for seven days.
