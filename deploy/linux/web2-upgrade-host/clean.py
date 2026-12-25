"""What finished upgrades leave behind. The running version and the one before it
stay, with what a way back needs. Anything unclear stays too. Nothing is deleted
that the first setup made, or that a restore has put aside for the members."""
import errno
import fcntl
import json
import os
from pathlib import Path
import re
import time

from base import RESTING, SYSTEM, remove, say, write
from download import HOME, private
from host import AFTER_COPY, healthy
from prepare import installed

COPIED = ("receive", "verify", "image", "parent", "place")  # The steps of a copy that is gone.
INSTALLED = ("done", "superseded")
IMAGE_PAUSE = 10  # Seconds at least after each image. Docker frees one in a single piece.
JOURNALS = ("web2-upgrade-journal.json", "web2-restore-journal.json")


class Clean:
    def __init__(self, h, busy=None):
        """`busy` is the download that this command still needs."""
        self.h, self.busy = h, busy
        self.rows = {path.parent: json.loads(path.read_bytes()) for path in h.state.parent.glob("*/steps.json")}
        self.rows[h.state] = h.done
        self.alone = len(list(SYSTEM.glob("pirate-web2-agent-*.service"))) == 1
        self.removed, self.left = [], []

    def save(self, state):
        write(state / "steps.json", json.dumps(self.rows[state]))

    def find(self, root):
        """The finished upgrade that brought this release."""
        found = [state for state, row in self.rows.items() if row.get("stage") in INSTALLED and row.get("place", {}).get("root") == root]
        return found[0] if len(found) == 1 else None

    def run(self):
        """False if it could not be told what is old."""
        h, rows = self.h, self.rows
        unit = f"pirate-web2-{h.id}.service"
        if any(row.get("stage", "ready") not in RESTING or (row.get("stage", "ready") == "ready" and row.get("stopped"))
               for row in rows.values()) or not h.active(unit):
            return False
        now = self.find(installed(h, unit, "web2-service-boot.ts")[1])
        if now is None:
            return False  # The first installation, or a version that went back by hand.
        facts = rows[now]["facts"]
        if any(row.get("stage") in INSTALLED and row["facts"]["nextGeneration"] > facts["nextGeneration"] for row in rows.values()):
            return False
        plans = Path(facts["bindingDirectory"])
        if h.present(*(plans / name for name in JOURNALS)) or not (healthy(facts["origin"], "127.0.0.1") or healthy(facts["origin"])):
            return False
        last = json.loads(h.get(plans / "web2-upgrade-completed.json"))
        if last["generation"] != facts["nextGeneration"]:
            return False
        before = self.find(facts["priorRoot"])
        say(status="removing_old_versions", next="The site runs. This takes some minutes, because it goes in steps. Ctrl-C ends only this.")
        self.backups(Path(facts["maintenanceDirectory"]) / "backups", Path(last["backupManifestPath"]).parent, facts["nextGeneration"])
        # It ran, but no upgrade of this command brought it: the first installation.
        # `release` names its folder from the start, `place` only at the end of the copy.
        ran = {row["facts"]["priorRoot"] for row in rows.values() if row.get("stage") in INSTALLED}
        first = {state for state, row in rows.items() if row.get("stage") not in INSTALLED and row.get("release", {}).get("root") in ran}
        kept = {now, before, h.state, *first}
        self.copies(kept, {facts["priorRoot"], *(rows[s]["place"]["root"] for s in kept if s and "place" in rows[s])}, before)
        if self.alone:
            self.downloads()
        say(status="old_versions_removed", removed=self.removed, **({
            "imagesLeft": self.left, "next": "Docker has not removed these images. The next run of the command tries again."} if self.left else {}))
        return True

    def backups(self, folder, kept, generation):
        """One for each attempt. Only the one of the last upgrade can still be used."""
        if kept.parent != folder or not self.h.present(kept):
            return
        for name in json.loads(self.h.as_service(["list", folder])):
            found = re.fullmatch(re.escape(self.h.id) + r"-gen[0-9]+-to-gen([0-9]+)-[0-9a-f]{16}", name)
            if found and int(found[1]) <= generation and name != kept.name:
                self.remove(folder / name)

    def copies(self, kept, roots, before):
        """First the record forgets the copy, then the copy goes. So a repeat of that
        release never takes half a copy for a whole one. `leaving` finds the rest
        after an interruption, and gives way to a copy that was made again."""
        images = {row["image"]["daemonImage"] for state, row in self.rows.items() if state in kept and "image" in row}
        for state, row in self.rows.items():
            work, leaving = self.h.work.with_name(state.name), dict(row.get("leaving", {}))
            if "receive" in row or "place" in row:
                leaving.pop("work", None)  # In use again since the interruption.
            if state in kept or not self.alone:
                if state != self.h.state or row.get("stage") in INSTALLED:
                    if "receive" in row:
                        leaving["inbox"] = str(work / "inbox")
                        del row["receive"]
            elif any(name in row for name in COPIED):
                leaving["work"] = str(work)
                if "place" in row:
                    leaving["root"] = row["place"]["root"]
                if "image" in row:
                    leaving["image"] = row["image"]["daemonImage"]
                self.forget(row)
            if not leaving:
                continue
            row["leaving"] = leaving
            self.save(state)
            for name in ("work", "inbox"):
                if name in leaving:
                    if "receive" not in row:
                        self.remove(leaving[name])
                    del leaving[name]
            if "root" in leaving and self.alone:
                self.remove(leaving["root"], "retired" if "place" in row or leaving["root"] in roots else "retire")
                del leaving["root"]
            if "image" in leaving and self.alone and (leaving["image"] in images or before and self.image_gone(leaving["image"])):
                del leaving["image"]
            if not leaving:
                del row["leaving"]
            self.save(state)

    def image_gone(self, image):
        """Never by force: Docker keeps an image that a container uses. Without a
        record of the version before, its image is not known, so none goes. Only
        Docker's own word counts as gone, not a Docker that does not answer."""
        found = self.h.docker("image", "inspect", image, check=False)
        if found.returncode and b"no such image" in found.stderr.lower():
            return True
        began = time.monotonic()
        if found.returncode or self.h.docker("image", "rm", image, check=False).returncode:
            self.left.append(image)
            return False
        self.removed.append(image)
        time.sleep(max(IMAGE_PAUSE, time.monotonic() - began))
        return True

    def forget(self, row):
        """A repeat of a release that never ran begins from its start."""
        for name in (*COPIED, *(AFTER_COPY if row.get("stage") not in INSTALLED else ())):
            row.pop(name, None)
        row["attempt"] = row.get("attempt", 1) + 1

    def remove(self, path, action="remove"):
        if self.h.as_service([action, path], seconds=None) == b"removed":
            self.removed.append(str(path))

    def downloads(self):
        """Only the folders that the download program made for these releases."""
        for row in self.rows.values():
            commit = row.get("release", {}).get("sourceHead", "")
            folder = HOME / commit
            if not re.fullmatch("[0-9a-f]{40}", commit) or folder == self.busy or not os.path.lexists(folder):
                continue
            private(HOME)
            private(folder)
            lock = os.open(folder, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
            try:
                fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
                remove(folder)
                self.removed.append(str(folder))
            except BlockingIOError:
                pass  # Someone downloads it right now.
            finally:
                os.close(lock)


def not_removed(error):
    """Which folder or file, and why. Stop, Refused and OSError keep that in different places."""
    detail = dict(getattr(error, "facts", None) or getattr(error, "detail", None) or {})
    if isinstance(error, OSError):
        detail = {"cause": errno.errorcode.get(error.errno), **({"path": str(error.filename)} if error.filename else {})}
    say(warning="old_versions_not_removed", **{
        **detail, "reason": getattr(error, "reason", None) or getattr(error, "code", None) or type(error).__name__,
        "next": f"The site is not affected. {detail.get('next', 'The next run of the command tries again.')}"})


def clean(h, busy=None):
    """Whether old versions are gone. It never fails a command: the upgrade is done,
    or the space check says what is missing."""
    try:
        return Clean(h, busy).run()
    except Exception as error:
        not_removed(error)
        return False
