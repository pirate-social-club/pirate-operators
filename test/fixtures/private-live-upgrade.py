"""Run the real switch with both generations of the signed fixture and disposable installed writer files."""
import json
from pathlib import Path
import runpy
import sys

model = runpy.run_path(str(Path(__file__).with_name("web2-upgrade-host-model.py")))
base, host, command = (model[k] for k in ("base", "host", "command"))
prior, successor, changed, site = json.loads(sys.argv[2])
root = Path(sys.argv[1])
host.SYSTEM, host.WRITER_LIB, host.WRITER_ETC, host.WRITER_STATE = (root / p for p in ("system", "lib", "etc", "state"))
for folder in (host.SYSTEM, host.WRITER_LIB, host.WRITER_ETC, host.WRITER_STATE):
    folder.mkdir(mode=0o700)
lib, etc = host.WRITER_LIB, host.WRITER_ETC
for name in host.WRITER_FILES:
    (lib / name).write_bytes((model["LINUX"].parent / "bee-writer" / name).read_bytes())
expected = {name: host.writer_digest(lib / name) for name in host.WRITER_FILES}
(lib / "node").write_bytes(b"node")
(host.SYSTEM / host.WRITER_UNIT).write_bytes(b"[Service]")
(etc / "sites.json").write_text(json.dumps([site]))
(etc / "public.json").write_text(json.dumps(dict(sites=[site], writerHost="writer.example", gatewayHost="gateway.example")))
parts = [host.writer_digest(p) for p in (host.SYSTEM / host.WRITER_UNIT, lib / "bee-proxy.mjs",
                                       lib / "viewer-pieces.mjs", etc / "public.json", lib / "node")]
stamp = host.WRITER_STATE / "started-pirate-writer-proxy.json"
stamp.write_text(json.dumps(base.digest("".join(parts))))
stamp.chmod(0o600)


class Installed(model["Server"]):
    installed_facts = host.Host.installed_facts
    id = prior["installationId"]

    def helper(self, action, **kwargs):
        if action == "facts":
            return self.answers[self.boot - 1]
        return super().helper(action, **kwargs)


def server(rollback=False):
    s = Installed(phases=model["ROTATED"], fail_at="starting" if rollback else None, always=True)
    s.answers, s.facts = [prior, successor], None
    s.done["facts"] = s.facts = s.installed_facts(prior["service"])
    s.done.update(place={"root": successor["priorRoot"]}, release={"root": successor["priorRoot"], "writerFiles": expected})
    return s


def refuses(s, reason):
    assert command(s) == 1 and reason in s.said, (reason, s.said)
    assert s.boot == 1 and s.running == model["WHOLE"][0] and not s.trace and s.site_answers(), s.trace


proxy = lib / "bee-proxy.mjs"
good = proxy.read_bytes()
proxy.write_bytes(b"old")
refuses(server(), "live_writer_outdated")
proxy.write_bytes(good)
stopped = server()
stopped.writer_ok = False
refuses(stopped, "live_writer_not_running")
(etc / "sites.json").write_text("[]")
refuses(server(), "live_writer_admission_changed")
(etc / "sites.json").write_text(json.dumps([site]))
for reason in ("web2_live_paid_capture_active", "web2_live_paid_replay_unsettled"):
    busy = server()
    busy.live = reason
    refuses(busy, reason)
for rollback in (False, True):
    s = server(rollback)
    code, boot = (4, 1) if rollback else (0, 2)
    assert command(s) == code and s.boot == boot and s.site_answers(), s.said
    s.restart()
    assert command(s, "--continue") == code and s.running == model["WHOLE"][boot - 1], s.said
    s = server(rollback)
    s.answers[boot - 1] = dict(s.answers[boot - 1], primaryPlacement=changed["primaryPlacement"])
    assert command(s) == 5 and "installed_site_changed" in s.said and model["WEB"] not in s.running, s.said
print("writer checked before stop, upgrade, restart, rollback and identity change")
