"""Exercise the older argument parser and the installed release command.
Host state and compose are fixtures. Setup already packed both pages."""
import contextlib
import hashlib
import importlib.util
import io
import json
import os
from pathlib import Path
import re
import subprocess
import sys
import tarfile
import tempfile
import time

linux = Path("deploy/linux").resolve()
node, data, option = sys.argv[1:]
site = json.loads(data)


def load(path):
    spec = importlib.util.spec_from_file_location("cli", path)
    cli = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(cli)
    return cli


cli = load(linux / "web2-upgrade-host-cli.py")
SPEECH, UNSAFE, refuse = cli.SPEECH, cli.UNSAFE, cli.refuse
USAGE = "community-upgrade COMMIT_OR_FOLDER RELEASE_DIGEST [--names] [--speech-units N] [--member-speech-units N] [--guest-speech-units N] [--check] [--site NAME]"


# deploy/linux/web2-upgrade-host-cli.py at 627a2084415c48b87293f24b72459e9fe367c3a2.
def arguments(argv):
    rest, flags, site, units = [], set(), None, {}
    argv = list(argv)
    while argv:
        word = argv.pop(0)
        if word in ("--names", "--check", "--continue"):
            flags.add(word)
        elif word == "--site" and argv:
            site = argv.pop(0)
        elif word in SPEECH and argv and re.fullmatch("[1-9][0-9]{0,8}", argv[0]):
            units[SPEECH[word]] = int(argv.pop(0))
        else:
            rest.append(word)
    if len(rest) != 2 or not re.fullmatch("[0-9a-f]{64}", rest[1]) or (site and not re.fullmatch("[a-z0-9][a-z0-9-]{0,99}", site)):
        refuse("usage", usage=USAGE)
    if re.fullmatch("[0-9a-f]{40}", rest[0]) and not os.path.isdir(rest[0]):
        return rest[0], rest[1], flags, site, units
    folder = os.path.abspath(rest[0])
    if UNSAFE.search(folder):
        refuse("release_folder_name_unsafe", next="Use a folder name without spaces or special characters.")
    return Path(folder), rest[1], flags, site, units


def handoff(base):
    # The predecessor and this release have the same installer. Use a real
    # archive and command symlink, all under the disposable fixture folder.
    cli.LIBRARY, cli.COMMAND = base / "library", base / "community-upgrade"
    sha = lambda path: hashlib.sha256(path.read_bytes()).hexdigest()
    pins = {}
    with tarfile.open(base / "release-primary.tar", "w") as tar:
        for file in [linux / cli.NAME, *linux.glob("web2-upgrade-host/*.py")]:
            name = cli.SOURCE + str(file.relative_to(linux))
            tar.add(file, "release/" + name)
            pins[name] = sha(file)
    (base / "bootstrap-body.json").write_text(json.dumps({"files": pins}))
    for name in cli.FILES:
        (base / name).touch()
    files = {name: {"size": (base / name).stat().st_size, "sha256": sha(base / name)} for name in cli.FILES}
    index = base / "shipment.json"
    index.write_text(json.dumps({"schema": "pirate.web2-release-shipment/1", "files": files}))
    for path in base.iterdir():
        path.chmod(0o600)
    args = [str(base), sha(index), "--site", "fixture"]
    for flag in ["--update-ens-page", "--previous-ens-page"]:
        with contextlib.redirect_stderr(io.StringIO()) as err:
            try:
                arguments([*args, flag])
            except SystemExit as stop:
                assert stop.code == 1 and json.loads(err.getvalue())["error"] == "usage"
            else:
                raise AssertionError("old command accepted a new flag")
    folder, digest, flags, _, _ = arguments([*args, "--check"])
    assert flags == {"--check"}
    program = cli.install(folder, digest)
    assert cli.COMMAND.resolve() == program
    current = load(cli.COMMAND.resolve())
    current.LIBRARY, current.OPEN = cli.LIBRARY, base / "community-open"
    return current, args


temporary = tempfile.TemporaryDirectory()
if site.get("handoff"):
    cli, argv = handoff(Path(temporary.name).resolve())
sys.path.insert(0, str(Path(cli.__file__).resolve().parent / "web2-upgrade-host"))
import host
import owner
from base import Stop

folder = Path(site["release"])


class Fixture:
    id = site["installationId"]
    facts = {**site, "service": site["current"], "names": {"ens": True, "hns": False}}
    work = folder
    done = {"place": {"root": str(folder)}}

    def helper(self, action, **request):
        return json.loads(subprocess.check_output([node, linux / "web2-upgrade-host-facts.ts", action],
                                                  input=json.dumps(request).encode()))

    def folder(self, path):
        pass

    def get(self, path):
        return Path(path).read_bytes()

    def save(self, key, value):
        self.done[key] = value
        return value


class Command(owner.Approved):
    def compose(self, action, **request):
        assert action == "ens" and request["ensName"] == "community-test.eth"
        assert request["ensKey"]["label"] == "rehearsal-listener" and request["ensKey"]["ipns"]
        return {"state": "ready", "content": "ipns", "admissionFile": site["file"]}


    def all(self, ask, units):
        # Leave machine preparation to the host suite. Use the actual persisted
        # step order and page choice, including invalidation across repeats.
        names = self.names(ask)
        self.h.step("candidate", lambda: self.candidate(names, units))
        if not names:
            self.h.save("first", {"plan": site["plainPlan"]})
        else:
            assert "first" not in self.h.done

    def rest(self):
        approvals.append(self.h.done["candidate"]["value"]["ensPageChange"])
        raise Stop("awaiting_owner", 3)


h = Fixture()
if site.get("handoff"):
    approvals = []
    start = int(time.time()) * 1000
    end = start + 86_400_000
    h.done.update(facts={**h.facts, "stateRoot": str(folder), "priorExpiresAt": end,
                         "nextGeneration": 3, "telegram": None},
                  window={"issuedAt": start, "expiresAt": end}, measure=[], verify={"imageId": "fixture"})
    h.release = argv[1]
    h.stage = lambda: "ready"
    h.open = h.unlock = h.clear_copies = lambda: None
    h.require_current_generation = lambda exact: None
    h.hold_updates = lambda begun: None
    h.repeat = lambda: ""
    for name in ("step", "drop", "attempt"):
        setattr(h, name, getattr(host.Host, name).__get__(h))
    host.Host = lambda *_: h
    owner.Approved = Command
    with contextlib.redirect_stdout(io.StringIO()):
        assert cli.upgrade(*cli.arguments([*argv, "--check"])) == 0
        assert not approvals and "plan" not in h.done and "owner" not in h.done
        plain = h.done["candidate"]
        assert "ensPageChange" not in plain["value"] and h.done["first"]["plan"] == site["plainPlan"]
        assert cli.upgrade(*cli.arguments([*argv, option])) == 3
    assert h.attempt() == 2 and h.done["candidate"]["keys"] != plain["keys"]
    assert len(approvals) == 1
    print(json.dumps({"ensPageChange": approvals[0]}))
else:
    _, _, flags, _, _ = cli.arguments([str(folder), "a" * 64, option])
    command = Command(h, folder)
    print(json.dumps(command.named(command.names(next(iter(flags))))))
