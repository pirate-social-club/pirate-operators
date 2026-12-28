"""The writer, the reader and the author of private Live follow the site's release.

Before the stop root makes both sides complete: the old one from what is installed,
the new one from the release that the owner is about to approve, each file checked
against that release's list. `place` then puts one side in place while the site is
stopped. It can stop anywhere and run again for either side.

Never opened for writing: the node's key and storage, both rights, the wallet, the
accounts and every other setting. New settings are the old ones with only the
programs and their digests changed, and the installer sends no transaction.
"""
import json
import os
from os import rename
from pathlib import Path
import stat
import subprocess
import tarfile

from base import PYTHON, SETUP, SYSTEM, HEX, Stop, digest, give, remove, require, require_space, same, say, sync_dir, write

AUTHOR_UID = 986
AUTHOR_LIB, AUTHOR_ETC = Path("/opt/pirate-live-author"), Path("/etc/pirate-live-author")
READER, READER_UNITS = "private-live.json", "private-live-units.json"
AUTHOR, AUTHOR_UNITS = "private-author.json", "private-author-units.json"
UNITS = {"pirate-live": READER_UNITS, "pirate-live-author": AUTHOR_UNITS}
SOCKETS = tuple(stem + ".socket" for stem in UNITS)
NODE, LIST = "toolchain/node", "toolchain/private-live-author.json"
PROGRAMS = {f"source/deploy/bee-writer/private-live-{name}.ts" for name in ("author", "service")}
WRITER, ROOM = "source/deploy/bee-writer/", "source/deploy/linux/web2-host-setup/room.py"
WRITER_FILES = ("bee-proxy.mjs", "viewer-pieces.mjs", "install-writer.py", "one_server.py", "writer_binding.py")
FAILED = "private_live_programs_not_placed"
ROW = "playback_running"
# The new release's own words for both units, without any right and from root's copy.
RENDER = """
const [root, reader, author] = process.argv.slice(1);
const { authorUnits, playbackUnits } = await import(root + "/source/deploy/linux/private-live-service.ts");
let text = "";
for await (const part of process.stdin) text += part;
const policy = JSON.parse(text), installed = "/opt/pirate-live-author/" + policy.installationId;
process.stdout.write(JSON.stringify([playbackUnits(policy, reader, installed), authorUnits(policy, author)]));
"""


def here(h):
    facts = h.done.get("facts") or {}
    return facts.get("hostnameMode") == "hns-primary" and facts.get("writer") == "here"


def settings(h):
    """The reader's own file. It belongs to the service account, so every read is against a digest that root keeps."""
    return Path(h.done["facts"]["stateRoot"]) / "private-playback" / READER


def journal(h):
    return SETUP / h.id / "steps.json"


def running(h):
    """Which side is installed. Setup's own row stays as it is, because a repeat of setup compares it."""
    record = json.loads(journal(h).read_bytes())
    return record.get(ROW) or {"host": record["prepare"]["host"], "files": record["playback"]["files"]}


def stages(h):
    return SETUP / h.id / "private-live"


def home(h):
    """Beside the author's own folder, so that a rename can swap them. Both accounts may read it: it is public code."""
    return AUTHOR_LIB / f".{h.id}-{h.release[:16]}"


def extract(archive, members, name, pin, target, mode=0o644):
    member = members.get("release/" + name)
    require(member is not None and member.isreg(), "release_file_changed", file=name)
    target.parent.mkdir(mode=0o755, parents=True, exist_ok=True)
    data = archive.extractfile(member).read()
    require(digest(data) == pin, "release_file_changed", file=name)
    with open(os.open(target, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600), "wb") as f:
        f.write(data)
        os.fchmod(f.fileno(), mode)


def units(root, policy, reader, author):
    """As the author's account, which can write nothing and has no group."""
    try:
        done = subprocess.run([root / NODE, "--input-type=module", "-e", RENDER, root, reader, author], input=json.dumps(policy).encode(),
                              cwd="/", env={}, timeout=60, capture_output=True, **({} if os.geteuid() else {
                                  "user": AUTHOR_UID, "group": AUTHOR_UID, "extra_groups": []}))
        pairs = json.loads(done.stdout)
        assert len(pairs) == 2 and all(pair.keys() == {"socket", "service"} and all(type(text) is str for text in pair.values()) for pair in pairs)
    except (subprocess.SubprocessError, OSError, ValueError, AssertionError, AttributeError):
        raise Stop("private_live_units_unknown") from None
    return pairs


