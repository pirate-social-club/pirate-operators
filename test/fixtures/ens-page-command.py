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
import shlex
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
    args = [str(base), sha(index), "--site", site["installationId"] if primary else "fixture"]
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
    current.LIBRARY, current.COMMAND, current.OPEN = cli.LIBRARY, cli.COMMAND, base / "community-open"
    return current, args


primary = "bindingDirectory" in site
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
        if primary:
            assert action == "facts" or (action == "ens-page" and option == "--update-ens-page")
        return json.loads(subprocess.check_output([node, linux / "web2-upgrade-host-facts.ts", action],
                                                  input=json.dumps(request).encode()))

    def folder(self, path):
        assert not primary, "unexpected Wizard or ENS preparation"

    def get(self, path):
        return Path(path).read_bytes()

    def save(self, key, value):
        self.done[key] = value
        return value


class Command(owner.Approved):
    def compose(self, action, **request):
        assert not primary, "unexpected ENS lookup"
        assert action == "ens" and request["ensName"] == "community-test.eth"
        assert request["ensKey"]["label"] == "rehearsal-listener" and request["ensKey"]["ipns"]
        return {"state": "ready", "content": "ipns", "admissionFile": site["file"]}


    def all(self, ask, units):
        # Leave machine preparation to the host suite. Use the actual persisted
        # step order and page choice, including invalidation across repeats.
        if primary:
            self.service_file = lambda: site["current"]
            self.look()
        names, units = self.names(ask), self.speech_units(units)
        self.h.step("candidate", lambda: self.candidate(names, units))
        if not names:
            if units:
                self.h.save("speechUnits", units)
            self.h.step("first", lambda: {"plan": site["plainPlan"]})
        else:
            assert "first" not in self.h.done

    def rest(self):
        if primary:
            assert not self.h.done["candidate"]["names"]
            if "plan" in self.h.done:
                super().rest()  # Every approval step must already be present.
                raise Stop("before_switch", 3)
        else:
            approvals.append(self.h.done["candidate"]["value"]["ensPageChange"])
        raise Stop("awaiting_owner", 3)


def member_retry():
    steps = h.state / "steps.json"
    installed = json.loads(steps.read_bytes())["facts"]
    adding = option == "--names"
    assert installed["hostnameMode"] == "hns-primary" and installed["origin"] == site["origin"]
    assert installed["names"]["hns"] and installed["names"]["ens"] == (not adding)
    assert installed["names"]["primary"]["name"] == installed["origin"].removeprefix("https://")
    options = [*argv, "--check", "--speech-units", "900", "--member-speech-units", "80", "--guest-speech-units", "40"]

    units = cli.arguments(options)[4]
    dependent = {"candidate", "first", "owner", "issue", "second", "operation", "agent", "web", "plan"}

    def snapshot():
        saved = json.loads(steps.read_bytes())
        assert saved["facts"] == installed and saved.pop("names", {}) == {}
        return saved

    def retry(args, expected, approved=None):
        discard = approved is None
        attempt = h.attempt()
        with contextlib.redirect_stderr(io.StringIO()) as err:
            assert cli.upgrade(*cli.arguments(args)) == 1
        row = json.loads(err.getvalue())
        assert row["error"] == "web2_upgrade_ens_member_approval_required"
        saved = snapshot()
        if discard:
            assert not dependent.intersection(saved) and saved["attempt"] == attempt + 1
        else:
            assert json.dumps(saved) == approved and h.attempt() == attempt
        repeat = shlex.split(row["repeat"])
        assert repeat == ["sudo", "/usr/bin/python3", "-I", "-B", str(cli.COMMAND.resolve()), *expected]
        with contextlib.redirect_stderr(io.StringIO()) as resumed:
            status = cli.upgrade(*cli.arguments(repeat[5:]))
        if "--check" in expected:
            assert status == 0
        else:
            stop = "awaiting_owner" if discard else "before_switch"
            assert status == 3 and json.loads(resumed.getvalue())["status"] == stop
        saved = snapshot()
        if discard:
            assert not (dependent - {"first", "candidate"}).intersection(saved)
            assert h.attempt() == attempt + 1
        else:
            assert json.dumps(saved) == approved and h.attempt() == attempt
        assert saved["candidate"]["speechUnits"] == units
        assert not {"ensMirrorAdmission", "ensPageChange"} & saved["candidate"]["value"].keys()
        assert not approvals and saved["first"]["plan"] == site["plainPlan"]

    # A last check can stop an approved upgrade before downtime. A rejected
    # option or interrupted edit must leave the same attempt ready to resume.
    assert cli.upgrade(*cli.arguments(options)) == 0
    h.done.update(owner={"commitmentSha256": "a" * 64}, issue={}, second={}, operation={}, agent={}, web={})
    save_step("plan", {"agent": "fixture"})
    assert not h.approval_expired()
    approved = json.dumps(snapshot())
    retry([*options, option], options, approved)
    pending = {"hns": None, "ens": site["ensName"]} if adding else {"page": "replace"}
    save_step("names", None)
    retry(argv, argv, approved)
    save_step("names", pending)
    retry(argv, argv, approved)

    # An older approval for the rejected selection itself cannot be reused,
    # even when the option matches the cached candidate exactly.
    h.done["candidate"]["names"] = {"ens": site["ensName"]} if adding else pending
    if adding:
        h.done["candidate"]["value"]["ensMirrorAdmission"] = {"file": "old"}
    else:
        h.done["candidate"]["value"]["ensPageChange"] = {"action": "replace", "file": "old"}
    save_step("names", pending)
    retry(options if adding else [*argv, option], options if adding else argv)
    return {"checked": option, "names": h.done["candidate"]["names"]}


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
    if primary:
        h.state, h.command, h.takeover = Path(temporary.name), (), []
        h.done.pop("facts")
        h.done["release"] = {"root": str(folder), "planDirectory": site["bindingDirectory"]}
        h.installed_facts = host.Host.installed_facts.__get__(h)
        h.approval_expired = host.Host.approval_expired.__get__(h)
        h.check_takeover_current = h.check_docker = h.check_live = h.check_rewards = h.check_space = lambda: None
        h.check_writer = lambda folder: None
        save_step = host.Host.save.__get__(h)

        def save(key, value):
            assert key != "names" or value is not None, "unexpected unfinished Wizard visit"
            return save_step(key, value)

        def reopen():
            steps = h.state / "steps.json"
            if steps.exists():
                h.done = json.loads(steps.read_bytes())

        h.open, h.save = reopen, save
    host.Host = lambda *_: h
    owner.Approved = Command
    with contextlib.redirect_stdout(io.StringIO()):
        assert cli.upgrade(*cli.arguments([*argv, "--check"])) == 0
        assert not approvals and "plan" not in h.done and "owner" not in h.done
        plain = h.done["candidate"]
        assert "ensPageChange" not in plain["value"] and h.done["first"]["plan"] == site["plainPlan"]
        if primary:
            result = member_retry()
        else:
            assert cli.upgrade(*cli.arguments([*argv, option])) == 3
            assert h.attempt() == 2 and h.done["candidate"]["keys"] != plain["keys"]
            assert len(approvals) == 1
            result = {"ensPageChange": approvals[0]}
    print(json.dumps(result))
else:
    _, _, flags, _, _ = cli.arguments([str(folder), "a" * 64, option])
    command = Command(h, folder)
    print(json.dumps(command.named(command.names(next(iter(flags))))))
