"""Steps that make the server's keys, install the release and compose its files."""
import errno
import hashlib
import json
import os
import re
from pathlib import Path
import shlex
import shutil
import stat

from web2_host_setup_base import ID, Stop, require
from web2_host_setup_choices import hns_name
from web2_host_setup_writer import WriterSteps

CLEANUP_TAG = "user.pirate.return-cleanup"
ADMISSION_LIMIT = 131072  # As the service reads it.
SLOWEST_DISK = 4 * 1024 ** 2  # Bytes in a second that a server must manage while it places a copy.


CONFIRM = """This community comes back from a copy. Go on only if all of this is true:
- The old server is destroyed. That means it was deleted at its provider together with its disk, or the disk of your own machine was wiped. If it only was switched off or cut off, it can come back and pay, post, stream and answer song requests beside this one.
- No other server is bringing this community back.
- The old Telegram, Swarm, Filebase and speech tokens are revoked at their providers.
Nothing on this server can check the first two for you. Verify separately that the old writer cannot resume, including from snapshots. Silence does not prove this.
The old address is serverIpv4 in the choices file of the first setup, as it was before you entered the new one. The provider of the old server may still show it too.
Type the IPv4 address of the old server: """
SAME_ADDRESS = """The old server had the same address as this one, so setup cannot ask the old server whether it still runs.
Go on only if the old server is erased or gone, and will not come back. If it runs on under another address, or somebody starts a snapshot of it, it can pay, post, stream and answer song requests beside this one.
To confirm this, type It is gone: """
# Why a server cannot take the community, found before anything is placed.
WRONG_SERVER = {
    "community_return_other_machine": "This is the machine that the community was lost from, or a snapshot of it. Have the server rebuilt with an "
                                      "empty disk, or take another one, and send the copy again. It may keep its address.",
    "community_return_site_invalid": "This server also has an address of the old server beside its own serverIpv4. "
                                     "Remove that address from it and run setup again.",
}

# The only fields of the services file that may differ on a return. No signature and no stored record depends on
# them: the addresses of the Gnosis providers, and the hash of the signing site's files, which is another one after
# each new deployment of that site. The preflight compares that hash with the site and refuses a wrong one.
# Every other field must be the same, also these addresses:
# - chainRpcUrl, deployment.ipfsGateways and deployment.managedOrigin are in the deployment record. The owner's
#   publishing permission names its digest, and the copy brings the old record back;
# - rewards.rpcUrl is in the prize profile, whose digest the site stored;
# - live.swarmGatewayUrl is stored with each broadcast, and live.swarmNodeUrl leads to the storage that was paid for;
# - signing.origin, enrollment.policy and recognition.origin belong to what was signed.
MAY_DIFFER = (("live", "gnosisRpcUrls"), ("signing", "closureSha256"))


def checked_primary(reply, choices):
    """Only report the verified pair and the pins for this exact return, never a placement."""
    primary, name = reply["primary"], choices["hostname"]
    if (reply.keys() != {"primary"} or not isinstance(primary, dict)
            or primary.keys() != {"name", "tlsCertSha256", "allowedSpkiSha256", "records"}
            or ("hostnameMode" in choices and choices["hostnameMode"] != "hns-primary") or "hnsHostname" in choices
            or primary["name"] != name or not hns_name(name, None)):
        return None
    pins = primary["allowedSpkiSha256"]
    if (type(pins) is not list or not 1 <= len(pins) <= 2
            or not all(isinstance(pin, str) and re.fullmatch("[0-9a-f]{64}", pin) for pin in [primary["tlsCertSha256"], *pins])
            or len(set(pins)) != len(pins)):
        return None
    records = [f"{name}. A {choices['serverIpv4']}", *(f"_443._tcp.{name}. TLSA 3 1 1 {pin}" for pin in pins)]
    if primary["records"] != records:
        return None
    return {"name": name, "origin": "https://" + name, "tlsCertSha256": primary["tlsCertSha256"], "allowedSpkiSha256": pins}


