"""Exercise the real private unit and switch checks on a disposable host."""
import json
import os
from pathlib import Path
import pwd
import runpy
import shutil
import socket
import subprocess
import sys
import tempfile
from types import SimpleNamespace
from unittest.mock import patch

model = runpy.run_path(str(Path(__file__).with_name("web2-upgrade-host-model.py")))
base, host, command = (model[k] for k in ("base", "host", "command"))
model["Owner"].all = lambda *_: None  # A site that is down can still be repaired after an earlier upgrade.
host.DOWN_WAIT = 0
rollback = sys.argv[1] == "rollback"
uid = 986
old = {"application": "a" * 64, "reader": "b" * 64}
fresh = {"application": "c" * 64, "reader": "d" * 64}


class Site(model["Server"]):
    def __init__(self, stale=None):
        super().__init__(phases=model["ROTATED"], fail_at="starting" if rollback else None, always=True)
        self.facts.update(installationId=self.id, communityId="community", hostnameMode="hns-primary",
                          serverIpv4="192.0.2.1", names={}, generation=1, priorRoot=str(folder / "prior"),
                          writer="here", primaryPlacement=dict(writerSha256=base.canonical_digest(public), liveSha256="0" * 64))
        self.done.update(place=dict(root=str(folder / "next")), release=dict(root=str(folder / "next"), writerFiles=writer))
        self.stale, self.proofs = stale, []
        self.silent, self.dead, self.deaf = False, None, None

    def get(self, path, pin, reason):
        assert base.sha256(path) == pin
        return path.read_bytes()

    def site_up(self):
        return super().site_up() and not (self.silent and self.boot == 1)

    site_answers = site_up

    def show(self, unit, field):
        fragment = unit.replace("@1.", "@.").replace("@setup.", "@.")
        return dict(ActiveState="active", SubState="dead" if unit == self.deaf else "listening", FragmentPath=str(host.SYSTEM / fragment),
                    NeedDaemonReload="no", DropInPaths="")[field]

    def run(self, argv):
        assert argv[:2] == ["/usr/bin/systemctl", "list-units"]
        # The site's own connection starts each program and ends it.
        stem = argv[-1].partition("@")[0]
        return SimpleNamespace(stdout=argv[-1].replace("*", "1").encode() if self.site_up() and stem != self.dead else b"")

    def helper(self, action, **kwargs):
        if action == "facts":
            return dict(self.facts, generation=self.boot, priorRoot=str(folder / ("prior" if self.boot == 1 else "next")))
        if action == "private-playback":
            if not kwargs.get("running", True):
                self.proofs.append("files")
                return dict(code=None, application=None, reader=None)
            self.proofs.append(kwargs["generation"])
            if not self.trace:
                return dict(code=None, **old)
            pair = fresh.copy()
            if self.stale:
                pair[self.stale] = old[self.stale]
            return dict(code=None, **pair)
        return super().helper(action, **kwargs)

    save_stage = host.Host.save_stage
    drop = host.Host.drop
    attempt = host.Host.attempt


def write(path, data):
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(data) if isinstance(data, dict) else data)
    return base.sha256(path)


def stopped():
    site = Site()
    site.running.pop(model["WEB"])
    site.lock, site.container_running = None, False
    return site


def crashing():
    # The service is active between two tries, and the container runs for a moment.
    site = Site()
    site.silent = True
    return site


