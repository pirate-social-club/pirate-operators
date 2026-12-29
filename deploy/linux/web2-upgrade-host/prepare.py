"""Everything before the owner's approval. Nothing here stops the site or changes
one of its units."""
import json
import os
from pathlib import Path
import re
import stat
import time

from base import (
    IMAGE, HEX, KEYS, SETUP, SRV, Stop, canonical_digest, digest, give, plain_path, require, require_space, same, say, utc,
)
from host import PAGE, WRITER_FILES, clear_live_exception

WEEK = 7 * 24 * 3600 * 1000  # An approval is for this week, not for any later time.


class Copy:
    """The release on this server, beside the running one."""

    def __init__(self, h, folder):
        self.h, self.w, self.folder = h, h.work, folder

    def release(self):
        """What the shipment says about itself. `community-upgrade` has checked that
        only root can change these files."""
        def pinned(name, pin):
            data = (self.folder / name).read_bytes()
            require(digest(data) == pin, "release_file_changed", file=name)
            return json.loads(data)
        files = pinned("shipment.json", self.h.release)["files"]
        manifest = pinned("release-build-manifest.json", files["release-build-manifest.json"]["sha256"])
        body = pinned("bootstrap-body.json", files["bootstrap-body.json"]["sha256"])
        oci = manifest["oci"]
        writer = {name: body["files"]["source/deploy/bee-writer/" + name] for name in WRITER_FILES
                  if "source/deploy/bee-writer/" + name in body["files"]}
        found = {"files": {**files, "shipment.json": {"sha256": self.h.release, "size": 0}}, "root": oci["installedReleasePath"],
                 "imageId": oci["imageId"], "planDirectory": oci["planDirectory"], "sourceHead": manifest["sourceHead"],
                 "installedFiles": len(body["files"]), "writerFiles": writer}
        require(plain_path(found["root"]) and plain_path(found["planDirectory"]) and IMAGE.fullmatch(found["imageId"])
                and all(HEX.fullmatch(row["sha256"]) and type(row["size"]) is int for row in found["files"].values())
                and all(HEX.fullmatch(pin) for pin in writer.values()), "release_unexpected")
        require("source/deploy/linux/" + PAGE in body["files"], "release_has_no_approval_page")
        return found

    def pin(self, name):
        return self.h.done["release"]["files"][name]["sha256"]

    def receive(self):
        for name in self.h.done["release"]["files"]:
            self.h.put_file(self.w / "inbox" / name, self.folder / name, self.pin(name))
        return True

    def check_space(self):
        """Room for the copies, the image and the release folder that are still to
        be made. The running site writes to the same disks."""
        release, done = self.h.done["release"], self.h.done
        size = {name: row["size"] for name, row in release["files"].items()}
        needs = [] if "receive" in done else [(SETUP / self.h.id, sum(size.values()))]
        if "image" not in done:
            try:
                *others, last = self.h.docker_folders()
            except (Stop, OSError, ValueError, KeyError, TypeError, AttributeError) as error:
                raise Stop("disk_space_unknown", cause=getattr(error, "reason", type(error).__name__),
                           next="Docker does not say where it keeps images. Nothing was stopped or changed.") from None
            needs += [*((p, 0) for p in others), (last, 4 * size["image.tar"])]
        if "place" not in done:
            # The files of the archive, each rounded up to a block.
            needs.append((release["root"], size["release-primary.tar"] + 4096 * release["installedFiles"]))
        if needs:
            require_space(needs)

    def room(self, check):
        """Old versions go early only if the new one has no room beside them."""
        try:
            check()
        except Stop as short:
            from clean import clean
            if short.reason != "disk_space_insufficient" or not clean(self.h, self.folder):
                raise
            check()

    def child(self, action, feed=b""):
        """The service account reads and unpacks the shipment. Root takes what it
        answers only if the manifest that root has read says the same."""
        pins = [self.pin(name) for name in ("shipment.json", "web2-release-shipment-cli.py")]
        found = json.loads(self.h.as_service([action, self.w / "inbox", *pins], feed, seconds=None))
        release, derived = self.h.done["release"], found.get("derivedManifest")
        require(found == {**{k: release[k] for k in ("root", "imageId", "planDirectory", "sourceHead")}, "derivedManifest": derived}
                and (derived is None or IMAGE.fullmatch(derived)), "shipment_answer_unexpected")
        return found

    def image(self):
        info = json.loads(self.h.docker("info", "--format", "{{json .}}").stdout)
        containerd = ["driver-type", "io.containerd.snapshotter.v1"] in (info["DriverStatus"] or [])
        shipped = self.h.done["verify"]
        ref = shipped["derivedManifest"] if containerd else shipped["imageId"]
        require(ref, "docker_image_store_unsupported")
        if self.h.docker("image", "inspect", ref, check=False).returncode:
            self.h.docker("image", "load", "--input", self.folder / "image.tar")
        row, = json.loads(self.h.docker("image", "inspect", ref).stdout)
        require(row["Id"] == ref, "image_differs")  # As web2-release-shipment-cli.py does.
        view = {"Id": row["Id"], "Os": row["Os"], "Architecture": row["Architecture"], "User": row["Config"]["User"],
                "Entrypoint": row["Config"]["Entrypoint"], "Cmd": row["Config"]["Cmd"]}
        if containerd:
            view.update(Driver=info["Driver"], DriverStatus=info["DriverStatus"],
                        Descriptor={k: row["Descriptor"][k] for k in ("mediaType", "digest", "size")},
                        RootFS={k: row["RootFS"][k] for k in ("Type", "Layers")})
        return {"daemonImage": row["Id"], "containerd": containerd, "view": view}

    def parent(self):
        """Root makes the folder that will hold the release. The service account
        cannot create anything in /srv."""
        folder = Path(self.h.done["verify"]["root"]).parent
        require(os.path.normpath(folder) == str(folder) and SRV in folder.parent.parents, "release_folder_unexpected", path=str(folder))
        for path in reversed([p for p in folder.parents if p == SRV or SRV in p.parents]):
            if not os.path.lexists(path):
                path.mkdir(mode=0o755)
                path.chmod(0o755)
            info = path.lstat()
            require(stat.S_ISDIR(info.st_mode) and path.resolve() == path and info.st_uid == os.geteuid() and not info.st_mode & 0o022,
                    "directory_unsafe", path=str(path))
        give(folder)
        return str(folder)

    def bind(self):
        if not self.h.done["image"]["containerd"]:
            return {"needed": False}
        image, tar = self.h.done["verify"]["imageId"], self.w / "inbox/image.tar"
        common = ("--config-digest", image, "--resource-dir", self.h.facts["resourceDirectory"])
        pin = self.pin("image.tar")
        self.h.release_tool("docker-image-identity.ts", "--action", "bind-tar", "--tar", tar, "--tar-sha256", pin, *common)
        return json.loads(self.h.release_tool("docker-image-identity.ts", "--action", "verify-binding", *common).stdout)

    def measure(self):
        """Create, read and remove a container that never starts. The upgrade
        repeats this against the signed digest before it stops anything."""
        rows, root = [], self.h.done["place"]["root"]
        for spec in self.h.facts["containers"]:
            name = f"pirate-web2-{self.h.id}-gen-{self.h.facts['nextGeneration']}"[:80]
            name += "" if len(self.h.facts["containers"]) == 1 else "-" + spec["key"][:15]
            argv = [root + a[len(self.h.facts["priorRoot"]):] if a.startswith(self.h.facts["priorRoot"] + "/") else a for a in spec["argv"]]
            probe = name + "-measure"
            old = self.h.docker("inspect", "--type", "container", probe, check=False)
            if old.returncode == 0:
                row, = json.loads(old.stdout)
                require(row["State"]["Status"] == "created" and row["Config"]["Labels"].get("io.pirate.installation") == self.h.id,
                        "docker_container_conflict", name=probe)
                self.h.docker("container", "rm", row["Id"])
            made = self.h.docker(
                "container", "create", "--pull=never", "--name", probe, "--hostname", name, "--read-only", "--cap-drop=ALL",
                "--security-opt=no-new-privileges", "--restart=no", "--user", spec["user"], "--network", spec["network"],
                "--label", "io.pirate.installation=" + self.h.id, "--label", "io.pirate.resource=" + spec["key"],
                *(x for p in spec["ports"] for x in ("--publish", f"{p['ip']}:{p['host']}:{p['container']}")),
                "--entrypoint", argv[0], self.h.done["image"]["daemonImage"], *argv[1:]).stdout.decode().strip()
            try:
                row, = json.loads(self.h.docker("inspect", "--type", "container", made).stdout)
            finally:
                self.h.docker("container", "rm", made)
            require(row["Config"]["Image"] == self.h.done["image"]["daemonImage"], "measured_image_changed")
            rows.append({"key": spec["key"], "name": name, "config": {**row["Config"], "Image": self.h.done["verify"]["imageId"]}})
        found = self.h.helper("container-digests", containers=rows)
        require(found == [{"key": r["key"], "name": r["name"], "configurationDigest": canonical_digest(r["config"])} for r in rows],
                "measured_digest_differs")
        return found

    def service_file(self):
        unit = f"pirate-web2-{self.h.id}.service"
        _, root, config = installed(self.h, unit, "web2-service-boot.ts")
        require(self.h.active(unit) or self.h.after_upgrade(root), "web_service_not_running",
                unit=unit,
                next=(f"Start the site first with: sudo systemctl start {unit}, then repeat this command. "
                      f"If it does not start, read: journalctl -n 100 -u {unit} and check the clock, disk space, and ports 80 and 443; "
                      "if the first installation itself cannot run, return the site on a fresh server from an encrypted backup."))
        return config

    def look(self):
        """Prepare again if the site or the time has moved on since the last run."""
        h = self.h
        h.check_takeover_current()
        now = h.installed_facts(self.service_file())
        if not same(h.done.get("facts"), now):
            if "facts" in h.done:
                h.drop("facts")
            h.save("facts", now)
        elif "candidate" in h.done and h.approval_expired():
            h.drop("candidate")
            h.save("attempt", h.attempt())
            say(status="last_moment_to_begin_passed", attempt=h.attempt())
        if "candidate" in h.done and (getattr(h, "give_up_live", None) or "giveUpLive" in h.done["candidate"]):
            clear_live_exception(h, clear_prior_down=True, drop_candidate=True)
        h.facts, h.home = now, now["stateRoot"]
        h.clear_copies()  # Now the maintenance folder is known, also to the first run of a release.
        release = h.done["release"]
        require(release["root"] != now["priorRoot"], "release_already_installed", next="Nothing to do. The site runs this release.")
        require(release["planDirectory"] == now["bindingDirectory"], "release_plan_directory_changed",
                installed=now["bindingDirectory"], release=release["planDirectory"])
        h.check_docker()  # Before anyone is asked to sign. Switch checks again.
        h.check_writer(self.folder)  # Before anyone is asked to sign. Switch checks again.
        self.room(h.check_space)  # The next two copy the database.
        h.check_live()
        h.check_rewards()

    def window(self):
        """The new version is valid as long as the installed one. Kept for every
        attempt, because the host key signs it once."""
        now = time.time() * 1000
        return {"issuedAt": int(now // 1000) * 1000, "expiresAt": max(self.h.facts["priorExpiresAt"], self.h.facts["priorAdmissionExpiresAt"])}

    def speech_units(self, asked):
        """A repeat does not name them again. first() keeps them, once they are checked."""
        h = self.h
        units = {**(h.done.get("speechUnits") or {}), **(asked or {})}
        if "candidate" in h.done and h.done["candidate"].get("speechUnits", {}) != units:
            h.drop("candidate")
            h.save("attempt", h.attempt())
        return units

    def candidate(self, names, units=None):
        h, now = self.h, int(time.time() * 1000)
        latest = min(h.facts["priorExpiresAt"], h.done["window"]["expiresAt"])
        require(now < latest, "installed_window_ended", ended=utc(latest),
                next="The signed window of the installed version has ended. This command cannot renew it. The site was not stopped.")
        # A release that went back leaves its signed records, and the issuer refuses
        # any other plan beside them. So each release has its folder, each window,
        # and names, speech units, or a fresh Live give-up attempt that changed.
        give_up_record = None
        if getattr(h, "give_up_live", None):
            payload = getattr(h, "live_give_up", None)
            require(isinstance(payload, dict) and payload.get("id") == h.give_up_live, "owner_approval_needed_again")
            give_up_record = {**payload, "approvalNonce": os.urandom(32).hex()}
        choices = {**names, **({"speechUnits": units} if units else {}),
                   **({"giveUpLive": give_up_record} if give_up_record else {})}
        keys = KEYS / h.id / (f"gen-{h.facts['nextGeneration']}-{h.release[:16]}-{h.done['window']['issuedAt'] // 1000}"
                              + (f"-{canonical_digest(choices)[:8]}" if choices else ""))
        return {"value": {
            "installedReleaseRoot": h.done["place"]["root"], "imageId": h.done["verify"]["imageId"],
            "successorContainers": h.done["measure"], **h.done["window"],
            **({"expectedTelegram": h.facts["telegram"]} if h.facts["telegram"] else {}),
            **self.named(names),
            **(units or {}),
            **({"giveUpLive": give_up_record} if give_up_record else {}),
            "signingAdmissionPaths": {"bootstrapFile": str(keys / "bootstrap.json"), "bindingPolicyFile": str(keys / "binding-policy.json")},
        }, "restartDeadlineAt": min(latest, now + WEEK), "keys": str(keys), "names": names,
            **({"speechUnits": units} if units else {}),
            **({"giveUpLive": give_up_record} if give_up_record else {})}

    def pass_config(self, number, signed=None):
        # A failed run can leave a partial folder, which the preparer refuses.
        review = self.w / f"review-{number}-{time.time_ns()}"
        path = self.w / "config" / (review.name + ".json")
        chosen = self.h.done["candidate"]
        text = json.dumps({
            "schema": "pirate.linux-web2-upgrade-prepare/1", "serviceConfigurationFile": self.h.facts["service"],
            "release": {"directory": str(self.w / "inbox"), "shipmentSha256": self.h.release, "restartDeadlineAt": chosen["restartDeadlineAt"]},
            "candidate": chosen["value"], **({"signedInputs": signed} if signed else {}),
            "outputs": {"outputDirectory": str(review)}})
        pin = self.h.put(path, text)
        summary = json.loads(self.h.release_tool("web2-upgrade-prepare-cli.ts", "--config", path).stdout)
        require(HEX.fullmatch(summary["planDigest"]) and type(summary["allSignaturesSupplied"]) is bool, "preparation_answer_unexpected")
        return {"config": str(path), "configSha256": pin, "review": str(review), "plan": summary["planDigest"],
                "complete": summary["allSignaturesSupplied"], "requestSha256": digest(self.h.get(review / "signing-request.json")),
                "reviewSha256": digest(self.h.get(review / "review-diff.json"))}

    def first(self):
        row = self.pass_config(1)
        policy = json.loads(self.h.get(Path(row["review"]) / "signing-request.json", row["requestSha256"]))["successorPolicyBody"]
        facts = self.h.facts
        if "primaryPlacement" in facts:
            require(policy.get("installationId") == self.h.id and policy.get("origin") == facts["origin"]
                    and same(policy.get("generation"), facts["nextGeneration"])
                    and canonical_digest(policy.get("ingress")) == facts["primaryPlacement"]["ingressSha256"],
                    "installed_site_changed")
            if facts.get("writer") == "here":
                require(canonical_digest(policy.get("live")) == facts["primaryPlacement"]["liveSha256"],
                        "installed_site_changed")
        target = policy["target"]
        require("dockerBinaryTransition" not in target and target["dockerSha256"] == self.h.facts["dockerSha256"],
                "docker_client_change_needs_its_own_operation")
        expected_give_up = self.h.done["candidate"].get("giveUpLive")
        if expected_give_up is not None:
            require(same(target.get("giveUpLive"), expected_give_up), "installed_site_changed")
        else:
            require("giveUpLive" not in target, "installed_site_changed")
        if self.h.done["candidate"].get("speechUnits"):
            self.h.save("speechUnits", self.h.done["candidate"]["speechUnits"])
        return row

    def all(self, ask=False, speech_units=None):
        h = self.h
        h.step("release", self.release)
        self.room(self.check_space)
        for name, action in (("receive", self.receive), ("verify", lambda: self.child("verify")), ("image", self.image),
                             ("parent", self.parent), ("place", lambda: self.child("place", json.dumps(h.done["image"]["view"]).encode()))):
            if name in ("image", "place") and name not in h.done:
                self.room(self.check_space)
            h.step(name, action)
        self.look()
        names, units = self.names(ask), self.speech_units(speech_units)
        for name in ("bind", "measure", "window"):
            h.step(name, getattr(self, name))
        h.step("candidate", lambda: self.candidate(names, units))
        h.step("first", self.first)
        h.check_space()  # Before anyone signs for an upgrade that cannot start.
        first = h.done["first"]
        diff = json.loads(h.get(Path(first["review"]) / "review-diff.json", first["reviewSha256"], "approval_input_changed"))
        shown = plain_diff(diff, h.release, h.done["candidate"]["restartDeadlineAt"],
                           has_ens=bool((h.facts or {}).get("names", {}).get("ens")))
        print("".join(c if c == "\n" or c.isprintable() else "?" for c in shown), flush=True)


def installed(h, unit, program):
    """The installed unit, which only root can change, with its release folder and
    its configuration file."""
    text = h.read_unit(unit)
    found = re.findall(rf"^ExecStart=(/\S+)/toolchain/node .*/{re.escape(program)} (?:--action serve --config )?(/\S+)$", text, re.M)
    require(len(found) == 1, "installed_unit_unknown", unit=unit)
    return (text, *found[0])


def plain_diff(d, release, deadline, has_ens=False):
    files, moves, names = d["files"], d["migrationTransition"], d.get("addedNames", {})
    return "\n".join([
        f"Upgrade {d['origin']} from generation {d['generation']['prior']} to {d['generation']['target']}.",
        f"Version:   {d['source']['priorHead'][:12]} -> {d['source']['targetHead'][:12]}",
        f"Release:   {release}",
        f"Files:     {files['changedCount']} changed, {files['addedCount']} added, {files['removedCount']} removed",
        "Database:  " + ("no change" if moves["mode"] == "same_schema" else "adds " + ", ".join(m["name"] for m in moves["appendedMigrations"])),
        *(f"New name:  {names[kind]}" for kind in ("hns", "ens") if kind in names),
        *([f"ENS page for {d['ensPageChange']['ens']}: {d['ensPageChange']['from']['rootCid']} -> {d['ensPageChange']['to']['rootCid']}",
           "Keep the published page and cancel the waiting update." if d["ensPageChange"].get("keepPublished")
           else "The published page stays live until the owner opens the setup page again (sudo community-open) and chooses Publish update in Settings."]
          if "ensPageChange" in d else
          ["ENS page:  this plan keeps the current .eth page and uses up this release. To update the .eth page too, stop before approving and repeat with --update-ens-page; after the upgrade, the owner opens the setup page again (sudo community-open) and chooses Publish update in Settings."]
          if has_ens else []),
        *(f"Speech:    {d[key]} units a day for {whom}" for key, whom in (
            ("speechDailyUnits", "all members together"), ("speechMemberDailyUnits", "one member"),
            ("speechGuestDailyUnits", "all Telegram guests together")) if key in d),
        *([f"Live:      give up {d['giveUpLive']['id']}", *d["giveUpLive"]["consequences"]] if "giveUpLive" in d else []),
        f"Deadline:  the switch must begin before {utc(deadline)}",
        "The site is offline during the switch. If the new version does not pass its check, the old version and its data come back."])