class ComposeSteps(WriterSteps):
    def opened_folder(self):
        opened = Path(self.c["returning"]["directory"])
        try:
            info = opened.lstat()
        except FileNotFoundError:
            return None
        require(stat.S_ISDIR(info.st_mode) and opened.resolve() == opened and not info.st_mode & 0o077, "return_folder_unsafe")
        return opened

    def same_services(self, copy, **stopped):
        """The lost site's rules and limits are in this file, and nothing else would notice another one.
        Gives the fields that changed and may, or None if the copy does not have the file."""
        kept = copy / "setup/requests/services.json"
        if kept.is_symlink() or not kept.is_file():
            return None
        old, new, moved = kept.read_bytes(), self.services(), []
        if old != new:
            try:
                old, new = json.loads(old), json.loads(new)  # Spaces and the order of fields change nothing.
            except (ValueError, RecursionError):
                old = new = None
            both = type(old) is dict and type(new) is dict
            for section, field in MAY_DIFFER if both else ():
                before, after = old.get(section), new.get(section)
                if type(before) is dict and type(after) is dict and field in before and field in after and before[field] != after[field]:
                    before[field] = after[field]
                    moved.append(section + "." + field)
            differs = sorted(k for k in old.keys() | new.keys() if k not in old or k not in new
                             or json.dumps(old[k], sort_keys=True) != json.dumps(new[k], sort_keys=True)) if both else []
            require(both and not differs, "return_other_services", **({"differs": differs} if differs else {}), **stopped)
        return moved

    def primary_return(self):
        return {"shipmentSha256": self.c.get("shipment", {}).get("sha256"),
                "machine": {"daemonId": self.done["engine"]["daemonId"], "installationId": self.id}}

    def returned(self):
        """Put an opened copy in place before setup makes any key of its own."""
        opened = self.opened_folder()
        require(opened is not None, "return_folder_unsafe")
        require(self.h.interactive(), "return_needs_a_terminal")  # A script must not be able to confirm this.
        if "services" in self.c:
            self.same_services(opened, next="The services file is not the one of the lost site. Nothing is in place yet, and the opened copy was "
                                            "kept. Name the lost site's own services.json in the choices file and run setup again.")
        # It can take half an hour, so it is looked at before anybody answers and before the copy is in place.
        public = self.writer_ready() if "services" in self.c and self.writer_here(self.services()) else None
        writer = None
        if "hostnameMode" in self.c and "live" in self.c["features"]:
            # Placement saves the site's identities, and after that no pair can be made.
            require(public, "hns_primary_live_refused",
                    next="Private Live needs a storage writer on this server, and the services file in the choices, before the copy "
                         "is put in place. Nothing is in place yet.")
            writer = {"serviceHash": self.playback_pair()["serviceHash"], "paidOwner": public["paidOwner"]}
        typed = self.h.ask(CONFIRM)
        # Nobody answers for the old server at an address that leads here.
        if "hostnameMode" in self.c and typed == self.c["serverIpv4"]:
            require(self.h.ask(SAME_ADDRESS).rstrip(".").lower() == "it is gone", "return_not_confirmed",
                    next="Nothing is in place yet, and the opened copy was kept. Run setup again when the old server is erased or gone.")
        self.h.own(opened)
        original = opened.lstat()
        size = 0
        for folder, names, files in os.walk(opened):
            for name in [*names, *files]:
                self.h.own(Path(folder) / name)
                size += (Path(folder) / name).lstat().st_size
        manifest = self.inbox / "release-build-manifest.json"
        this_release = json.loads(manifest.read_bytes())["sourceHead"] if manifest.is_file() else None
        try:
            done = self.node("web2-host-compose-cli.ts", "--action", "return-place", "--request", self.request("return-place", {
                "opened": str(opened), "copySha256": self.c["returning"]["copySha256"], "state": str(self.state), "keys": str(self.keys),
                "setup": str(self.root), "hostname": self.c["hostname"], "serverIpv4": self.c["serverIpv4"], "oldServer": typed,
                "migrationPlan": str(Path(self.done["tools"]) / "migration-plan.json"),
                **({"sourceHead": this_release} if this_release else {}),
                **({"hostnameMode": self.c["hostnameMode"], **self.primary_return()}
                   if "hostnameMode" in self.c else {}),
                **({"writer": writer} if writer else {}),
                **({"hnsHostname": self.c["hnsHostname"]} if "hnsHostname" in self.c else {})}), seconds=900 + 3 * size // SLOWEST_DISK)
        except Stop as stop:
            if stop.report.get("reason") == "community_return_chain_unreadable":
                raise Stop("return_chain_unreadable",
                           next="The site's chain provider did not answer for network 6343; nothing was placed and the opened copy was kept.")
            if stop.report.get("reason") in WRONG_SERVER:
                raise Stop(stop.report["reason"], next="Nothing was placed, and the opened copy was kept. " + WRONG_SERVER[stop.report["reason"]])
            raise
        require(isinstance(done, dict), "return_placement_unconfirmed")
        if "otherRelease" in done:
            raise Stop("return_other_release",
                       copyRelease=done["otherRelease"]["copy"] or done["otherRelease"].get("copyState") or "missing",
                       thisRelease=this_release or "unknown",
                       remedy="Nothing is in place yet. The opened copy, with every key of the community in the clear, is still on this server. "
                              "Delete it with the command in deleteCopy. Then send the copy to an empty server and run setup there with the "
                              "release that it came from. Upgrade when the community is back.",
                       deleteCopy=f"sudo rm -rf -- {shlex.quote(str(opened))}")
        if "primary" in done:
            identity = checked_primary(done, self.c)
            raise Stop("hns_primary_trust_unavailable", placed=False, **({"checkedPrimary": identity} if identity else {}),
                       next="Setup needs a release with the registrar key and an explicit primary choice. The opened copy was kept.")
        if "otherName" in done:
            raise Stop("return_other_name", old=done["otherName"], chosen=self.c["hnsHostname"],
                       next="The community had another Handshake name than the choices file says. Nothing is in place yet. "
                            "Remove hnsHostname from the choices file and run setup again. Setup takes the old name and its key from the copy.")
        if "releaseWarning" in done:
            warn = done["releaseWarning"]
            print(json.dumps({
                "warning": "return_release_unknown",
                "copyRelease": warn["copyRelease"],
                "thisRelease": warn["thisRelease"],
                **({k: warn[k] for k in ("copyReleaseSha256", "thisReleaseSha256") if k in warn}),
            }), flush=True)
        cleanup = {"directory": [original.st_dev, original.st_ino, original.st_uid], "size": size,
                   "changed": original.st_ctime_ns, "tag": os.urandom(16).hex()}
        return {**done, "chosen": self.c.get("hnsHostname"), "opened": dict(self.c["returning"]), "cleanup": cleanup}

    def placement(self, result):
        """Check both a fresh answer before saving it and a resumed step before deleting the copy."""
        require(isinstance(result, dict) and "primary" not in result
                and type(result.get("placed")) is int and result["placed"] > 0
                and isinstance(result.get("accounts"), dict) and isinstance(result.get("names"), dict),
                "return_placement_unconfirmed")
        hns = result["names"].get("hns") or {}
        require(("hostnameMode" in self.c) == ("primary" in hns), "hns_primary_selection_invalid")
        if "primary" in hns:
            require(hns["name"] == self.c["hostname"] and hns["primary"]["tls"]["hnsHostname"] == hns["name"]
                    and "redirect" not in hns, "return_placement_unconfirmed")
            if "placementDigest" in result:
                require(isinstance(result["placementDigest"], str) and re.fullmatch("[0-9a-f]{64}", result["placementDigest"]),
                        "return_placement_unconfirmed")
        return result

    def names_back(self):
        """Show what the lost site was called and what will be signed, and never drop a name in silence."""
        mirror, hns, ens = self.saved["review"].get("ensMirror", {}), self.brought("hns"), self.brought("ens")
        # An admission of the administrator's own can leave the name to the Wizard, which has it from the copy.
        now = {"hns": self.redirect()["tls"]["hnsHostname"] if self.redirect() else None,
               "ens": mirror.get("ens") or (ens and "admissionFile" in mirror and ens["ensName"]) or None}
        for kind, label, old in (("hns", "Handshake", hns and hns["name"]), ("ens", ".eth", ens and ens["ensName"])):
            require(not old or now[kind] == old, "return_name_missing", kind=kind, old=old, now=now[kind],
                    next=f"The community had the {label} name {old}, and the new site would not have it. Correct the choices file and run setup again.")
        require(not ens or now["ens"], "return_name_missing", kind="ens", old=None, now=None,
                next="The community had an .eth name, and the copy does not say which. Add ensName and ensKey to the choices file and run setup again.")
        said, warning = [], {}
        if hns:
            said.append(f"Point the A record of {hns['name']} at this server. " + (
                "The copy has no key that fits its certificate, so setup made a new one: publish the new TLSA record as well."
                if hns["newKey"] else "Its key is the old one, so leave the TLSA record as it is."))
        if "hostnameMode" in self.c:
            said.append("The site stays closed until the registrar approves the new server.")
        if now["ens"]:
            published = ens and ens.get("publishedRootCid")
            again = f"When the site runs, reconnect Filebase for {now['ens']}. "
            if not published and ens and ens.get("neverConfirmed") and ("ensKey" in ens or "ensKey" in self.c):
                warning = {"warning": "ens_first_page_not_confirmed"}
                said.append(f"No page of {now['ens']} was ever confirmed before the server was lost, though its storage key exists. "
                            "On this server the owner cannot publish a page with that key, so the name does not go on opening the community. "
                            "Do not approve before you have decided about that. A newer copy may have the confirmation: "
                            "place it on an empty server.")
            elif not published:
                said.append(again + "Check the name and storage key in the Wizard before the first publication.")
            elif published == mirror["rootCid"]:
                said.append(again + "If the signed page, original key and current target are verified and no write is pending, "
                            "the page is then renewed by itself.")
            elif "mirrors" in mirror and (published not in mirror["mirrors"] or mirror.get("returnedRootCid") != published):
                warning = {"warning": "ens_page_not_verified"}
                said.append(f"Setup could not verify the published page of {now['ens']}, and goes on without it. On this server that page is "
                            "not renewed and the owner cannot publish another one, so at most seven days after its last renewal the name "
                            "stops opening the community. Do not approve before you have decided about that. Another copy may still have the "
                            "proof: place it on an empty server.")
            else:
                said.append(again + "The owner publishes it once in the Wizard only if the same key still points to the old page, "
                            "both pages are verified and listed, and no earlier write is awaiting confirmation. "
                            "Otherwise check the copy and Filebase first." +
                            (" Until then, phones that open this name try the old server."
                             if ens.get("member") and ens["member"]["phone"]["ipv4"] != self.c["serverIpv4"] else ""))
        print(json.dumps({"status": "names_returned", **now, **warning, **({"hnsRecords": self.redirect()["records"]} if self.redirect() else {}),
                          **({"speechUnits": self.done["returned"]["speechUnits"]} if self.done["returned"].get("speechUnits") else {}),
                          "next": " ".join(said) or "The community had no Handshake or .eth name."}), flush=True)

    def remove_opened(self):
        """Only the placed directory may move out of the receiver's way. Never delete at the delivery path."""
        opened = self.opened_folder()
        result = self.done["returned"]
        placed, cleanup = result.get("opened"), result.get("cleanup")
        if opened is None and placed is None:
            return  # An older record without a directory can resume only after cleanup.
        require(placed == self.c["returning"], "choices_changed")
        if cleanup is None:
            require(opened is None, "community_return_other_copy")
            return
        tag = cleanup["tag"]
        require(isinstance(tag, str) and re.fullmatch("[0-9a-f]{32}", tag), "community_return_other_copy")
        source = Path(placed["directory"])
        pending = ".return-cleanup-" + tag
        try:
            parent = os.open(source.parent, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
        except FileNotFoundError:
            require(opened is None, "community_return_other_copy")
            return
        try:
            try:
                os.stat(pending, dir_fd=parent, follow_symlinks=False)
                require(opened is None, "community_return_other_copy")
            except FileNotFoundError:
                if opened is None:
                    return
            info = os.fstat(parent)
            require(source.parent.resolve() == source.parent and info.st_uid == os.geteuid()
                    and not info.st_mode & 0o022, "return_folder_unsafe")
            # A prior run may have stopped between replacing steps.json and
            # syncing its directory. Require this very record before deleting.
            self.sync_steps()
            require(json.loads((self.root / "steps.json").read_bytes()).get("returned") == result,
                    "return_placement_unconfirmed")
            if "hostnameMode" in self.c:
                # A saved step can predate this check. Let the restored original
                # decide whether a digest is required, even during partial cleanup.
                checked = self.node("web2-host-compose-cli.ts", "--action", "return-place", "--request", self.request("return-check", {
                    "migrationPlan": str(Path(self.done["tools"]) / "migration-plan.json"),
                    "checkPlacement": True, "state": str(self.state), "keys": str(self.keys), "setup": str(self.root),
                    **({"serviceHash": self.done["playback_pair"]["serviceHash"]} if "playback_pair" in self.done else {}),
                    "serverIpv4": self.c["serverIpv4"], "copySha256": placed["copySha256"], **self.primary_return()}),
                    seconds=900 + cleanup.get("size", 0) // SLOWEST_DISK)
                require(checked == {"placementDigest": result.get("placementDigest")}, "return_placement_unconfirmed")
            if opened is not None:
                self.check_cleanup(parent, source.name, cleanup, placed["copySha256"], moving=True)
                os.rename(source.name, pending, src_dir_fd=parent, dst_dir_fd=parent)
            # A second delivery during the pause leaves both trees for the operator.
            require(self.opened_folder() is None, "community_return_other_copy")
            self.check_cleanup(parent, pending, cleanup, placed["copySha256"], moving=False)
            shutil.rmtree(pending, dir_fd=parent)
        except OSError as error:
            if error.errno == errno.ENOTSUP:
                raise Stop("return_cleanup_unavailable", next="Cleanup needs a filesystem with user extended attributes.")
            raise Stop("community_return_other_copy")
        finally:
            os.close(parent)

    def check_cleanup(self, parent, name, cleanup, digest, moving):
        folder = os.open(name, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=parent)
        try:
            info = os.fstat(folder)
            require([info.st_dev, info.st_ino, info.st_uid] == cleanup["directory"]
                    and info.st_uid in (ID, os.geteuid()) and not info.st_mode & 0o077, "community_return_other_copy")
            try:
                fd = os.open("copy-sha256", os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=folder)
            except FileNotFoundError:
                require(not moving, "community_return_other_copy")
            else:
                with open(fd, "rb") as marker:
                    file = os.fstat(fd)
                    require(stat.S_ISREG(file.st_mode) and file.st_nlink == 1, "community_return_other_copy")
                    require(marker.read(66) in (digest.encode(), digest.encode() + b"\n"), "community_return_other_copy")
            # The tag survives unlinking every child, but not removal and reuse of the inode.
            # A stop after tagging and before rename changes ctime, so verify the tag on either path.
            tag = cleanup["tag"].encode()
            if moving and info.st_ctime_ns == cleanup["changed"]:
                os.setxattr(folder, CLEANUP_TAG, tag)
            require(os.getxattr(folder, CLEANUP_TAG) == tag, "community_return_other_copy")
        finally:
            os.close(folder)

    def permit_return(self):
        return self.node("web2-host-compose-cli.ts", "--action", "return-permit", "--request", self.request("return-permit", {
            "state": str(self.state), "plans": self.done["verify"]["plans"], "issuerDir": str(self.keys / "issuer"),
            "provision": str(self.host / "provision.json"),
            **({"copySha256": self.c["returning"]["copySha256"],
                "placementDigest": self.done["returned"].get("placementDigest")}
               if "hostnameMode" in self.c else {})}), installed=True)

    def issuer(self):
        directory = self.keys / "issuer"
        if not directory.exists():
            self.node("web2-host-issuer-cli.ts", "--action", "init", "--issuer-dir", directory, "--key-id", self.id[:64],
                      "--exclude-root", self.state, "--exclude-root", self.release, "--exclude-root", self.keys / "agent")
        return self.node("web2-host-issuer-cli.ts", "--action", "public", "--issuer-dir", directory)

    def services(self):
        raw = Path(self.c["services"]["file"])
        try:
            data = raw.read_bytes()
        except OSError:
            raise Stop("services_unreadable")
        require(hashlib.sha256(data).hexdigest() == self.c["services"]["sha256"], "services_digest_mismatch")
        return data

    def playback_pair(self):
        """The local writer makes and reserves both rights. `compose` binds them."""
        admission = getattr(self.h, "playback_admission", self)
        try:
            pair = admission.reserve(self.c["hostname"], self.c["serverIpv4"])
        except (OSError, ValueError):
            raise Stop("hns_primary_live_refused") from None
        if "playback_pair" not in self.done:
            require(not os.path.lexists(self.root / "public/identities.json"), "live_writer_admission_changed")
            self.save("playback_pair", pair)
        require(self.done["playback_pair"] == pair, "live_writer_admission_changed")
        # Sync the journal rename before identities exist, including on a retry.
        directory = os.open(self.root, os.O_DIRECTORY | os.O_RDONLY)
        try:
            os.fsync(directory)
        finally:
            os.close(directory)
        return pair

    def identities(self):
        key = {k: self.c[k] for k in ("communityKey",) if k in self.c}
        row = {"record": str(self.root / "public"), "inputs": str(self.state / "inputs"), "roles": str(self.keys / "roles"),
               "hostname": self.c["hostname"], **key}
        if "hostnameMode" in self.c and "live" in self.c["features"]:
            require(not any(os.path.lexists(self.h.writer_etc / name) for name in ("sites.json", "public.json")),
                    "live_writer_admission_changed")
            require(not self.done.keys() & {"measure", "install", "playback_intent", "playback", "attempts",
                                            "prepare", "review", "signed", "temporary_agent", "provisioned"},
                    "live_writer_admission_changed")
            row["serviceHash"] = self.playback_pair()["serviceHash"]
        if self.c["drawingSender"]:
            row["drawing"] = {"directory": str(self.keys / "drawing"), "stateRoots": [str(self.state), str(self.release)]}
        if ("hnsHostname" in self.c or "hostnameMode" in self.c) and not self.brought("hns"):
            row["redirect"] = {"directory": str(self.keys / "redirect"), "hnsHostname": self.c.get("hnsHostname", self.c["hostname"]),
                               "serverIpv4": self.c["serverIpv4"]}
        return self.node("web2-host-compose-cli.ts", "--action", "identities", "--request", self.request("identities", row))

    def measure(self):
        label = "io.pirate.installation=" + self.id
        status, text = self.docker("network", "inspect", self.name, allow=(0, 1))
        if status:
            self.docker("network", "create", "--driver", "bridge", "--label", label, self.name)
            text = self.docker("network", "inspect", self.name)[1]
        network, = json.loads(text)
        require(network["Driver"] == "bridge" and (network["Labels"] or {}).get("io.pirate.installation") == self.id, "docker_network_conflict")
        def inspect():
            code, body = self.docker("inspect", "--type", "container", self.name, allow=(0, 1))
            if code:
                return None
            row, = json.loads(body)
            # Remove only the measurement container, which has never started.
            require(row["Config"]["Labels"].get("io.pirate.installation") == self.id and row["State"]["Status"] == "created",
                    "docker_container_conflict")
            return row
        stale = inspect()
        if stale:
            self.docker("container", "rm", stale["Id"])
        node = str(self.release / "toolchain/node")
        self.docker("container", "create", "--pull=never", "--name", self.name, "--hostname", self.name, "--read-only",
                    "--cap-drop=ALL", "--security-opt=no-new-privileges", "--restart=no", "--user", f"{ID}:{ID}",
                    "--network", network["Id"], "--label", label, "--label", "io.pirate.resource=application",
                    "--publish", f"127.0.0.1:{self.c['ports']['upstream']}:8443", "--entrypoint", node, self.done["image"]["id"],
                    str(self.release / "full-launch.mjs"), str(self.state / "plans/web2-launch.json"))
        row = inspect()
        self.docker("container", "rm", row["Id"])
        return {"network": network["Id"], "config": row["Config"]}

    def facts(self):
        facts = {
            "schema": "pirate.web2-host-facts/1", "installationId": self.id, "hostname": self.c["hostname"],
            "serverIpv4": self.c["serverIpv4"], "serviceUser": self.c["serviceUser"], "features": self.c["features"],
            "paths": {"state": str(self.state), "plans": self.done["verify"]["plans"], "keys": str(self.keys),
                      "runtime": str(self.run_dir), "issuer": str(self.keys / "issuer"), "signed": str(self.keys / "signed"),
                      "systemd": str(self.h.system), "canonicalCa": str(self.state / "inputs/ingress-ca.pem"), "caddy": self.done["caddy"],
                      "docker": self.h.docker, "dockerSocket": self.h.socket, "tools": self.done["tools"]},
            "ports": self.c["ports"], "units": self.units, "containerName": self.name, "network": self.done["measure"]["network"],
            "daemonId": self.done["engine"]["daemonId"], "containerConfig": self.done["measure"]["config"],
        }
        if self.c["drawingSender"]:
            facts["drawing"] = self.done["identities"]["drawing"]
        if "ensMirrorAdmissionFile" in self.c:
            facts["ensMirrorAdmissionFile"] = self.c["ensMirrorAdmissionFile"]
        if "reportUrl" in self.c:
            facts["reportUrl"] = self.c["reportUrl"]
        if "hostnameMode" in self.c:
            facts["primary"] = self.redirect()["tls"]
        elif self.redirect():
            facts["redirect"] = self.redirect()["tls"]
        if "returning" in self.c:
            facts["returning"] = True
        if self.done.get("returned", {}).get("speechUnits"):
            facts["speechUnits"] = self.done["returned"]["speechUnits"]
        if self.done.get("returned", {}).get("learning"):
            facts["learning"] = self.done["returned"]["learning"]
        return facts

    def layout(self):
        # The receiver reads only paths, image, mounts and ports. All are known
        # now, so the release is installed before the services are ready.
        output = self.root / "public" / "layout.json"
        output.unlink(missing_ok=True)
        saved = self.node("web2-host-compose-cli.ts", "--action", "layout", "--request", self.request("layout", {
            "facts": self.facts(), "bootstrap": str(self.inbox / "bootstrap-body.json"), "output": str(output)}))
        # An interrupted import never leaves the final name, so check it instead.
        return self.receive("check" if os.path.lexists(self.release) else "import", output, saved["sha256"])

    def receive(self, action, provision, pin):
        image = self.done["image"]
        receipt = json.loads(self.receiver(action, provision, pin, image["inspect"], image["sha256"])[1])
        if "ociBindingFile" in receipt:
            self.node("docker-image-identity.ts", "--action", "verify-binding", "--resource-dir", self.state / "resources",
                      "--config-digest", self.done["verify"]["imageId"], installed=True)
        return receipt

    def ens(self):
        """Recheck the name until preparation. A member page already admitted
        for this installation can only be verified and reused."""
        chosen = self.ens_choice()
        if chosen is None:
            require(not {"member", "member_input"} & self.done.keys(), "inputs_changed_after_prepare")
            require("prepare" not in self.done or "ens" not in self.done, "inputs_changed_after_prepare")
            if self.done.pop("ens", None):
                self.write(self.root / "steps.json", json.dumps(self.done))
            return
        if "prepare" in self.done:
            require(self.done.get("ens", {}).get("chosen") == chosen, "inputs_changed_after_prepare")
            return
        previous = self.done.get("ens") if "member" in self.done else None
        restore = ("Keep the original ENS choices. Run setup again only after the name owner has "
                   "verified or restored the original ENS pointer.")
        if previous is not None:
            require(previous["chosen"] == chosen, "host_setup_ens_member_changed", next=restore)
        print(json.dumps({"step": "ens"}), flush=True)
        request = {
            "installationId": self.id, "hostname": self.c["hostname"], **chosen, "identities": str(self.root / "public/identities.json"),
            "release": str(self.release), "bootstrap": str(self.inbox / "bootstrap-body.json"), "issuerDir": str(self.keys / "issuer"),
            "directory": str(self.directory(self.keys / "ens"))}
        phones = (self.brought("ens") or {}).get("member")
        if phones:  # The page keeps its key and moves to this server.
            request["next"] = {"previous": phones, "returned": {"state": str(self.state), "serverIpv4": self.c["serverIpv4"]}}
        if "hostnameMode" in chosen:
            # Verify before pinning, then bind every retry before archive publication.
            request["selection"] = {"state": str(self.state), "serverIpv4": self.c["serverIpv4"],
                                    "issuer": self.done["issuer"], "identities": self.done["identities"]["identities"]}

            def validate_member():
                return self.node("web2-host-compose-cli.ts", "--action", "validate-member",
                                 "--request", self.request("ens", request), installed=True)

            cached = "member" in self.done
            if not cached:
                self.member_review(request)
            elif "member_input" in self.done:
                require(self.done["member_input"].get("approved") == self.done["member"]["digest"],
                        "host_setup_ens_member_changed")
            try:
                member = self.step("member", validate_member)
            except Stop as stop:
                if stop.report.get("reason", str(stop)) == "host_setup_ens_member_required":
                    held = self.done.get("member_input")
                    stop.report["next"] = ("Run setup with --names for the owner to review member addresses."
                                           if held is None or "proposal" in held else
                                           "Recover the original approved member record. Setup cannot replace it.")
                raise
            request["selection"]["digest"] = member["digest"]
            if previous is not None:
                request["existingAdmission"] = previous["admissionFile"]
            else:
                # An interruption can leave the signed file ahead of the journal.
                # This path only restricts issuance. The service verifies the file.
                for folder in (self.keys / "ens").iterdir():
                    if not re.fullmatch("[0-9a-f]{16}", folder.name):
                        continue
                    require(stat.S_ISDIR(folder.lstat().st_mode), "host_setup_ens_admission_changed")
                    require("existingAdmission" not in request and "issuing" in member, "host_setup_ens_admission_changed")
                    request["existingAdmission"] = str(folder / "admission.json")
                if "existingAdmission" not in request:
                    # Reserve one issuing call durably. Losing the entire folder
                    # after that call is not permission to start another one.
                    require("issuing" not in member, "host_setup_ens_admission_changed")
                    if cached:
                        # The step pinned the selection, but a lookup refusal can
                        # leave new key or RPC choices to check against that digest.
                        require(validate_member()["digest"] == member["digest"], "host_setup_ens_member_changed")
                    self.save("member", {**member, "issuing": chosen})
        made = self.node("web2-host-compose-cli.ts", "--action", "ens", "--request", self.request("ens", request), installed=True)
        if ("selection" in request and "existingAdmission" not in request
                and made["state"] in ("rpc_unavailable", "key_not_named", "key_differs")):
            # These lookup results precede packing, so a first key can still be named.
            self.save("member", member)
        require(made["state"] != "pointer_changed", "host_setup_ens_member_changed", next=restore)
        if made["state"] == "rpc_unavailable":
            if "member" in self.done:
                advice = "Keep the member name and run setup again when the lookup is available."
            elif self.brought("ens"):
                advice = "Run setup again, or add ensName with another address in ensRpcUrl to the choices file."
            else:
                advice = "Run setup again, or remove ensName from the choices file."
            raise Stop("ens_name_unread", ensName=made["ensName"], reason=made["reason"], next=advice)
        if made["state"] != "ready":
            if "existingAdmission" in request:
                advice = restore
            elif "member" in self.done:
                advice = "Keep the member name. Verify the current IPNS key and supply it as ensKey in the choices file."
            elif self.brought("ens"):
                advice = ("This name uses an IPNS key that the copy does not name. Add ensName, and that key as ensKey, to the choices file. "
                          f"A key that setup and the Wizard made has the label pirate-{self.id}.")
            else:
                advice = "This name already uses an IPNS key. Name that key as ensKey in the choices file, or remove ensName."
            raise Stop("ens_" + made["state"], ensName=made["ensName"], ipns=made["ipns"], next=advice)
        if "selection" in request:
            require(self.done["member"].get("issuing") == chosen, "host_setup_ens_member_changed", next=restore)
        if previous is not None:
            require(previous["content"] == made["content"], "host_setup_ens_member_changed", next=restore)
            require(previous["rootCid"] == made["rootCid"] and previous["admissionFile"] == made["admissionFile"],
                    "host_setup_ens_member_changed")
        self.save("ens", {"chosen": chosen, **made})

    def admission_file(self):
        return self.c.get("ensMirrorAdmissionFile") or self.done.get("ens", {}).get("admissionFile")

    def admission(self):
        """The digest of the exact ENS admission file. The host signs it and the
        reviewer approves it, so another file with a valid signature is refused."""
        if "provisioned" in self.done:
            # A later fault in the file switches off the mirror, never this program.
            saved = json.loads((Path(self.done["prepare"]["host"]) / "provision.json").read_bytes())
            return saved["bindingPolicyBody"]["ensMirrorAdmissionSha256"]
        try:
            fd = os.open(self.admission_file(), os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK | os.O_CLOEXEC)
        except FileNotFoundError:
            raise Stop("host_setup_ens_mirror_admission_missing")
        except OSError:
            raise Stop("host_setup_ens_mirror_admission_unreadable")
        with open(fd, "rb") as f:
            require(stat.S_ISREG(os.fstat(fd).st_mode), "host_setup_ens_mirror_admission_unreadable")
            data = f.read(ADMISSION_LIMIT + 1)
        require(len(data) <= ADMISSION_LIMIT, "host_setup_ens_mirror_admission_unreadable")
        return hashlib.sha256(data).hexdigest()

    def private_writer(self, public):
        etc = self.h.writer_etc
        made = self.done["identities"]["identities"]
        try:
            site, = json.loads((etc / "sites.json").read_bytes())
            proxy = json.loads((etc / "public.json").read_bytes())
            probe = {k: self.done["playback_pair"][k] for k in ("probeReference", "probeSha256")}
            require(not os.path.lexists(self.state / "inputs/swarm-auth.txt"), "private_live_direct_token")
            writer = {"serviceIP": self.c["serverIpv4"], "serviceHash": made["swarmTokenSha256"],
                      "playbackHash": site["playbackHash"], "feedOwner": made["addresses"]["live-feed"]}
            expected = dict(writer, feedOwner=writer["feedOwner"].removeprefix("0x"), id=self.id[:54].rstrip("-"),
                            allowedOrigins=["https://" + self.c["hostname"]])
            require(site == expected and proxy["sites"] == [expected]
                    and public["swarmNodeUrl"] == "https://" + proxy["writerHost"]
                    and public["swarmGatewayUrl"] == "https://" + proxy["gatewayHost"], "live_writer_admission_changed")
            return {"writerHost": proxy["writerHost"], "gatewayHost": proxy["gatewayHost"],
                    "paidOwner": public["paidOwner"], "privateWriter": {**writer, **probe}}
        except (OSError, ValueError, KeyError, TypeError):
            raise Stop("hns_primary_live_refused", next="The writer on this server does not hold the two rights of this site.") from None

    def compose(self):
        facts = self.facts()
        if self.admission_file():
            facts["ensMirrorAdmissionFile"] = self.admission_file()
            facts["ensMirrorAdmissionSha256"] = self.admission()
        if "ens" in self.done:
            facts["ensMirrorRootCid"] = self.done["ens"]["rootCid"]
        if "member" in self.done:
            facts["memberSha256"] = self.done["member"]["digest"]
        elif "memberSha256" in self.done.get("ens", {}):
            facts["memberSha256"] = self.done["ens"]["memberSha256"]
        if "shared" in self.c and isinstance(self.done.get("credential"), dict) and "sha256" in self.done["credential"]:
            facts["serviceCredentialSha256"] = self.done["credential"]["sha256"]
        services, text = self.root / "requests" / "services.json", self.services()
        # The file can have been named, or changed, after the copy was put in place.
        if "returning" in self.c:
            moved = self.same_services(self.state / "returned", next="The services file is not the one of the lost site. "
                                       "Name the lost site's own services.json in the choices file and run setup again.")
            if moved is None and "prepare" not in self.done:
                print(json.dumps({"warning": "return_services_not_compared",
                                  "next": "The copy does not hold the services file of the lost site. Compare yours with the one that you kept."}), flush=True)
            elif moved and "prepare" not in self.done:
                print(json.dumps({"warning": "return_services_values_changed", "differs": moved,
                                  "next": "The fields in differs are not as they were on the lost site. Setup goes on with the new values. "
                                          "Do not approve if you did not mean to change them."}), flush=True)
        if "primary" in facts and "live" in facts["features"]:
            # Never send the legacy --site request: it has no place for the playback right.
            require(self.writer_here(text), "hns_primary_live_refused",
                    next="A Handshake primary needs a local writer with a private playback connection.")
            admission = getattr(self.h, "playback_admission", self)
            require("playback_pair" in self.done, "hns_primary_live_refused")
            public = self.writer_ready(reviewed="prepare" in self.done)
            made = self.done["identities"]["identities"]
            try:
                expected = admission.bind(self.c["hostname"], self.c["serverIpv4"], self.done["playback_pair"],
                                          made["swarmTokenSha256"], made["addresses"]["live-feed"])
            except (OSError, KeyError, TypeError, ValueError):
                raise Stop("hns_primary_live_refused") from None
            facts["playback"] = self.private_writer(public)
            require(facts["playback"] == expected, "live_writer_admission_changed")
        else:
            writer = self.writer(text)
            if writer:
                facts["writer"] = writer
        pin = self.c["services"]["sha256"]
        name = hashlib.sha256((json.dumps(facts, sort_keys=True) + pin).encode()).hexdigest()[:16]
        output = self.root / "public" / ("host-" + name)
        prior = self.done.get("prepare")
        require(prior is None or prior["host"] == str(output), "inputs_changed_after_prepare")
        private = "playback" in facts
        pinned = self.done.get("playback")
        require(pinned is None or private and pinned["host"] == str(output), "inputs_changed_after_prepare")
        request = {
            "facts": facts, "services": str(services), "servicesSha256": pin, "identities": str(self.root / "public/identities.json"),
            "issuer": self.done["issuer"], "bootstrap": str(self.inbox / "bootstrap-body.json"), "output": str(output),
            # The reviewer approved one set of files. A later run only checks it.
            **({"approved": True} if "provisioned" in self.done else {})}
        if "shared" in self.c and "signed" not in self.done:
            request.update(shared=True, selectedIdentities=self.done["identities"]["identities"])
        if private:
            selected = self.done["identities"]["identities"]
            request.update(playbackSetup="resume" if pinned or prior else "first", selectedIdentities=selected)
            data = json.dumps([self.fixed, facts, self.done["issuer"], self.done["identities"]], sort_keys=True)
            intent = {"host": str(output), "servicesSha256": pin, "digest": hashlib.sha256(data.encode()).hexdigest()}
            require(self.done.get("playback_intent", intent) == intent, "inputs_changed_after_prepare")
        self.write(services, text, owned=True)
        if private and "playback_intent" not in self.done:
            # A rejected selection can be corrected until publication becomes possible.
            checked = self.node("web2-host-compose-cli.ts", "--action", "validate-playback", "--request",
                                self.request("compose", request))
            require(checked == {"identities": selected, "servicesSha256": pin}, "private_live_preparation_changed")
            self.save("playback_intent", intent)
        saved = self.node("web2-host-compose-cli.ts", "--action", "compose", "--request", self.request("compose", request))
        if private:
            # A receipt belongs to the service account. Keep an independent
            # digest in the setup journal before recognition or host review.
            reason = "private_live_preparation_changed"
            require(pinned or not any(k in self.done for k in ("attempts", "prepare", "review", "signed", "provisioned")), reason)
            files, review = saved["files"], saved["review"]
            require(review.get("servicesSha256") == pin and review.get("communityId") == selected["communityId"]
                    and review.get("addresses") == selected["addresses"], reason)
            for name, field in (("provision.json", "provisionSha256"), ("private-live.json", "playbackSha256"),
                                ("private-live-units.json", "playbackUnitsSha256"),
                                ("private-author.json", "authorSha256"), ("private-author-units.json", "authorUnitsSha256")):
                require(files.get(name) and files[name] == review.get(field), reason)
            data = json.dumps([facts, pin, self.done["issuer"], self.done["identities"], saved], sort_keys=True)
            expected = {"host": str(output), "digest": hashlib.sha256(data.encode()).hexdigest(),
                        "files": {name: pin for name, pin in files.items() if name.startswith("private-")}}
            require(self.step("playback", lambda: expected) == expected, reason)
            if "attempts" in self.done or prior:
                require(type(self.done.get("attempts")) is int and self.done["attempts"] == 1
                        and self.done.get("recognition", {}).get("checkedSha256") == files["provision.json"], reason)
            require(prior or not any(k in self.done for k in ("review", "signed", "temporary_agent", "provisioned")), reason)
            require("signed" not in self.done or "review" in self.done, reason)
            require("signed" in self.done or not any(k in self.done for k in ("temporary_agent", "provisioned")), reason)
        self.host = output
        return saved

    def check(self):
        # The final file, not the early layout, is what the reviewer approves.
        self.receive("check", self.host / "provision.json", self.saved["files"]["provision.json"])