def exercise_down():
    generation = 1 if rollback else 2
    installed = []
    for name, down in (("stopped", stopped), ("crashing", crashing)):
        site = down()
        code = command(site)
        assert code == (4 if rollback else 0) and site.boot == generation, (name, code, site.said, site.trace)
        # A crashing site is still down after a return. One that was only stopped answers again and gets the whole check.
        assert site.proofs == ["files", "files" if rollback and name == "crashing" else generation], (name, site.proofs)
        assert rollback or site.site_answers(), name
        installed.append(name)
        # What does not depend on a running program is refused as on any other site.
        site = down()
        site.deaf = "pirate-live.socket"
        assert command(site) == 1 and "private_live_playback_unavailable" in site.said and not site.trace, (name, site.said)
        unit = host.SYSTEM / "pirate-live-author@.service"
        text = unit.read_text()
        unit.write_text(text + "changed")
        site = down()
        assert command(site) == 1 and "private_live_playback_unavailable" in site.said and not site.trace, (name, site.said)
        unit.write_text(text)
        for code in ("web2_live_paid_capture_active", "web2_live_paid_replay_unsettled"):
            site = down()
            site.live = code
            assert command(site) == 1 and code in site.said and not site.trace, (name, site.said)
        if not rollback:
            # The new version must bring both programs up before the upgrade is done.
            site = down()
            site.dead = "pirate-live"
            assert command(site) == 5 and site.stage() == "forward" and "private_live_playback_unavailable" in site.said, site.said
            site.dead = None
            assert command(site) == 0 and site.stage() == "done", site.said

    dead = []
    for program in ("pirate-live", "pirate-live-author"):
        site = Site()
        site.dead = program
        assert command(site) == 1 and not site.trace and not site.proofs and site.site_answers(), (program, site.said)
        assert json.loads(site.said.splitlines()[-1])["program"] == program, site.said
        dead.append(program)

    # The upgrade itself stopped this site. That is no site that was down.
    site = Site()
    command(site)
    cut = site.trace.index("terminate " + model["WEB"]) + 1
    site = Site()
    site.cut, site.after = cut, True
    try:
        command(site)
        raise AssertionError("not cut")
    except model["Cut"]:
        site.cut = None
    assert command(site) == 1 and "private_live_playback_unavailable" in site.said and site.site_answers(), site.said

    # A site that comes back after the check gets the whole check.
    site = crashing()
    def back():
        site.silent = False
    site.check_space = back
    assert command(site) == 1 and "private_live_playback_unavailable" in site.said, site.said
    assert model["WEB"] in site.running and not site.done.get("stopped") and not site.armed

    # Interrupted after saving "stopped" on a down site, then resumed when it answers
    # again after the writer check: it must not be stopped with empty privateBoot marks.
    for mode, make in (("crashing", crashing), ("stopped", stopped)):
        probe = make()
        command(probe)
        cut_at = probe.trace.index("save stopped") + 1
        site = make()
        site.cut, site.after = cut_at, True
        try:
            command(site)
            raise AssertionError("not cut")
        except model["Cut"]:
            site.cut = None
        assert site.done.get("stopped") is True and site.done.get("privateBoot") == [], (mode, site.done)
        def resume_back(_site=site, _mode=mode):
            if _mode == "stopped":
                _site.running[model["WEB"]] = "web-1"
                _site.lock = "service"
            _site.silent = False
        site.check_space = resume_back
        before_trace = len(site.trace)
        assert command(site) == 1 and "private_live_playback_unavailable" in site.said, (mode, site.said)
        assert "terminate " + model["WEB"] not in site.trace[before_trace:], (mode, site.trace[before_trace:])
        assert model["WEB"] in site.running and site.site_answers(), mode
        assert not site.done.get("stopped") and not site.done.get("priorDown") and not site.armed, (mode, site.done)

    # Recovery during the resumed rewards database read (after drawing container returns):
    # the final health check must run after check_rewards(), directly before terminate.
    probe_r = stopped()
    command(probe_r)
    cut_r = probe_r.trace.index("save stopped") + 1
    site = stopped()
    site.silent = True
    site.cut, site.after = cut_r, True
    try:
        command(site)
        raise AssertionError("not cut")
    except model["Cut"]:
        site.cut = None
    assert site.done.get("stopped") is True and site.done.get("priorContainerRunning") is False and site.done.get("privateBoot") == []
    def bring_container_back(_site=site):
        if not _site.container_running:
            _site.container_running = True
            _site.running[model["WEB"]] = "web-1"
            _site.lock = "service"
    def recover_during_rewards(_site=site):
        if _site.container_running and _site.silent:
            _site.silent = False
        return model["Server"].check_rewards(_site)
    site.check_live = bring_container_back
    site.check_rewards = recover_during_rewards
    before_trace = len(site.trace)
    assert command(site) == 1 and "private_live_playback_unavailable" in site.said, site.said
    assert "terminate " + model["WEB"] not in site.trace[before_trace:], site.trace[before_trace:]
    assert model["WEB"] in site.running and site.site_answers()
    assert not site.done.get("stopped") and not site.done.get("priorDown") and not site.armed, site.done
    return dict(down=installed, dead=dead)