def prepare(h, folder):
    """Both sides, or None if this release brings the same programs. Changes nothing that is installed."""
    if not here(h):
        return None
    pins = h.done["release"]["files"]
    raw = (folder / "bootstrap-body.json").read_bytes()
    require(digest(raw) == pins["bootstrap-body.json"]["sha256"], "release_file_changed", file="bootstrap-body.json")
    body = json.loads(raw)
    listed, old = body["files"], running(h)
    reader, author = (json.loads(h.get(Path(old["host"]) / name, old["files"][name])) for name in (READER, AUTHOR))
    writer = {name: listed[WRITER + name] for name in WRITER_FILES}
    with tarfile.open(folder / "release-primary.tar", "r:") as archive:
        members = {}
        for member in archive:
            require(member.name not in members, "release_file_changed", file=member.name)
            members[member.name] = member
        require(LIST in listed and "release/" + LIST in members, "private_live_programs_missing")
        names = archive.extractfile(members["release/" + LIST]).read()
        require(digest(names) == listed[LIST], "release_file_changed", file=LIST)
        files = {name: listed.get(name, "") for name in json.loads(names)}
        require({NODE, *PROGRAMS} <= files.keys() and all(HEX.fullmatch(pin) for pin in files.values())
                and all(part not in ("", ".", "..") for name in files for part in name.split("/")), "private_live_programs_missing")
        if same(files, author["files"]) and same(writer, author["writerFiles"]):
            return None
        place = home(h)
        remove(place)  # From a run that was cut.
        room = sum(members["release/" + name].size + 4096 for name in files if "release/" + name in members)
        require_space([(AUTHOR_LIB, room + 3 * members["release/" + NODE].size)])
        place.mkdir(mode=0o755)
        place.chmod(0o755)
        for name, pin in files.items():
            extract(archive, members, name, pin, place / "new" / name, 0o755 if name == NODE else 0o644)
        renew = not same(writer, author["writerFiles"])
        if renew:
            for name in (NODE, ROOM, *(WRITER + name for name in WRITER_FILES)):
                extract(archive, members, name, listed[name], place / "writer-new" / name.rpartition("/")[2], 0o755 if name == NODE else 0o644)
            (place / "writer-old").mkdir(mode=0o755)
            h.run([PYTHON, "-I", "-B", place / "writer-new/install-writer.py", "--keep", place / "writer-old"], seconds=300)
    for path, _, _ in os.walk(place):
        os.chmod(path, 0o755)
    os.sync()  # Thousands of small files. One by one would take the disk from the site for longer.
    new = {READER: {**reader, "writerFiles": writer},
           AUTHOR: {**author, "writerFiles": writer, "bootstrap": body, "files": files, "approved": body["artifactDigest"]}}
    data = {name: json.dumps(value, separators=(",", ":")).encode() for name, value in new.items()}
    pairs = units(place / "new", author["policy"], digest(data[READER]), digest(data[AUTHOR]))
    data.update({name: json.dumps(pair, separators=(",", ":")).encode() for name, pair in zip(UNITS.values(), pairs)})
    chosen = {name: digest(value) for name, value in data.items()}
    give(stages(h))
    stage = stages(h) / h.release[:16]
    h.folder(stage)
    for name, value in {**data, "receipt.json": json.dumps({"files": chosen})}.items():
        h.put(stage / name, value)
    return {"old": old, "new": {"host": str(stage), "files": chosen}, "writer": renew}


def swap(place, installed, side):
    """Two renames. After a cut between them neither tree is lost, and either side can follow."""
    if os.path.lexists(place / side):
        if os.path.lexists(installed):
            rename(installed, place / ("old" if side == "new" else "new"))
        rename(place / side, installed)
        for folder in (place, installed.parent):
            sync_dir(folder)
    require(stat.S_ISDIR(installed.lstat().st_mode), FAILED)


def place(h, side):
    """Only while the site is stopped. `livePlaced` names the side that is complete, so a mix is never taken for one."""
    row = h.done.get("live")
    if not row:
        return
    try:
        chosen = row[side]
        if h.done.get("livePlaced", "old") != side:
            data = {name: h.get(Path(chosen["host"]) / name, pin) for name, pin in chosen["files"].items()}
            h.save("livePlaced", "moving")
            h.systemctl("stop", *SOCKETS, *(stem + "@*.service" for stem in UNITS))
            if row["writer"]:
                h.run([PYTHON, "-I", "-B", home(h) / "writer-new/install-writer.py", "--programs", home(h) / f"writer-{side}"], seconds=600)
            swap(home(h), AUTHOR_LIB / h.id, side)
            write(AUTHOR_ETC / h.id / AUTHOR, data[AUTHOR], 0o644)
            h.put(settings(h), data[READER])
            for stem, name in UNITS.items():
                pair = json.loads(data[name])
                write(SYSTEM / (stem + ".socket"), pair["socket"], 0o644)
                write(SYSTEM / (stem + "@.service"), pair["service"], 0o644)
            h.systemctl("daemon-reload")
            # Setup and the next upgrade compare with this record.
            record = json.loads(journal(h).read_bytes())
            write(journal(h), json.dumps({**record, ROW: chosen}))
            h.save("livePlaced", side)
        h.systemctl("start", *SOCKETS)
    except (OSError, ValueError, KeyError, TypeError) as error:
        raise Stop(FAILED, kind=type(error).__name__) from None


def clear(h):
    """After a finished upgrade. The side that runs stays, with the record that setup reads.
    A clean-up can also run early, to make room. Then this release still needs both sides."""
    if not here(h) or h.done.get("stage") != "done":
        return
    for path in AUTHOR_LIB.glob(f".{h.id}-*"):
        remove(path)
    used = running(h)["host"]
    if os.path.lexists(stages(h)):
        for name in json.loads(h.as_service(["list", stages(h)])):
            if str(stages(h) / name) != used:
                h.as_service(["remove", stages(h) / name], seconds=None)
