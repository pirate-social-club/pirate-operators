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

    def get(self, path, pin, reason):
        assert base.sha256(path) == pin
        return path.read_bytes()

    def show(self, unit, field):
        fragment = unit.replace("@1.", "@.")
        return dict(ActiveState="active", SubState="listening", FragmentPath=str(host.SYSTEM / fragment),
                    NeedDaemonReload="no", DropInPaths="")[field]

    def run(self, argv):
        assert argv[:2] == ["/usr/bin/systemctl", "list-units"]
        return SimpleNamespace(stdout=argv[-1].replace("*", "1").encode())

    def helper(self, action, **kwargs):
        if action == "facts":
            return dict(self.facts, generation=self.boot, priorRoot=str(folder / ("prior" if self.boot == 1 else "next")))
        if action == "private-playback":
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
    print(json.dumps(dict(generation=generation, staleRefused=stale, refusedBeforeStop=refused)))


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