def exercise():
    site = Site()
    generation = 1 if rollback else 2
    assert command(site) == (4 if rollback else 0) and site.site_answers(), (site.said, site.trace)
    assert site.proofs == [1, generation] and site.boot == generation, site.proofs
    stale, refused, failures = [], [], []
    for role in old:
        site = Site(role)
        assert command(site) == 5 and "private_live_playback_unavailable" in site.said, site.said
        assert site.proofs == [1, generation]
        stale.append(role)

    # A process already using the executable keeps answering after chmod.
    with subprocess.Popen([node], user=uid, group=uid, extra_groups=[], cwd="/",
                          stdin=subprocess.PIPE, stdout=subprocess.PIPE) as running:
        for fault, path, mode in (("0644", node, 0o644), ("0744", node, 0o744),
                                  ("parent", runtime.parent, 0o700), ("module", module, 0o600), ("config", config, 0o600)):
            before = path.stat().st_mode & 0o777
            path.chmod(mode)
            try:
                running.stdin.write(b"healthy\n")
                running.stdin.flush()
                assert running.stdout.readline() == b"healthy\n"
                assert all(base.sha256(runtime / key) == value for key, value in files.items())
                assert base.sha256(config) == pins[config.name] and os.access(original, os.X_OK)
                site = Site()
                code = command(site)
                if (code == 1 and "private_live_playback_unavailable" in site.said and not site.trace
                        and site.boot == 1 and site.running == model["WHOLE"][0] and site.site_answers()):
                    refused.append(fault)
                else:
                    failures.append((fault, code, site.proofs, site.trace[:5]))
            finally:
                path.chmod(before)
    assert not failures, ("author access lost but switch proceeded", failures)
    print(json.dumps(dict(generation=generation, staleRefused=stale, refusedBeforeStop=refused, **exercise_down())))


with tempfile.TemporaryDirectory(dir="/tmp") as temp, socket.socket(socket.AF_UNIX) as listener:
    folder = Path(temp)
    folder.chmod(0o755)
    os.umask(0o022)
    host.SYSTEM, host.SETUP = folder / "system", folder / "setup"
    host.WRITER_LIB, host.WRITER_ETC = folder / "lib", folder / "etc"
    writer = {name: write(host.WRITER_LIB / name, name) for name in host.WRITER_FILES}
    public = dict(sites=[], writerHost="writer.example", gatewayHost="gateway.example")
    write(host.WRITER_ETC / "sites.json", "[]")
    write(host.WRITER_ETC / "public.json", public)
    host.writer_stamp_matches = lambda: True
    runtime = folder / "opt/site"
    node, original = runtime / "toolchain/node", folder / "prior/toolchain/node"
    for path in (node, original):
        path.parent.mkdir(parents=True)
        shutil.copyfile("/bin/cat", path)
        path.chmod(0o755)
    module = runtime / "source/deploy/bee-writer/private-live-author.ts"
    write(module, "export {};")
    files = {str(p.relative_to(runtime)): base.sha256(p) for p in (node, module)}
    config, stage = folder / "config/site/private-author.json", folder / "stage"
    record = dict(uid=uid, files=files, bootstrap=dict(files={**files, "source/unused.ts": "0" * 64}))
    write(config, record)
    pins = {config.name: write(stage / config.name, record), "private-live.json": write(stage / "private-live.json", {})}
    for stem, name in (("pirate-live", "private-live-units.json"), ("pirate-live-author", "private-author-units.json")):
        pair = dict(socket=stem, service="User=986" if "author" in stem else "User=1000")
        pins[name] = write(stage / name, pair)
        write(host.SYSTEM / (stem + ".socket"), pair["socket"])
        write(host.SYSTEM / (stem + "@.service"), pair["service"])
    write(host.SETUP / "site/steps.json", dict(prepare=dict(host=str(stage)), playback=dict(host=str(stage), files=pins)))
    control = folder / "run/site/author.sock"
    control.parent.mkdir(parents=True)
    listener.bind(str(control))
    control.chmod(0o600)
    os.chown(control, 1000, 1000)
    listener.listen()
    # Model the host's trusted top-level directories and account database.
    # The listener, all descendants, file metadata and UID changes are real.
    roots = {"/opt/pirate-live-author": runtime.parent, "/etc/pirate-live-author": config.parent.parent,
             "/run/pirate-live-author": control.parent.parent}
    host.Path = lambda first, *rest: Path(roots.get(first, first), *rest)
    lstat = Path.lstat
    with (patch.object(Path, "lstat", lambda p: lstat(Path("/") if p == Path("/tmp") else p)),
          patch.object(pwd, "getpwuid", lambda account: SimpleNamespace(pw_shell="/usr/sbin/nologin") if account == uid else None)):
        exercise()
