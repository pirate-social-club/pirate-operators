"""Offline end-to-end host watcher join using the real CLI, locks, supervisor and return path.

Machine effects, manager registration, activation receipts and public readiness are
simulated. The pinned CLI loader, draft launcher, Ed25519 site evidence, site and
setup flocks, Supervisor, Watcher, machine snapshot over disposable proc/cgroup
tables, pinned community-open, and kernel Unix SOCK_SEQPACKET + SO_PEERCRED are real.
Run from the repository root with /usr/bin/python3 -IB and Node 24.
"""
from contextlib import contextmanager, redirect_stdout
import hashlib
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import importlib.util
import io
import json
import os
from pathlib import Path
from queue import Queue
import re
import runpy
import shutil
import signal
import socket
import ssl
import subprocess
import sys
import tempfile
import threading
import time
import unittest
from unittest.mock import patch

BASE = runpy.run_path(str(Path(__file__).with_name("web2-host-setup-first-run.py")))
SITE_TEST = runpy.run_path(str(Path(__file__).with_name("web2-host-setup-site.py")))
LINUX, SERVICE, DRAFT = (BASE[k] for k in ("LINUX", "SERVICE", "DRAFT"))
spec = importlib.util.spec_from_file_location("launcher_watcher", LINUX / BASE["CLI"])
cli = importlib.util.module_from_spec(spec)
spec.loader.exec_module(cli)

import web2_host_setup_first_run as first
import web2_host_setup_local as local
import web2_host_setup_machine as machine
import web2_host_setup_start as start
from web2_host_setup_attended import ATTENDED

SITE = "community-example"
WEB = f"pirate-web2-{SITE}.service"
AGENT = f"pirate-web2-agent-{SITE}.service"
COMMITMENT = "7" * 64
PUBLISHER = "0x" + "2" * 40
DRAWING = "0x" + "3" * 40
COMMUNITY = "0x" + "4" * 64
SOURCE_HEAD = "a" * 40
ARTIFACT = "0x" + "5" * 64
ISSUER_DIGEST = "8" * 64
PROVISION_SHA = "6" * 64
PLAN_DIGEST = "a" * 64
ACTIVATION_DIGEST = "b" * 64
CUSTODY_DIGEST = "c" * 64
REGISTRATION_DIGEST = "d" * 64
RECEIPT_HEX = "0x" + "e" * 64


class SimulatedHost(cli.Host):
    def __init__(self, folder, installer_info, controller_addr):
        super().__init__()
        self.folder = folder
        self.setup = folder / "host"
        self.keys = folder / "keys"
        self.library = folder / "library"
        self.runtime = folder / "run"
        self.system = folder / "system"
        self.commands = folder / "commands"
        self.proc = folder / "proc"
        self.groups = folder / "groups"
        self.state_dir = folder / "state"
        self.release_dir = folder / "release"
        for d in (self.keys, self.library, self.runtime, self.system, self.commands,
                  self.proc / "net", self.groups, self.state_dir / "plans",
                  self.state_dir / "control", self.state_dir / "inputs",
                  self.release_dir / "source/deploy/linux/web2-upgrade-host",
                  self.release_dir / "toolchain"):
            d.mkdir(parents=True, exist_ok=True)
        open_bytes = (LINUX / "web2-upgrade-host/open.py").read_bytes()
        (self.release_dir / "source/deploy/linux/web2-upgrade-host/open.py").write_bytes(open_bytes)
        (self.commands / "community-open").write_bytes(open_bytes)
        (self.commands / "community-open").chmod(0o755)
        self.installer_info = installer_info
        self.controller_addr = controller_addr
        self.boot = "1" * 32
        self.enabled_units = []
        self.web_enabled = "disabled"
        self.agent_state = "inactive"
        self.attended_state = "inactive"
        self.web_state = "inactive"
        self.web_job = ""
        self.service_uid = 1000
        self.activation_state = "confirmation_required"
        self.now = 150
        self.registration = None
        self.register_calls = 0
        self.reconcile_calls = 0
        self.lost_register = False
        self.fault = None
        self.effects = []
        self.links = []
        self.setup_manager = self
        self.units_info = {}
        self.funding_rows = [
            dict(name="publisher", address=PUBLISHER, minimumWei="1000000000000000", balanceWei="0",
                 funded=False, chainId=6343),
        ]
        self.readback = dict(commitment=RECEIPT_HEX, handbackDigest=RECEIPT_HEX, sealDigest=RECEIPT_HEX,
                             recordDigest=RECEIPT_HEX, credentialDigest=RECEIPT_HEX)
        self.current_authority = dict(
            controller=controller_addr, publisher=PUBLISHER, communityId=COMMUNITY,
            installationId=SITE, planDigest=PLAN_DIGEST, custodyBindingDigest=CUSTODY_DIGEST,
            registrationDigest=REGISTRATION_DIGEST, pending=False,
        )
        self.agent_unit_bytes = f"[Unit]\n[Service]\nUser=pirate\nExecStart=/bin/true\n".encode()
        self.web_unit_bytes = f"[Unit]\n[Service]\nUser=pirate\nExecStart=/bin/true\n".encode()
        self.emitted_agent = folder / "emitted-agent.service"
        self.emitted_web = folder / "emitted-web.service"
        self.emitted_agent.write_bytes(self.agent_unit_bytes)
        self.emitted_web.write_bytes(self.web_unit_bytes)
        self.saved = None
        self.review = None
        self.receipt = None
        self.inspect_override = None

    def check(self):
        pass

    def identity(self):
        return {}

    def resident(self):
        return "pirate"

    def own(self, path):
        pass

    def account(self, *args):
        pass

    def hold_updates(self):
        pass

    def low_ports_restricted(self):
        return False

    def port_free(self, port):
        return not (self.attended_state == "active" or self.web_state == "active")

    def interactive(self):
        return False

    def tools(self, release):
        return ["/usr/bin/node"], release / "source/deploy/linux"

    def boot_id(self):
        return self.boot

    def clock(self):
        return self.now

    def registered(self):
        return self.registration

    def register(self, pin):
        self.register_calls += 1
        self.registration = pin
        if self.lost_register:
            raise InterruptedError("lost_manager_reply")

    def reconcile(self, pin):
        self.reconcile_calls += 1
        if self.registration != pin:
            raise cli.Stop("watcher_binding_changed")

    def verified(self, s):
        return self.review

    def authority(self, s):
        return self.current_authority

    def activation(self, s):
        return self.activation_state, self.receipt, (str(self.folder / "receiver.json"), str(self.folder / "packet.json"))

    def public(self, s, operation):
        return dict(
            installationId=SITE, origin="https://community.example", communityId=COMMUNITY,
            releaseSourceHead=SOURCE_HEAD, releaseArtifactDigest=ARTIFACT, revision=1,
            operationId=operation, infrastructure="provisioned", signIn="available",
            signedOut=True, ownerAccess=True,
        )

    def refresh(self, s):
        prefix, linux = self.tools(self.release_dir)
        agent_argv = [*prefix, str(linux / "web2-host-agent-cli.ts"), "--action", "serve",
                      "--config", str(self.folder / "host-cfg/agent.json")]
        web_argv = [*prefix, str(linux / "web2-service-boot.ts"), str(self.state_dir / "service/install.json")]
        for name, state, pid, argv in (
            (AGENT, self.agent_state, 41, agent_argv),
            (ATTENDED, self.attended_state, 51, web_argv),
            (WEB, self.web_state, 61, web_argv),
        ):
            live = state == "active"
            self.units_info[name] = dict(
                Id=name, ActiveState=state, LoadState="loaded", User="pirate",
                MainPID=str(pid if live else 0),
                Job=self.web_job if name == WEB else "",
                NeedDaemonReload="no",
                ExecStart="{ path=" + argv[0] + " ; argv[]=" + " ".join(argv) + " ; ignore_errors=no ; }",
                ControlGroup="/system.slice/" + name if live else "",
                FragmentPath=str(self.system / name),
                DropInPaths=str(self.system / (WEB + ".d/site.conf")) if name == WEB else "",
            )
            group = self.groups / name
            group.mkdir(parents=True, exist_ok=True)
            (group / "cgroup.procs").write_text(str(pid) if live else "")
            process = self.proc / str(pid)
            descriptors = process / "fd"
            descriptors.mkdir(parents=True, exist_ok=True)
            for link in descriptors.iterdir():
                link.unlink()
            if not live:
                continue
            (process / "exe").unlink(missing_ok=True)
            (process / "exe").symlink_to(argv[0])
            (process / "cmdline").write_bytes(("\0".join(argv) + "\0").encode())
            (process / "status").write_text("Uid:\t1000\t1000\t1000\t1000\nGid:\t1000\t1000\t1000\t1000\n")
            if name != AGENT:
                for inode in (91, 92, 93):
                    (descriptors / str(inode)).symlink_to(f"socket:[{inode}]")
        rows = "header\n"
        if self.attended_state == "active" or self.web_state == "active":
            rows += "0: 0100007F:2255 peer 0A - - - 1000 - 91\n"
            rows += "1: 00000000:01BB peer 0A - - - 1000 - 92\n"
            rows += "2: 00000000:0050 peer 0A - - - 1000 - 93\n"
        (self.proc / "net/tcp").write_text(rows)

    def snapshot_for(self, s, orig_snapshot):
        self.refresh(s)
        return orig_snapshot(s, self.proc, self.groups, lambda user: (self.service_uid, 1000))

    def root(self, argv, **options):
        if argv == ["/usr/bin/systemctl", "daemon-reload"]:
            return 0, ""
        if argv[:2] == ["/usr/bin/systemctl", "enable"]:
            self.enabled_units.append(argv[2:])
            return 0, ""
        if argv == ["/usr/bin/systemctl", "is-enabled", WEB]:
            return (0 if self.web_enabled == "enabled" else 1), self.web_enabled
        if argv[:3] == ["/usr/bin/systemctl", "show", "--all"]:
            return 0, "\n".join(k + "=" + v for k, v in self.units_info[argv[-1]].items())
        if argv == ["/usr/bin/systemctl", "show", "--property=ActiveState", ATTENDED]:
            return 0, f"ActiveState={self.attended_state}\n"
        if argv[:2] == ["/usr/bin/systemctl", "is-active"]:
            unit = argv[2]
            state = self.agent_state if unit == AGENT else self.web_state if unit == WEB else self.attended_state
            return (0 if state == "active" else 3), state + "\n"
        if argv == ["/usr/bin/systemctl", "start", AGENT]:
            self.agent_state = "active"
            self.effects.append("start-agent")
            return 0, ""
        if argv == ["/usr/bin/systemctl", "start", WEB]:
            self.web_state = "active"
            self.effects.append("start-web")
            return 0, ""
        if argv == ["/usr/bin/systemctl", "kill", "--kill-whom=main", "--signal=SIGTERM", ATTENDED]:
            if self.fault == "before-stop":
                raise InterruptedError("interrupted_before_stop")
            self.attended_state = "inactive"
            self.effects.append("stop-attended")
            if self.fault == "after-stop":
                raise InterruptedError("interrupted_after_stop")
            return 0, ""
        if argv[0] == "/usr/bin/systemd-run":
            output = next(arg.split("file:", 1)[1] for arg in argv if arg.startswith("--property=StandardOutput=file:"))
            Path(output).write_text("Private pairing code: " + "X" * 43 + "\n")
            self.attended_state = "active"
            self.effects.append("attend")
            return 0, ""
        raise AssertionError(f"unexpected root command: {argv}")


class HostWatcherJoin(BASE["PrivateSetup"]):
    def test_full_join_lost_reply_authority_boot_and_reconnect(self):
        keys = SITE_TEST["issue"]()
        draft_dir = self.home / ".pirate-private-setup"
        # Prepare a shipment whose bootstrap-body.json pins the actual CLI + all 22 parts.
        probe_host = cli.Host()
        files = cli.Setup(probe_host, DRAFT).program()
        files["service-interface.json"] = BASE["digest"](
            runpy.run_path(str(LINUX.parents[1] / "installer/fixture.py"))["SERVICE"])
        body = json.dumps(dict(sourceHead=SOURCE_HEAD, files=files)).encode()
        (self.inbox / "bootstrap-body.json").write_bytes(body)
        index = json.loads((self.inbox / "shipment.json").read_bytes())
        index["files"]["bootstrap-body.json"] = dict(size=len(body), sha256=BASE["digest"](body))
        for name in index["files"]:
            (self.inbox / name).touch()
        data = json.dumps(index).encode()
        (self.inbox / "shipment.json").write_bytes(data)
        for file in self.inbox.iterdir():
            file.chmod(0o600)
        self.pin = BASE["digest"](data)

        # 1. Unprivileged draft via real launcher.
        self.invoke()
        self.pair()
        self.save(DRAFT)
        install_id = self.invoke(status=True)["installationId"]
        installer_info = dict(uid=os.getuid(), installationId=install_id, shipmentSha256=self.pin)

        # 2. Bind site via real cli.private_site with Ed25519 sign-in evidence.
        self.enterContext(patch.object(first, "ROOT_UID", os.getuid()))
        self.enterContext(patch.object(first, "listeners", lambda: []))
        self.enterContext(patch.object(cli, "SHARED_SERVICE", dict(origin="https://service.example", trust=keys["trust"])))

        controller_box = {}
        def observe_site(request):
            signed = SITE_TEST["issue"](request=request, keys=keys, change={})
            controller_box["controller"] = signed["body"]["controller"]
            return signed

        # First verify a host explicitly missing its watcher manager refuses shared setup immediately.
        bare = cli.Host()
        bare.setup = self.home / "bare-host"
        bare.library = self.home / "bare-lib"
        bare.setup_manager = None
        bare.check = lambda: None
        bare.identity = lambda: {}
        bare.resident = lambda: "pirate"
        bare.site_evidence = observe_site
        with self.assertRaises(cli.Stop) as proposed:
            cli.private_site(bare, draft_dir, os.getuid(), install_id, self.inbox, self.pin, SERVICE)
        self.assertEqual(str(proposed.exception), "awaiting_site_consent")
        bare_setup = cli.private_site(bare, draft_dir, os.getuid(), install_id, self.inbox, self.pin, SERVICE,
                                      confirmation=proposed.exception.report["confirmation"])
        with self.assertRaisesRegex(cli.Stop, "host_join_unavailable"):
            bare_setup.main()

        # 3. Full simulated host using real Host(Supervisor), real Setup, real locks.
        host = SimulatedHost(self.home / "machine", installer_info, controller_box["controller"])
        host.site_evidence = observe_site
        with self.assertRaises(cli.Stop) as proposed2:
            cli.private_site(host, draft_dir, os.getuid(), install_id, self.inbox, self.pin, SERVICE)
        self.assertEqual(str(proposed2.exception), "awaiting_site_consent")
        setup = cli.private_site(host, draft_dir, os.getuid(), install_id, self.inbox, self.pin, SERVICE,
                                 confirmation=proposed2.exception.report["confirmation"])

        # Seed durable pre-units steps as if compose/sign/provision finished, then run real install_units + arm_setup_start + attend.
        site_root = setup.root
        services_file = site_root / "shared-services.json"
        services_file.write_text('{"songEngagement":{"requested":true,"veryAppId":"app-1"}}')
        services_sha = hashlib.sha256(services_file.read_bytes()).hexdigest()
        host_cfg = host.folder / "host-cfg"
        host_cfg.mkdir(parents=True, exist_ok=True)
        identities = dict(communityId=COMMUNITY, addresses=dict(publisher=PUBLISHER))
        saved_compose = dict(
            review=dict(
                installationId=SITE, origin="https://community.example", communityId=COMMUNITY,
                sourceHead=SOURCE_HEAD, artifactDigest=ARTIFACT, addresses=identities["addresses"],
                features=["telegram"], issuerDigest=ISSUER_DIGEST, servicesSha256=services_sha,
                provisionSha256=PROVISION_SHA,
                funding=[dict(name="publisher", address=PUBLISHER, minimumWei="1000000000000000")],
                serverIpv4="203.0.113.9", signingOrigin="https://community.example",
            ),
            files={"provision.json": PROVISION_SHA},
        )
        host.saved = saved_compose

        # Compute real consent digest via real Setup.shared_consent.
        with setup.site_lock():
            setup.recorded(adopt=False)
            setup.done.update(
                shipment=self.pin,
                verify=dict(action="verify", shipmentSha256=self.pin,
                            release=str(host.release_dir), plans=str(host.state_dir / "plans")),
                clear=True, tools=str(host.release_dir), image=True, folders=True,
                engine=dict(gid=1001),
                issuer=dict(issuerDigest=ISSUER_DIGEST),
                identities=dict(identities=identities),
                measure=True, install=True,
                recognition=dict(servicesSha256=services_sha, checkedSha256=PROVISION_SHA),
                prepare=dict(host=str(host_cfg), commitment=COMMITMENT),
                review=COMMITMENT,
                signed=True,
                temporary_agent=["--agent"],
                provisioned=dict(unitName=WEB, emittedUnitPath=str(host.emitted_web),
                                 unitSha256=hashlib.sha256(host.web_unit_bytes).hexdigest(),
                                 installation=str(host.state_dir / "service/install.json")),
                credential=dict(ref="service-auth"),
                agent_unit=dict(unitName=AGENT, emittedUnitPath=str(host.emitted_agent),
                                unitSha256=hashlib.sha256(host.agent_unit_bytes).hexdigest()),
                ready=True,
            )
            setup.saved = saved_compose
            setup.shared_proof = setup.done["recognition"]
            setup.shared_settings(None)
            with self.assertRaises(cli.Stop) as consent_stop:
                setup.shared_consent(COMMITMENT)
            self.assertEqual(str(consent_stop.exception), "awaiting_setup_consent")
            consent_digest = setup.done["consent"]
            setup.save("ready", True)
            setup.sync_steps()

        # Patch only the external Node CLI calls, state_owner, updates, and snapshot adapter; keep real Setup, Supervisor, Watcher, local, start.
        def fake_node(self_setup, script, *args, **kwargs):
            if script == "web2-host-agent-cli.ts" and "verify-unit" in args:
                return dict(self_setup.done["agent_unit"])
            if script == "web2-host-compose-cli.ts" and "funding" in args:
                return host.funding_rows
            if script == "web2-host-inspect-cli.ts":
                active_pid = 51 if host.attended_state == "active" else 61 if host.web_state == "active" else None
                op = "web2-service-" + ("a" if host.attended_state == "active" else "b") * 36
                lease = (dict(present=True, ownerKind="web2-service", installationIdMatch=True, operationId=op,
                              holder=dict(lifetime="alive", uid=1000, hostPid=active_pid))
                         if active_pid else dict(present=False))
                ops = [dict(installationIdMatch=True, operationId=op, holder=lease["holder"])] if active_pid else []
                report = dict(
                    schema="pirate.web2-host-inspect/1", readOnly=True,
                    installation=dict(origin="https://community.example", installationId=SITE,
                                      communityId=COMMUNITY, releaseSourceHead=SOURCE_HEAD,
                                      releaseArtifactDigest=ARTIFACT, generation=1,
                                      configurationRevision=dict(activeRevision=1, planRevision=1, source="web2-original.json")),
                    publisher=dict(address=PUBLISHER),
                    policy=dict(activeAtInspection=True, admission=dict(activeAtInspection=True)),
                    journals=dict(
                        upgradeJournal=dict(present=False), restoreJournal=dict(present=False),
                        wizardOriginal=dict(present=True, initializedMarkerPresent=True, markerValid=True,
                                            phase="running", registrationState="consumed", hasReselection=False),
                    ),
                    leases=dict(controlLock=lease, operationLeases=ops, maintenanceGuard=dict(present=False)),
                    ownerWindow=dict(activationGrant=dict(present=True, status="active",
                                                          managedProfileGeneration=1, validFrom=100, expiresAt=200)),
                    application=dict(status="no_open_stop" if active_pid else "not_running", failure=None),
                )
                if host.inspect_override:
                    host.inspect_override(report)
                return report
            if script == "web2-managed-delivery-cli.ts":
                return host.readback
            raise AssertionError(f"unexpected node call: {script} {args}")

        self.enterContext(patch.object(cli.Setup, "node", fake_node))
        self.enterContext(patch.object(cli.Setup, "state_owner", lambda self_setup: SITE))
        self.enterContext(patch.object(cli.Setup, "owned", lambda self_setup, adopt=True: None))
        def fake_compose(self_setup):
            self_setup.host = host_cfg
            return saved_compose

        self.enterContext(patch.object(cli.Setup, "compose", fake_compose))
        self.enterContext(patch.object(cli.Setup, "space", lambda self_setup: None))
        self.enterContext(patch.object(cli.Setup, "together", lambda self_setup, *a: None))
        self.enterContext(patch.object(cli.Setup, "check_names", lambda self_setup: None))
        self.enterContext(patch.object(cli.Setup, "ens", lambda self_setup: None))
        self.enterContext(patch.object(cli.Setup, "updates", create=True))
        self.enterContext(patch.object(host.updates, "write_rules", lambda *a: None))
        self.enterContext(patch.object(host.updates, "release", lambda *a: None))
        orig_snapshot = machine.snapshot
        self.enterContext(patch.object(machine, "snapshot", lambda s: host.snapshot_for(s, orig_snapshot)))

        # Run real install_units for shared setup first (via Setup.main) and check only agent is enabled, NOT web!
        # First verify non-shared install_units still enables BOTH agent and web (unrelated installations unchanged).
        plain_host = SimulatedHost(self.home / "plain", installer_info, controller_box["controller"])
        plain_setup = cli.Setup(plain_host, dict(
            hostname="plain.example", serverIpv4="203.0.113.11", features=[], drawingSender=False,
            serviceUser="pirate", ports=dict(front=8789, inner=8790),
            shipment=dict(directory=str(self.inbox), sha256=self.pin),
        ))
        plain_setup.release, plain_setup.state, plain_setup.host = plain_host.release_dir, plain_host.state_dir, plain_host.folder / "host-cfg"
        plain_setup.done.update(
            agent_unit=dict(unitName=plain_setup.units["agent"], emittedUnitPath=str(plain_host.emitted_agent),
                            unitSha256=hashlib.sha256(plain_host.agent_unit_bytes).hexdigest()),
            provisioned=dict(unitName=plain_setup.units["web"], emittedUnitPath=str(plain_host.emitted_web),
                             unitSha256=hashlib.sha256(plain_host.web_unit_bytes).hexdigest()),
        )
        plain_setup.install_units()
        self.assertEqual(plain_host.enabled_units, [[plain_setup.units["agent"], plain_setup.units["web"]]])

        # Now run shared Setup.main(): install_units runs first, then arm_setup_start.
        # Prepare host.review once site.conf exists (or compute its exact sha256).
        drop_bytes = f"[Service]\nEnvironment=HOME={host.state_dir}\n".encode()
        host.review = dict(
            installer=installer_info, installationId=SITE, origin="https://community.example",
            controller=controller_box["controller"], commitment=COMMITMENT, consent=consent_digest,
            communityId=COMMUNITY, publisher=PUBLISHER, releaseSourceHead=SOURCE_HEAD,
            releaseArtifactDigest=ARTIFACT, dropSha256=hashlib.sha256(drop_bytes).hexdigest(),
            funding=saved_compose["review"]["funding"], signedReviewSha256=start.digest(saved_compose),
        )
        attached = dict(activationDigest=ACTIVATION_DIGEST, handbackDigest=RECEIPT_HEX, sealDigest=RECEIPT_HEX)
        host.receipt = dict(
            installationId=SITE, origin="https://community.example", communityId=COMMUNITY,
            releaseSourceHead=SOURCE_HEAD, releaseArtifactDigest=ARTIFACT,
            publisher=PUBLISHER, controller=controller_box["controller"], commitment=COMMITMENT,
            chainId=6343, revision=1, planDigest=PLAN_DIGEST, activationDigest=ACTIVATION_DIGEST,
            practiceDigest=None, grant=dict(validFrom=100, expiresAt=200),
            delivery=host.readback, attached=attached, healthy=attached,
            authority=host.current_authority.copy(),
        )

        # Auto-enabled web unit is refused at arm_setup_start.
        host.web_enabled = "enabled"
        with self.assertRaisesRegex(cli.Stop, "unguarded_permanent_unit"):
            with redirect_stdout(io.StringIO()):
                setup.main()
        # Shared install_units enabled ONLY agent, never web.
        self.assertEqual(host.enabled_units, [[AGENT]])
        self.assertEqual(host.register_calls, 0)
        self.assertFalse((host.setup / "watcher.json").exists())
        host.web_enabled = "disabled"

        # 4. Lost manager reply on register(), then resume via real cli.private_site(..., resume=True) + setup.main().
        host.lost_register = True
        with self.assertRaises(InterruptedError):
            with redirect_stdout(io.StringIO()):
                setup.main()
        self.assertTrue((host.setup / "watcher.json").exists())
        self.assertEqual(host.register_calls, 1)
        self.assertEqual(host.effects, [])

        host.lost_register = False
        resumed = cli.private_site(host, draft_dir, os.getuid(), install_id, self.inbox, self.pin, SERVICE, resume=True)
        with redirect_stdout(io.StringIO()):
            resumed.main()
        self.assertEqual(host.register_calls, 1)  # Reconciled by readback, never registered twice.
        self.assertEqual(host.reconcile_calls, 1)
        self.assertEqual(host.effects, ["start-agent", "attend"])
        self.assertEqual(host.attended_state, "active")

        # 5. Absent listener while watcher.json exists: first_run refuses, no second launcher fallback!
        channel_path = self.home / "watcher-run/reopen.sock"
        self.enterContext(patch.object(local, "CHANNEL", str(channel_path)))
        self.enterContext(patch.object(Path, "home", classmethod(lambda cls: self.home)))
        with self.assertRaisesRegex(cli.Stop, first.UNSAFE):
            first.private_setup(["--private-setup-status", str(self.inbox), self.pin, SERVICE], host)
        with self.assertRaisesRegex(cli.Stop, first.UNSAFE):
            first.private_setup(["--private-setup", str(self.inbox), self.pin, SERVICE, "--resume", install_id], host)

        # 6. Altered registration and auto-enabled web refused by real Watcher.
        watcher = cli.setup_watcher(host)
        known_pin = host.registration
        host.registration = "0" * 64
        with self.assertRaisesRegex(cli.Stop, "watcher_binding_changed"):
            watcher.tick()
        host.registration = known_pin
        host.web_enabled = "enabled"
        with self.assertRaisesRegex(cli.Stop, "unguarded_permanent_unit"):
            watcher.tick()
        host.web_enabled = "disabled"

        # 7. Pending effects and zero publisher balance.
        host.activation_state = "activation_pending"
        self.assertEqual(watcher.tick(), "activation_pending")
        host.activation_state = "confirmed"
        for field, bad in (("pending", True), ("controller", PUBLISHER),
                           ("custodyBindingDigest", "0" * 64), ("registrationDigest", "0" * 64)):
            old = host.current_authority[field]
            host.current_authority[field] = bad
            with self.assertRaisesRegex(cli.Stop, "activation_authority_changed"):
                watcher.tick()
            host.current_authority[field] = old
        # Zero publisher balance blocks cutover even with confirmed activation and valid authority.
        with self.assertRaisesRegex(cli.Stop, "balance_unconfirmed"):
            watcher.tick()

        # 8. Pending activation cannot restart the Wizard. A confirmation
        # request must also agree with the independently read authority.
        host.attended_state = "inactive"
        host.boot = "2" * 32
        host.activation_state = "activation_pending"
        self.assertEqual(watcher.tick(), "activation_pending")
        host.activation_state = "confirmation_required"
        with self.assertRaisesRegex(cli.Stop, "activation_authority_changed"):
            watcher.tick()
        self.assertEqual(host.effects, ["start-agent", "attend"])

        # Registration settled before the first top-up. The status verifier
        # routes this back to the Wizard with no publishing grant yet.
        host.current_authority["pending"] = True
        with self.assertRaisesRegex(cli.Stop, "activation_authority_changed"):
            watcher.tick()  # The inspected grant still contradicts the request.
        host.inspect_override = lambda report: report["ownerWindow"].update(
            activationGrant=dict(present=False, status="absent"))
        with patch.dict(host.current_authority, publisher=host.current_authority["controller"]):
            with self.assertRaisesRegex(cli.Stop, "activation_authority_changed"):
                watcher.tick()
        with patch.dict(host.funding_rows[0], address=DRAWING):
            with self.assertRaisesRegex(cli.Stop, "balance_unconfirmed"):
                watcher.tick()
        self.assertEqual(host.effects, ["start-agent", "attend"])
        self.assertEqual(watcher.tick(), "confirmation_required")
        self.assertEqual(host.attended_state, "active")
        self.assertEqual(host.web_state, "inactive")
        self.assertEqual(host.effects, ["start-agent", "attend", "attend"])
        host.funding_rows[0].update(balanceWei="2000000000000000", funded=True)
        host.attended_state = "inactive"
        host.boot = "4" * 32
        self.assertEqual(watcher.tick(), "confirmation_required")
        self.assertEqual(host.attended_state, "active")
        host.current_authority["pending"] = False
        host.inspect_override = None

        # 9. Interrupted stop blocks reconnect and unrequested web start.
        host.activation_state = "confirmed"
        host.fault = "before-stop"
        with self.assertRaises(InterruptedError):
            watcher.tick()
        host.fault = None
        host.attended_state, host.web_state = "inactive", "active"
        with self.assertRaisesRegex(cli.Stop, "start_state_conflict"):
            watcher.tick()
        host.attended_state, host.web_state = "active", "inactive"

        # 10. Real Watcher.serve() with wake pipe + real first_run reconnect + refusal of other accounts + boot!
        def deliver_owner(program, request):
            program.RUN = host.setup / "open"
            program.own = lambda path: path.mkdir(parents=True, exist_ok=True)
            program.write = lambda path, text, *args: path.write_text(text)

            def send(port):
                self.assertEqual(port, 8789)
                row = json.loads((program.RUN / SITE / "request.json").read_bytes())
                host.links.append(row)
                return dict(codeSha256=row["codeSha256"], localhost=True, expiresAt=(host.now + 60) * 1000)

            return orig_owner_request(program, request, send)

        orig_owner_request = local.owner_request
        self.enterContext(patch.object(local, "owner_request", deliver_owner))

        # Only adapt the client-side root-UID assertion to os.getuid() for unprivileged test;
        # the server side (local.handle) still uses real kernel SO_PEERCRED unmodified!
        real_peer_uid = local.peer_uid
        def client_request(mode, pin, installation):
            with socket.socket(socket.AF_UNIX, socket.SOCK_SEQPACKET) as channel:
                channel.settimeout(10)
                channel.connect(local.CHANNEL)
                self.assertEqual(real_peer_uid(channel), os.getuid())
                channel.sendall(json.dumps([mode, pin, installation]).encode())
                data = channel.recv(4097)
                if not (0 < len(data) <= 4096):
                    raise cli.Stop("pending_operation_conflict")
                answer = json.loads(data)
                if mode == local.STATUS:
                    return json.dumps(answer)
                return answer

        self.enterContext(patch.object(local, "request", client_request))

        reader, writer = os.pipe()
        results = Queue()
        def run_serve():
            try:
                cli.setup_watcher(host).serve(reader, results.put)
            except Exception as error:
                results.put(error)

        thread = threading.Thread(target=run_serve, daemon=True)
        thread.start()
        try:
            # First tick completes cutover (stops attended, starts permanent web, verifies public).
            self.assertEqual(results.get(timeout=10), "permanent_ready")
            self.assertEqual(host.web_state, "active")
            self.assertEqual(host.attended_state, "inactive")

            # Once permanentStart exists, ordinary Setup.main() is permanently refused.
            with self.assertRaisesRegex(cli.Stop, "pending_operation_conflict"):
                cli.private_site(host, draft_dir, os.getuid(), install_id, self.inbox, self.pin, SERVICE, resume=True).main()

            # Real first_run.launch status and resume over real Unix SOCK_SEQPACKET channel!
            buf = io.StringIO()
            with redirect_stdout(buf):
                self.assertEqual(first.private_setup(["--private-setup-status", str(self.inbox), self.pin, SERVICE], host), 0)
            status_out = json.loads(buf.getvalue())
            self.assertEqual(status_out["installationId"], install_id)
            self.assertEqual(status_out["uid"], os.getuid())
            self.assertEqual(status_out["shipmentSha256"], self.pin)
            self.assertEqual([r["port"] for r in status_out["listeners"]], [80, 443])

            buf = io.StringIO()
            with redirect_stdout(buf):
                self.assertEqual(first.private_setup(["--private-setup", str(self.inbox), self.pin, SERVICE, "--resume", install_id], host), 0)
            link1 = buf.getvalue().strip()
            self.assertRegex(link1, r"^http://localhost:8789/#[A-Za-z0-9_-]{43}$")

            # Installed --inspect stays closed.
            with self.assertRaisesRegex(cli.Stop, "pending_operation_conflict"):
                first.private_setup(["--private-setup", str(self.inbox), self.pin, SERVICE, "--inspect", install_id], host)

            # Refusal of other accounts (UID mismatch against real kernel SO_PEERCRED), wrong shipment, wrong draft.
            for mode, bad_pin, bad_id in (
                ("--resume", "0" * 64, install_id),
                ("--resume", self.pin, "0" * 32),
            ):
                with self.assertRaisesRegex(cli.Stop, "pending_operation_conflict"):
                    client_request(mode, bad_pin, bad_id)
            host.review["installer"]["uid"] = os.getuid() + 1
            with self.assertRaisesRegex(cli.Stop, "pending_operation_conflict"):
                client_request("--resume", self.pin, install_id)
            host.review["installer"]["uid"] = os.getuid()
            self.assertEqual(len(host.links), 1)

            # Post-cutover reboot: new boot_id restarts permanent web and reconnect issues a fresh owner link.
            host.web_state = "inactive"
            host.boot = "3" * 32
            os.write(writer, b"w")
            self.assertEqual(results.get(timeout=10), "permanent_ready")
            self.assertEqual(host.web_state, "active")

            buf = io.StringIO()
            with redirect_stdout(buf):
                self.assertEqual(first.private_setup(["--private-setup", str(self.inbox), self.pin, SERVICE, "--resume", install_id], host), 0)
            link2 = buf.getvalue().strip()
            self.assertRegex(link2, r"^http://localhost:8789/#[A-Za-z0-9_-]{43}$")
            self.assertNotEqual(link1, link2)
            self.assertEqual(len(host.links), 2)
        finally:
            os.close(writer)
            thread.join(timeout=10)
            os.close(reader)
        self.assertFalse(thread.is_alive())
        self.assertFalse(os.path.lexists(channel_path))

        # Same-boot unexpected web stop refuses automatic restart.
        host.web_state = "inactive"
        with self.assertRaisesRegex(cli.Stop, "start_state_conflict"):
            cli.setup_watcher(host).tick()

    def test_stock_host_real_manager_and_hooks_through_cli(self):
        """Exercise an UNSUBCLASSED stock cli.Host() through Setup.main(),
        SystemdWatcherManager, stock Host.verified/authority/activation/public/clock,
        genuine product-produced records, real Node CLIs, real local TLS/HTTPS +
        actual startPairedOperator proxy, recovery, and --setup-watcher CLI entry."""
        repo_root = LINUX.parents[1]
        tsx_loader = repo_root / "apps/community-wizard/node_modules/tsx/dist/loader.mjs"

        def thaw_tree(root_path):
            if not root_path.exists():
                return
            for cur, dirs, files in os.walk(root_path):
                try:
                    os.chmod(cur, 0o755)
                except OSError:
                    pass
                for name in files:
                    try:
                        os.chmod(os.path.join(cur, name), 0o644)
                    except OSError:
                        pass

        def free_port():
            with socket.socket() as sock:
                sock.bind(("127.0.0.1", 0))
                return sock.getsockname()[1]

        def make_tls_material(directory, cn):
            ca_key, ca_crt = directory / f"ca-{cn}.key", directory / f"ca-{cn}.crt"
            srv_key, srv_csr, srv_crt = directory / f"srv-{cn}.key", directory / f"srv-{cn}.csr", directory / f"srv-{cn}.crt"
            ext = directory / f"ext-{cn}.cnf"
            ext.write_text(f"subjectAltName=DNS:{cn}\nextendedKeyUsage=serverAuth\n")
            subprocess.run(
                ["/usr/bin/openssl", "req", "-x509", "-newkey", "rsa:2048", "-nodes",
                 "-keyout", str(ca_key), "-out", str(ca_crt), "-days", "2", "-subj", f"/CN=Test CA {cn}"],
                check=True, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
            )
            subprocess.run(
                ["/usr/bin/openssl", "req", "-newkey", "rsa:2048", "-nodes",
                 "-keyout", str(srv_key), "-out", str(srv_csr), "-subj", f"/CN={cn}"],
                check=True, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
            )
            subprocess.run(
                ["/usr/bin/openssl", "x509", "-req", "-in", str(srv_csr),
                 "-CA", str(ca_crt), "-CAkey", str(ca_key), "-CAcreateserial",
                 "-out", str(srv_crt), "-days", "2", "-extfile", str(ext)],
                check=True, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
            )
            return ca_crt, srv_crt, srv_key

        paired_proxy_runner = """
import { createServer } from "node:http";
import { randomBytes } from "node:crypto";
import { startPairedOperator } from "./deploy/linux/bootstrap-local-target.ts";
const opts = JSON.parse(process.argv[1]);
const paired = await startPairedOperator({
  installationId: opts.installationId,
  frontPort: opts.frontPort,
  innerPort: opts.innerPort,
  setup: "linux-web2",
  siteRuns: true,
  pairingSecret: randomBytes(32),
  pairingNonceDirectory: opts.nonceDir,
  ownerLink: () => { throw new Error("owner_link_no_request"); },
  assertHeld: async () => {},
  createRuntime: async () => {
    const server = createServer((_req, res) => {
      res.writeHead(200, { "Content-Type": "application/json" }).end('{"ok":true}');
    });
    return {
      server,
      listen: (port) => new Promise((resolve, reject) => {
        server.once("error", reject);
        server.listen(port, "127.0.0.1", resolve);
      }),
      close: () => new Promise((resolve) => server.close(() => resolve())),
    };
  },
});
console.log(JSON.stringify({ ready: true, frontPort: opts.frontPort }));
process.stdin.resume();
process.stdin.on("end", async () => { await paired.close(); process.exit(0); });
"""

        node_bin = shutil.which("node")
        if not node_bin:
            nvm = Path.home() / ".nvm/versions/node"
            if nvm.is_dir():
                for entry in sorted(nvm.iterdir(), reverse=True):
                    cand = entry / "bin/node"
                    if cand.is_file():
                        node_bin = str(cand)
                        break
        self.assertIsNotNone(node_bin, "node binary required")

        now_sec = int(time.time())
        hostname = "community.example"
        stock_draft = dict(DRAFT, features=[])
        fixture_root = self.home / "stock-fixture"
        fixture_root.mkdir(mode=0o700, parents=True, exist_ok=True)
        clean_env = {k: v for k, v in os.environ.items() if k not in ("NODE_PATH", "NODE_OPTIONS")}
        # Keep a real signed consumed-registration-before-topup snapshot as well as
        # the reconciled, first-grant-imported, and applied cutover fixture.
        build_stages = r"""
import { createActivationFixture } from "./test/web2-setup-activation-fixture.ts";
import { cp } from "node:fs/promises";
import { join } from "node:path";
const f = await createActivationFixture(JSON.parse(process.argv[2]));
try {
  await f.writeInstalledPlanAndAdmission();
  for (const dir of ["plans", "admission", "wizard", "first-grant"])
    await cp(join(f.stateDir, dir), join(f.root, dir), {recursive:true});
  await f.exercisePublisherTopup(async () => {});
  await f.runFirstGrantImport();
  await f.writePublishingActivationRestarting();
  await f.writePublishingActivationApplied();
  const {releaseRoot, runtimeDir, expected, serviceUser, stateDir, keysDir, emittedUnitPath, unitSha256,
         communityConfig, profileHash, installationFile, managedInputsFile} = f;
  process.stdout.write(JSON.stringify({releaseRoot, runtimeDir, expected, serviceUser, stateDir, keysDir,
    emittedUnitPath, unitSha256, communityConfig, profileHash, installationFile, managedInputsFile, planId:f.plan.planId}));
} finally { await f.close(); }
"""
        built = subprocess.run(
            [node_bin, "-e", build_stages, node_bin, json.dumps(dict(
                root=str(fixture_root), hostname=hostname, serverIpv4=stock_draft["serverIpv4"],
                nowSec=now_sec, emitSystemd=True, keepRuntimeDir=True,
                publisherTopup="consumed", installBeforeRegistration=True))],
            cwd=str(repo_root), env=clean_env, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True, timeout=180,
        )
        self.assertEqual(built.returncode, 0, f"fixture builder failed: {built.stderr}\n{built.stdout}")
        info = json.loads(built.stdout)
        release_dir = Path(info["releaseRoot"])
        self.addCleanup(lambda: thaw_tree(release_dir))
        self.addCleanup(lambda: shutil.rmtree(info["runtimeDir"], ignore_errors=True))
        exp = info["expected"]
        service_user = info["serviceUser"]
        state_dir = Path(info["stateDir"])
        control_dir = state_dir / "control"
        self.assertFalse((control_dir / "activation-authority.json").exists())
        self.assertFalse((control_dir / "activation-proof.json").exists())

        keys = SITE_TEST["issue"]()
        draft_dir = self.home / ".pirate-private-setup"
        probe_host = cli.Host()
        files = cli.Setup(probe_host, stock_draft).program()
        files["service-interface.json"] = BASE["digest"](
            runpy.run_path(str(repo_root / "installer/fixture.py"))["SERVICE"])
        body = json.dumps(dict(sourceHead=exp["releaseSourceHead"], files=files)).encode()
        (self.inbox / "bootstrap-body.json").write_bytes(body)
        index = json.loads((self.inbox / "shipment.json").read_bytes())
        index["files"]["bootstrap-body.json"] = dict(size=len(body), sha256=BASE["digest"](body))
        for name in index["files"]:
            (self.inbox / name).touch()
        data = json.dumps(index).encode()
        (self.inbox / "shipment.json").write_bytes(data)
        for file in self.inbox.iterdir():
            file.chmod(0o600)
        self.pin = BASE["digest"](data)

        self.invoke()
        self.pair()
        self.save(stock_draft)
        install_id = self.invoke(status=True)["installationId"]

        self.enterContext(patch.object(first, "ROOT_UID", os.getuid()))
        self.enterContext(patch.object(first, "listeners", lambda: []))
        self.enterContext(patch.object(cli, "SHARED_SERVICE", dict(origin="https://service.example", trust=keys["trust"])))

        # Unsubclassed stock cli.Host()! Confirm real setup_manager & all 6 hooks exist natively.
        stock = cli.Host()
        folder = (self.home / "stock-machine").resolve()
        stock.setup = folder / "host"
        stock.keys = Path(info["keysDir"])
        stock.library = folder / "library"
        stock.runtime = folder / "run"
        stock.system = folder / "system"
        stock.commands = folder / "commands"
        proc_dir = folder / "proc"
        groups_dir = folder / "groups"
        host_cfg = folder / "host-cfg"
        for d in (stock.library, stock.runtime, stock.system, stock.commands):
            d.mkdir(parents=True, exist_ok=True)
            d.chmod(0o755)
        for d in (proc_dir / "net", groups_dir, host_cfg):
            d.mkdir(parents=True, exist_ok=True)
        open_bytes = (LINUX / "web2-upgrade-host/open.py").read_bytes()
        open_target = release_dir / "source/deploy/linux/web2-upgrade-host/open.py"
        if not open_target.exists():
            os.chmod(release_dir / "source/deploy/linux", 0o755)
            open_target.parent.mkdir(parents=True, exist_ok=True)
            open_target.write_bytes(open_bytes)
        (stock.commands / "community-open").write_bytes(open_bytes)
        (stock.commands / "community-open").chmod(0o755)
        (state_dir / "installation-owner.json").write_text(
            json.dumps({"schema": "pirate.web2-state-owner/1", "installationId": SITE}) + "\n"
        )
        (state_dir / "installation-owner.json").chmod(0o600)

        emitted_web = Path(info["emittedUnitPath"])
        web_unit_sha = info["unitSha256"]
        emitted_agent = folder / "emitted-agent.service"
        agent_unit_bytes = f"[Unit]\n[Service]\nUser={service_user}\nExecStart=/bin/true\n".encode()
        emitted_agent.write_bytes(agent_unit_bytes)

        # Verify stock Host passes Watcher.__init__ natively without any hand-attached hooks!
        self.assertIsNotNone(cli.setup_watcher(stock))

        # Start real local TLS/HTTPS server and actual startPairedOperator proxy on loopback (zero ambient network).
        ca_crt, srv_crt, srv_key = make_tls_material(folder, hostname)
        stock.public_ca = ca_crt
        public_box = dict(health_status=503)

        class LocalSiteHandler(BaseHTTPRequestHandler):
            def log_message(self, fmt, *args):
                pass

            def _send_json(self, code, obj):
                payload = json.dumps(obj).encode("utf-8")
                self.send_response(code)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(payload)))
                self.end_headers()
                self.wfile.write(payload)

            def do_GET(self):
                if self.path == "/.well-known/pirate-community.json":
                    self._send_json(200, info["communityConfig"])
                elif self.path == "/health":
                    if public_box["health_status"] != 200:
                        self._send_json(public_box["health_status"], {"error": "warming_up"})
                    else:
                        self._send_json(200, {
                            "schema": "pirate.community-application/1",
                            "planId": info["planId"],
                            "profileHash": info["profileHash"],
                            "infrastructure": "provisioned",
                            "signIn": "available",
                        })
                elif self.path == "/api/public/community":
                    self._send_json(200, {
                        "communityId": exp["communityId"],
                        "name": info["communityConfig"]["app"]["label"],
                        "posts": [],
                    })
                elif self.path == "/api/feed":
                    self._send_json(200, {
                        "schema": "pirate.community-feed/1",
                        "communityId": exp["communityId"],
                        "posts": [],
                    })
                else:
                    self._send_json(404, {"error": "not_found"})

        https_srv = ThreadingHTTPServer(("127.0.0.1", 0), LocalSiteHandler)
        ssl_ctx = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
        ssl_ctx.load_cert_chain(certfile=str(srv_crt), keyfile=str(srv_key))
        https_srv.socket = ssl_ctx.wrap_socket(https_srv.socket, server_side=True)
        https_port = https_srv.server_address[1]
        https_thread = threading.Thread(target=https_srv.serve_forever, daemon=True)
        https_thread.start()
        self.addCleanup(lambda: (https_srv.shutdown(), https_srv.server_close(), https_thread.join(timeout=5)))

        nonce_dir = folder / "paired-nonces"
        nonce_dir.mkdir(mode=0o700, parents=True, exist_ok=True)
        proxy_payload = json.dumps({
            "installationId": SITE,
            "frontPort": 8789,
            "innerPort": free_port(),
            "nonceDir": str(nonce_dir),
        })
        proxy_proc = subprocess.Popen(
            [node_bin, "--input-type=module", "-e", paired_proxy_runner, proxy_payload],
            cwd=str(repo_root), stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True,
        )
        ready_line = proxy_proc.stdout.readline()
        if not ready_line or json.loads(ready_line).get("ready") is not True:
            self.fail(f"startPairedOperator failed: {proxy_proc.stderr.read()}")

        def stop_proxy():
            try:
                proxy_proc.stdin.close()
            except OSError:
                pass
            try:
                proxy_proc.wait(timeout=5)
            except subprocess.TimeoutExpired:
                proxy_proc.kill()
                proxy_proc.wait()
            for stream in (proxy_proc.stdout, proxy_proc.stderr):
                try:
                    stream.close()
                except OSError:
                    pass

        self.addCleanup(stop_proxy)

        live_pid = os.getpid()
        stat_fields = Path(f"/proc/{live_pid}/stat").read_text(encoding="utf-8").rpartition(")")[2].strip().split()
        live_holder = dict(
            hostPid=live_pid,
            hostStartTicks=stat_fields[19],
            hostGroup=int(stat_fields[2]),
            hostSession=int(stat_fields[3]),
            uid=os.getuid(),
            pidNamespace=os.readlink(f"/proc/{live_pid}/ns/pid"),
            networkNamespace=os.readlink(f"/proc/{live_pid}/ns/net"),
        )

        def write_live_lease(op_id, boot_id):
            for entry in list(control_dir.iterdir()):
                if entry.is_dir() and entry.name.startswith("service-boot-"):
                    shutil.rmtree(entry)
            lock_path = control_dir / "active-web2-service.json"
            lock_path.write_text(json.dumps(dict(
                schema="pirate.web2-service-control-lock/1",
                installationId=SITE,
                operationId=op_id,
                ownerKind="web2-service",
                bootId=boot_id,
                holder=live_holder,
            )) + "\n")
            lock_path.chmod(0o600)
            bdir = control_dir / f"service-boot-{op_id[-12:]}"
            bdir.mkdir(mode=0o700, exist_ok=True)
            op_path = bdir / "active-operation.json"
            op_path.write_text(json.dumps(dict(
                schema="pirate.local-operation-lease/1",
                installationId=SITE,
                operationId=op_id,
                holder=live_holder,
                metadata={"kind": "web2-service-control"},
            )) + "\n")
            op_path.chmod(0o600)

        def clear_live_lease():
            (control_dir / "active-web2-service.json").unlink(missing_ok=True)
            for entry in list(control_dir.iterdir()):
                if entry.is_dir() and entry.name.startswith("service-boot-"):
                    shutil.rmtree(entry)

        state_box = dict(
            agent="inactive", attended="inactive", web="inactive",
            enabled_watcher=False, boot="1" * 32,
            attended_op="web2-service-" + "a" * 36,
            web_op="web2-service-" + "b" * 36,
        )
        units_info = {}

        def node_tools(_rel):
            return [node_bin, "--import", str(tsx_loader)], LINUX

        def refresh_proc():
            prefix, linux = node_tools(release_dir)
            agent_argv = [*prefix, str(linux / "web2-host-agent-cli.ts"), "--action", "serve",
                          "--config", str(host_cfg / "agent.json")]
            web_argv = [*prefix, str(linux / "web2-service-boot.ts"), info["installationFile"]]
            for name, st, pid, argv in (
                (AGENT, state_box["agent"], 41, agent_argv),
                (ATTENDED, state_box["attended"], live_pid if state_box["attended"] == "active" else 51, web_argv),
                (WEB, state_box["web"], live_pid if state_box["web"] == "active" else 61, web_argv),
            ):
                live = st == "active"
                units_info[name] = dict(
                    Id=name, ActiveState=st, LoadState="loaded", User=service_user,
                    MainPID=str(pid if live else 0), Job="", NeedDaemonReload="no",
                    ExecStart="{ path=" + argv[0] + " ; argv[]=" + " ".join(argv) + " ; ignore_errors=no ; }",
                    ControlGroup="/system.slice/" + name if live else "",
                    FragmentPath=str(stock.system / name),
                    DropInPaths=str(stock.system / (WEB + ".d/site.conf")) if name == WEB else "",
                )
                grp = groups_dir / name
                grp.mkdir(parents=True, exist_ok=True)
                (grp / "cgroup.procs").write_text(str(pid) if live else "")
                pdir = proc_dir / str(pid)
                fds = pdir / "fd"
                fds.mkdir(parents=True, exist_ok=True)
                for link in fds.iterdir():
                    link.unlink()
                if not live:
                    continue
                (pdir / "exe").unlink(missing_ok=True)
                (pdir / "exe").symlink_to(argv[0])
                (pdir / "cmdline").write_bytes(("\0".join(argv) + "\0").encode())
                (pdir / "status").write_text("Uid:\t1000\t1000\t1000\t1000\nGid:\t1000\t1000\t1000\t1000\n")
                if name != AGENT:
                    for inode in (91, 92, 93):
                        (fds / str(inode)).symlink_to(f"socket:[{inode}]")
            rows = "header\n"
            if state_box["attended"] == "active" or state_box["web"] == "active":
                rows += "0: 0100007F:2255 peer 0A - - - 1000 - 91\n"
                rows += "1: 00000000:01BB peer 0A - - - 1000 - 92\n"
                rows += "2: 00000000:0050 peer 0A - - - 1000 - 93\n"
            (proc_dir / "net/tcp").write_text(rows)

        orig_run = cli.Host.run

        publisher = dict(name="publisher", address=exp["publisher"], minimumWei="100000000000000",
                         balanceWei="0", funded=False, chainId=6343)

        stock.setup_manager.proc = proc_dir
        stock.setup_manager.groups = groups_dir
        watcher_unit_state = dict(
            loaded=False,
            need_reload=True,
            enabled=False,
            active=False,
            reloads=0,
            enables=0,
            starts=0,
            exec_argv=None,
            pid=71,
        )

        def sync_watcher_proc():
            uname = stock.setup_manager.unit_name
            grp = groups_dir / uname
            grp.mkdir(parents=True, exist_ok=True)
            pid = watcher_unit_state["pid"]
            pdir = proc_dir / str(pid)
            pdir.mkdir(parents=True, exist_ok=True)
            if watcher_unit_state["active"] and watcher_unit_state["exec_argv"]:
                argv = watcher_unit_state["exec_argv"]
                (grp / "cgroup.procs").write_text(str(pid) + "\n")
                (pdir / "exe").unlink(missing_ok=True)
                (pdir / "exe").symlink_to(argv[0])
                (pdir / "cmdline").write_bytes(("\0".join(argv) + "\0").encode())
                uid, gid = str(os.geteuid()), str(os.getegid())
                (pdir / "status").write_text(f"Uid:\t{uid}\t{uid}\t{uid}\t{uid}\nGid:\t{gid}\t{gid}\t{gid}\t{gid}\n")
            else:
                (grp / "cgroup.procs").write_text("")

        def controlled_run(argv, *, user=False, allow=(0,), seconds=900, out=None, feed=None, heard=None):
            if user:
                script_name = next((os.path.basename(a) for a in argv if a.endswith(".ts")), "")
                if script_name == "web2-host-agent-cli.ts" and "verify-unit" in argv:
                    return 0, json.dumps(dict(
                        unitName=AGENT, emittedUnitPath=str(emitted_agent),
                        unitSha256=hashlib.sha256(agent_unit_bytes).hexdigest(),
                    ))
                if script_name == "web2-host-compose-cli.ts" and "funding" in argv:
                    return 0, json.dumps([publisher])
                # Run REAL web2-setup-activation-cli.ts, web2-host-inspect-cli.ts, web2-managed-delivery-cli.ts!
                return orig_run(stock, argv, user=True, allow=allow, seconds=seconds, out=out, feed=feed, heard=heard)
            if argv == ["/usr/bin/systemctl", "daemon-reload"]:
                if stock.setup_manager.unit_path().is_file():
                    watcher_unit_state["reloads"] += 1
                    watcher_unit_state["loaded"] = True
                    watcher_unit_state["need_reload"] = False
                    watcher_unit_state["exec_argv"] = stock.setup_manager.expected_argv(stock.setup_manager.registered())
                return 0, ""
            if argv[:2] == ["/usr/bin/systemctl", "enable"]:
                if "pirate-web2-setup-watcher.service" in argv:
                    state_box["enabled_watcher"] = True
                    watcher_unit_state["enables"] += 1
                    watcher_unit_state["enabled"] = True
                    if "--now" in argv:
                        watcher_unit_state["starts"] += 1
                        watcher_unit_state["active"] = True
                        sync_watcher_proc()
                return 0, ""
            if argv == ["/usr/bin/systemctl", "start", "pirate-web2-setup-watcher.service"]:
                watcher_unit_state["starts"] += 1
                watcher_unit_state["active"] = True
                sync_watcher_proc()
                return 0, ""
            if argv[:2] == ["/usr/bin/systemctl", "show"] and argv[-1] == "pirate-web2-setup-watcher.service":
                loaded = watcher_unit_state["loaded"]
                active = watcher_unit_state["active"]
                exec_argv = watcher_unit_state["exec_argv"]
                exec_str = (
                    "{ path=" + exec_argv[0] + " ; argv[]=" + " ".join(exec_argv) + " ; ignore_errors=no ; }"
                    if (loaded and exec_argv) else ""
                )
                rows = dict(
                    Id="pirate-web2-setup-watcher.service",
                    LoadState="loaded" if loaded else "not-found",
                    UnitFileState="enabled" if watcher_unit_state["enabled"] else ("disabled" if loaded else ""),
                    ActiveState="active" if active else "inactive",
                    NeedDaemonReload="no" if (loaded and not watcher_unit_state["need_reload"]) else "yes",
                    FragmentPath=str(stock.setup_manager.unit_path()) if loaded else "",
                    DropInPaths="",
                    User="root" if loaded else "",
                    Type="exec" if loaded else "",
                    ExecStart=exec_str,
                    MainPID=str(watcher_unit_state["pid"] if active else 0),
                    ControlGroup="/system.slice/pirate-web2-setup-watcher.service" if active else "",
                    Job="",
                )
                return 0, "\n".join(f"{k}={v}" for k, v in rows.items()) + "\n"
            if argv == ["/usr/bin/systemctl", "is-enabled", WEB]:
                return 1, "disabled"
            if argv[:3] == ["/usr/bin/systemctl", "show", "--all"]:
                return 0, "\n".join(k + "=" + v for k, v in units_info[argv[-1]].items())
            if argv == ["/usr/bin/systemctl", "show", "--property=ActiveState", ATTENDED]:
                return 0, f"ActiveState={state_box['attended']}\n"
            if argv[:2] == ["/usr/bin/systemctl", "is-active"]:
                unit = argv[2]
                st = state_box["agent"] if unit == AGENT else state_box["web"] if unit == WEB else state_box["attended"]
                return (0 if st == "active" else 3), st + "\n"
            if argv == ["/usr/bin/systemctl", "start", AGENT]:
                state_box["agent"] = "active"
                return 0, ""
            if argv == ["/usr/bin/systemctl", "start", WEB]:
                state_box["web"] = "active"
                write_live_lease(state_box["web_op"], state_box["boot"])
                return 0, ""
            if argv == ["/usr/bin/systemctl", "kill", "--kill-whom=main", "--signal=SIGTERM", ATTENDED]:
                state_box["attended"] = "inactive"
                clear_live_lease()
                return 0, ""
            if argv[0] == "/usr/bin/systemd-run":
                output = next(arg.split("file:", 1)[1] for arg in argv if arg.startswith("--property=StandardOutput=file:"))
                Path(output).write_text("Private pairing code: " + "Y" * 43 + "\n")
                state_box["attended"] = "active"
                write_live_lease(state_box["attended_op"], state_box["boot"])
                return 0, ""
            raise AssertionError(f"unexpected stock root cmd: {argv}")

        def controlled_exchange(_child, command, args, seconds=900):
            if command == "web2-host-agent-cli.ts" and "verify-unit" in args:
                return json.dumps(dict(
                    unitName=AGENT, emittedUnitPath=str(emitted_agent),
                    unitSha256=hashlib.sha256(agent_unit_bytes).hexdigest(),
                )), b""
            if command == "web2-host-compose-cli.ts" and "funding" in args:
                return json.dumps([publisher]), b""
            raise AssertionError(f"unexpected session exchange: {command} {args}")

        # Patch ONLY external OS boundaries; NEVER override verified, authority, activation, public, or setup_manager!
        self.enterContext(patch.object(stock, "check", lambda: None))
        self.enterContext(patch.object(stock, "identity", lambda: {}))
        self.enterContext(patch.object(stock, "resident", lambda: service_user))
        self.enterContext(patch.object(stock, "own", lambda p: None))
        self.enterContext(patch.object(stock, "account", lambda *a: None))
        self.enterContext(patch.object(stock, "hold_updates", lambda: None))
        self.enterContext(patch.object(stock, "low_ports_restricted", lambda: False))
        self.enterContext(patch.object(stock, "port_free", lambda port: not (state_box["attended"] == "active" or state_box["web"] == "active")))
        self.enterContext(patch.object(stock, "interactive", lambda: False))
        self.enterContext(patch.object(stock, "tools", node_tools))
        self.enterContext(patch.object(stock, "run", controlled_run))
        self.enterContext(patch.object(stock, "converse", lambda argv: object()))
        self.enterContext(patch.object(stock, "exchange", controlled_exchange))
        self.enterContext(patch.object(stock, "hang_up", lambda child: None))
        self.enterContext(patch.object(stock, "boot_id", lambda: state_box["boot"]))
        self.enterContext(patch.object(stock, "clock", lambda: exp["nowSeconds"]))
        self.enterContext(patch.object(stock.updates, "write_rules", lambda *a: None))
        self.enterContext(patch.object(stock.updates, "release", lambda *a: None))

        orig_create_conn = socket.create_connection

        def loopback_only_connect(addr, *args, **kwargs):
            if addr == ("127.0.0.1", 443):
                return orig_create_conn(("127.0.0.1", https_port), *args, **kwargs)
            if addr == ("127.0.0.1", 8789):
                return orig_create_conn(("127.0.0.1", 8789), *args, **kwargs)
            raise AssertionError(f"ambient network connection refused: {addr}")

        self.enterContext(patch.object(socket, "create_connection", side_effect=loopback_only_connect))

        # Bind site via real private_site + Ed25519 evidence.
        def observe_stock(request):
            return SITE_TEST["issue"](request=request, keys=keys, change={"controller": exp["controller"]})

        self.enterContext(patch.object(stock, "site_evidence", observe_stock, create=True))
        with self.assertRaises(cli.Stop) as prop:
            cli.private_site(stock, draft_dir, os.getuid(), install_id, self.inbox, self.pin, SERVICE)
        setup = cli.private_site(stock, draft_dir, os.getuid(), install_id, self.inbox, self.pin, SERVICE,
                                 confirmation=prop.exception.report["confirmation"])

        services_file = setup.root / "shared-services.json"
        services_file.write_text("{}")
        services_sha = hashlib.sha256(services_file.read_bytes()).hexdigest()
        identities = dict(communityId=exp["communityId"], addresses=dict(publisher=exp["publisher"]))
        saved_compose = dict(
            review=dict(
                installationId=SITE, origin=exp["origin"], communityId=exp["communityId"],
                sourceHead=exp["releaseSourceHead"], artifactDigest=exp["releaseArtifactDigest"],
                addresses=identities["addresses"], features=[], issuerDigest=exp["issuerDigest"],
                servicesSha256=services_sha, provisionSha256=PROVISION_SHA,
                funding=[dict(name="publisher", address=exp["publisher"], minimumWei="100000000000000")],
                serverIpv4=stock_draft["serverIpv4"], signingOrigin="https://signing.example.test",
            ),
            files={"provision.json": PROVISION_SHA},
        )
        with setup.site_lock():
            setup.recorded(adopt=False)
            setup.done.update(
                shipment=self.pin,
                verify=dict(action="verify", shipmentSha256=self.pin,
                            release=str(release_dir), plans=str(state_dir / "plans")),
                clear=True, tools=str(release_dir), image=True, folders=True,
                engine=dict(gid=1001), issuer=dict(issuerDigest=exp["issuerDigest"]),
                identities=dict(identities=identities), measure=True, install=True,
                recognition=dict(servicesSha256=services_sha, checkedSha256=PROVISION_SHA),
                prepare=dict(attempt="setup-1", host=str(host_cfg), commitment=exp["commitment"]),
                review=exp["commitment"], signed=True, temporary_agent=["--agent"],
                provisioned=dict(unitName=WEB, emittedUnitPath=str(emitted_web),
                                 unitSha256=web_unit_sha, installation=info["installationFile"]),
                credential=dict(ref="service-auth"),
                agent_unit=dict(unitName=AGENT, emittedUnitPath=str(emitted_agent),
                                unitSha256=hashlib.sha256(agent_unit_bytes).hexdigest()),
                ready=True,
            )
            setup.saved = saved_compose
            setup.shared_proof = setup.done["recognition"]
            setup.shared_settings(None)
            with self.assertRaises(cli.Stop):
                setup.shared_consent(exp["commitment"])
            setup.save("ready", True)
            setup.sync_steps()

        orig_snapshot = machine.snapshot
        self.enterContext(patch.object(cli.Setup, "state_owner", lambda s: SITE))
        self.enterContext(patch.object(cli.Setup, "owned", lambda s, adopt=True: None))
        def fake_compose(s):
            s.host = host_cfg
            return saved_compose
        self.enterContext(patch.object(cli.Setup, "compose", fake_compose))
        self.enterContext(patch.object(cli.Setup, "space", lambda s: None))
        self.enterContext(patch.object(cli.Setup, "together", lambda s, *a: None))
        self.enterContext(patch.object(cli.Setup, "check_names", lambda s: None))
        self.enterContext(patch.object(cli.Setup, "ens", lambda s: None))
        self.enterContext(patch.object(
            machine, "snapshot",
            lambda s: (refresh_proc(), orig_snapshot(s, proc_dir, groups_dir, lambda u: (1000, 1000)))[1],
        ))

        # Run real Setup.main() on stock Host(): writes review.json, installs systemd watcher unit
        # via real SystemdWatcherManager.register(), and starts attended Wizard!
        with redirect_stdout(io.StringIO()):
            setup.main()
        self.assertTrue((setup.root / "review.json").is_file())
        self.assertTrue(state_box["enabled_watcher"])
        self.assertEqual((watcher_unit_state["reloads"], watcher_unit_state["enables"], watcher_unit_state["starts"]), (1, 1, 1))
        unit_file = stock.system / "pirate-web2-setup-watcher.service"
        self.assertTrue(unit_file.is_file())
        pin = stock.setup_manager.registered()
        self.assertRegex(pin, r"^[0-9a-f]{64}$")
        self.assertIn(f"--setup-watcher {pin}", unit_file.read_text())
        # Working retry of arm_setup_start preserves the active watcher with zero reload/enable/start calls.
        with setup.site_lock():
            stock.arm_setup_start(setup, saved_compose, start.advance, start.reopen, machine.snapshot, local)
        self.assertEqual((watcher_unit_state["reloads"], watcher_unit_state["enables"], watcher_unit_state["starts"]), (1, 1, 1))

        # 1. Pre-registration: hide wizard files -> stock Host.activation() returns confirmation_required,
        #    even if bogus control/activation-*.json files are planted (zero dependence on them!).
        watcher = cli.setup_watcher(stock)
        wiz_orig = state_dir / "wizard/web2-wizard-original.json"
        wiz_mark = state_dir / "wizard/web2-wizard-initialized.json"
        stages = ("plans", "admission", "wizard", "first-grant")
        for stage in stages:
            (state_dir / stage).rename(fixture_root / ("confirmed-" + stage))
            (fixture_root / stage).rename(state_dir / stage)
        managed = Path(info["managedInputsFile"])
        managed.rename(fixture_root / "confirmed-inputs")
        saved_wiz_orig, saved_wiz_mark = wiz_orig.read_bytes(), wiz_mark.read_bytes()
        wiz_orig.unlink()
        # Reboot before registration. A partial journal must still block restart.
        state_box.update(boot="3" * 32, attended="inactive")
        clear_live_lease()
        with self.assertRaisesRegex(cli.Stop, "command_failed") as refused:
            watcher.tick()
        self.assertEqual(refused.exception.report["reason"], "activation_wizard_journal_inconsistent")
        self.assertEqual(state_box["attended"], "inactive")
        self.assertEqual(state_box["web"], "inactive")
        wiz_mark.unlink()
        (control_dir / "activation-authority.json").write_text('{"pending":false}')
        (control_dir / "activation-proof.json").write_text('{"proof":{}}')
        try:
            self.assertEqual(watcher.tick(), "confirmation_required")
            self.assertEqual(state_box["attended"], "active")
            self.assertEqual(state_box["web"], "inactive")
        finally:
            (control_dir / "activation-authority.json").unlink(missing_ok=True)
            (control_dir / "activation-proof.json").unlink(missing_ok=True)
            wiz_orig.write_bytes(saved_wiz_orig)
            wiz_orig.chmod(0o600)
            wiz_mark.write_bytes(saved_wiz_mark)
            wiz_mark.chmod(0o600)

        # Installation can be running before redemption, during dispatch, and
        # after registration settles before top-up, while the publisher is still at zero.
        journal = json.loads(saved_wiz_orig)
        enrollment = journal["enrollment"]
        registration, = enrollment["operations"]
        self.assertEqual(registration["kind"], "registration")
        self.assertEqual(journal["phase"], "running")
        self.assertIsNone(journal["pending"])
        # Verify the real joined consumed-registration-before-topup status directly
        # through stock Host.authority and watcher.tick() at zero publisher balance!
        self.assertEqual(registration["state"], "consumed")
        restored = watcher.setup()
        with start.locked(restored, watcher):
            authority = stock.authority(restored)
        self.assertTrue(authority["pending"])
        self.assertEqual(authority["planDigest"], journal["installPlan"]["planDigest"])
        self.assertRegex(authority["registrationDigest"], r"^[0-9a-f]{64}$")
        state_box.update(boot="7" * 32, attended="inactive")
        clear_live_lease()
        self.assertEqual(watcher.tick(), "confirmation_required")
        self.assertEqual(state_box["attended"], "active")
        self.assertEqual(state_box["web"], "inactive")
        dispatched = dict(enrollment, operations=[dict(registration, state="dispatched", receipt=None)])
        for boot, changes in (("4", dict(enrollment=None)), ("5", dict(enrollment=dispatched)),
                              ("6", dict(pending="topup", phase="unknown"))):
            state_box.update(boot=boot * 32, attended="inactive")
            clear_live_lease()
            wiz_orig.write_text(json.dumps(dict(journal, **changes)) + "\n")
            self.assertEqual(watcher.tick(), "confirmation_required")
            self.assertEqual(state_box["attended"], "active")
            self.assertEqual(state_box["web"], "inactive")

        for stage in stages:
            (state_dir / stage).rename(fixture_root / stage)
            (fixture_root / ("confirmed-" + stage)).rename(state_dir / stage)
        (fixture_root / "confirmed-inputs").rename(managed)

        # 2. Pending applied receipt: hide web2-publishing-activation-applied.json -> activation_pending.
        applied_path = state_dir / "plans/web2-publishing-activation-applied.json"
        saved_applied = applied_path.read_bytes()
        applied_path.unlink()
        try:
            self.assertEqual(watcher.tick(), "activation_pending")
        finally:
            applied_path.write_bytes(saved_applied)
            applied_path.chmod(0o600)

        # Even confirmed registration cannot start the permanent unit at zero.
        with self.assertRaisesRegex(cli.Stop, "balance_unconfirmed"):
            watcher.tick()
        self.assertEqual(state_box["attended"], "active")
        self.assertEqual(state_box["web"], "inactive")
        publisher.update(balanceWei="500000000000000", funded=True)

        # 3. Transient warmup recovery: /health returns 503 -> cutover stops attended, starts web, returns starting.
        self.assertEqual(watcher.tick(), "starting")
        self.assertEqual(state_box["attended"], "inactive")
        self.assertEqual(state_box["web"], "active")

        # 4. Joined stock path completes: real Host.activation + Host.authority + Host.public (readiness.public) -> permanent_ready!
        public_box["health_status"] = 200
        self.assertEqual(watcher.tick(), "permanent_ready")

        # 5. Recovery across host reboot: new boot_id + web inactive -> watcher restarts web and re-verifies full joined stack!
        state_box["boot"] = "2" * 32
        state_box["web"] = "inactive"
        state_box["web_op"] = "web2-service-" + "c" * 36
        clear_live_lease()
        self.assertEqual(watcher.tick(), "permanent_ready")
        self.assertEqual(state_box["web"], "active")

        # 6. Tampered pin is refused by --setup-watcher CLI entry, while genuine --setup-watcher <pin> starts and exits cleanly on SIGTERM!
        out_err = io.StringIO()
        with patch("sys.stderr", out_err):
            rc = cli.main(["--setup-watcher", "0" * 64], stock)
        self.assertEqual(rc, 1)
        self.assertEqual(json.loads(out_err.getvalue())["error"], "watcher_binding_changed")

        channel_path = self.home / "stock-watcher-cli/reopen.sock"
        self.enterContext(patch.object(local, "CHANNEL", str(channel_path)))
        cli_out = io.StringIO()
        cli_rc = {}

        def run_cli_watcher():
            with redirect_stdout(cli_out):
                cli_rc["rc"] = cli.main(["--setup-watcher", pin], stock)

        # Send SIGTERM from a worker thread once permanent_ready is printed on stdout.
        def stop_when_ready():
            deadline = time.monotonic() + 60
            while time.monotonic() < deadline:
                if '"watcher": "permanent_ready"' in cli_out.getvalue():
                    os.kill(os.getpid(), signal.SIGTERM)
                    return
                time.sleep(0.05)
            os.kill(os.getpid(), signal.SIGTERM)

        stopper = threading.Thread(target=stop_when_ready, daemon=True)
        stopper.start()
        run_cli_watcher()
        stopper.join(timeout=5)
        self.assertEqual(cli_rc.get("rc"), 0)
        self.assertIn('"watcher": "permanent_ready"', cli_out.getvalue())

    def test_interrupted_watcher_registration_reconciles_and_reconnects(self):
        """Interrupted registration between unit sync and enablement must reconcile on
        matching retry, refuse foreign/altered units, keep inspection read-only, avoid
        duplicate/unnecessary starts on working retries, and restore browser reconnect."""
        folder = self.home / "retry-reconcile"
        stock = cli.Host()
        stock.system = folder / "system"
        stock.setup = folder / "host"
        stock.library = folder / "library"
        stock.runtime = folder / "run"
        stock.commands = folder / "commands"
        for d in (stock.system, stock.setup, stock.library, stock.runtime, stock.commands):
            d.mkdir(parents=True, exist_ok=True)
            d.chmod(0o755)

        manager = stock.setup_manager
        sim_proc = folder / "proc"
        sim_groups = folder / "groups"
        sim_proc.mkdir(parents=True, exist_ok=True)
        sim_groups.mkdir(parents=True, exist_ok=True)
        manager.proc = sim_proc
        manager.groups = sim_groups
        pin = "a" * 64
        other_pin = "b" * 64
        unit_path = manager.unit_path()

        systemd = dict(
            loaded=False,
            need_reload=True,
            enabled=False,
            active=False,
            active_state=None,
            drop_ins="",
            fragment=None,
            user=None,
            job="",
            exec_argv=None,
            live_argv=None,
            live_exe=None,
            live_uid=None,
            live_gid=None,
            live_pid=771,
            cgroup_override=None,
            cgroup_procs_override=None,
            fail_reload=False,
            fail_enable=False,
            partial_enable=False,
            fail_start=False,
            on_start=None,
            calls=[],
        )

        def sync_live_proc():
            grp = sim_groups / manager.unit_name
            grp.mkdir(parents=True, exist_ok=True)
            pid = systemd["live_pid"]
            pdir = sim_proc / str(pid)
            pdir.mkdir(parents=True, exist_ok=True)
            active = systemd["active"] or systemd["active_state"] == "active"
            if systemd["cgroup_procs_override"] is not None:
                (grp / "cgroup.procs").write_text(systemd["cgroup_procs_override"])
            elif active:
                (grp / "cgroup.procs").write_text(str(pid) + "\n")
            else:
                (grp / "cgroup.procs").write_text("")
            argv = systemd["live_argv"] or systemd["exec_argv"]
            if active and argv:
                exe = systemd["live_exe"] or argv[0]
                (pdir / "exe").unlink(missing_ok=True)
                (pdir / "exe").symlink_to(exe)
                (pdir / "cmdline").write_bytes(("\0".join(argv) + "\0").encode())
                uid = str(os.geteuid() if systemd["live_uid"] is None else systemd["live_uid"])
                gid = str(os.getegid() if systemd["live_gid"] is None else systemd["live_gid"])
                (pdir / "status").write_text(f"Uid:\t{uid}\t{uid}\t{uid}\t{uid}\nGid:\t{gid}\t{gid}\t{gid}\t{gid}\n")

        def fake_root(argv, **kw):
            systemd["calls"].append(list(argv))
            if argv[:2] == ["/usr/bin/systemctl", "show"] and argv[-1] == manager.unit_name:
                sync_live_proc()
                loaded = systemd["loaded"]
                active = systemd["active"]
                active_str = systemd["active_state"] if systemd["active_state"] is not None else ("active" if active else "inactive")
                frag = systemd["fragment"] if systemd["fragment"] is not None else (str(unit_path) if loaded else "")
                exec_argv = systemd["exec_argv"]
                exec_str = (
                    "{ path=" + exec_argv[0] + " ; argv[]=" + " ".join(exec_argv) + " ; ignore_errors=no ; }"
                    if (loaded and exec_argv) else ""
                )
                cg = (
                    systemd["cgroup_override"]
                    if systemd["cgroup_override"] is not None
                    else ("/system.slice/" + manager.unit_name if active_str == "active" else "")
                )
                user_val = systemd["user"] if systemd["user"] is not None else ("root" if loaded else "")
                rows = dict(
                    Id=manager.unit_name,
                    LoadState="loaded" if loaded else "not-found",
                    UnitFileState="enabled" if systemd["enabled"] else ("disabled" if loaded else ""),
                    ActiveState=active_str,
                    NeedDaemonReload="no" if (loaded and not systemd["need_reload"]) else "yes",
                    FragmentPath=frag,
                    DropInPaths=systemd["drop_ins"],
                    User=user_val,
                    Type="exec" if loaded else "",
                    ExecStart=exec_str,
                    MainPID=str(systemd["live_pid"] if active_str == "active" else (systemd["live_pid"] if systemd["cgroup_procs_override"] == "nonzero" else 0)),
                    ControlGroup=cg,
                    Job=systemd["job"],
                )
                return 0, "\n".join(f"{k}={v}" for k, v in rows.items()) + "\n"
            if argv == ["/usr/bin/systemctl", "daemon-reload"]:
                if systemd["fail_reload"]:
                    raise cli.Stop("command_failed", command="systemctl", exit=1)
                if unit_path.is_file():
                    systemd["loaded"] = True
                    systemd["need_reload"] = False
                    systemd["exec_argv"] = manager.expected_argv(manager.registered())
                return 0, ""
            if argv == ["/usr/bin/systemctl", "enable", "--now", manager.unit_name]:
                if systemd["fail_enable"]:
                    if systemd.get("partial_enable"):
                        systemd["enabled"] = True
                    raise cli.Stop("command_failed", command="systemctl", exit=1)
                systemd["enabled"] = True
                systemd["active"] = True
                systemd["live_argv"] = list(systemd["exec_argv"])
                sync_live_proc()
                if systemd["on_start"]:
                    systemd["on_start"]()
                return 0, ""
            if argv == ["/usr/bin/systemctl", "enable", manager.unit_name]:
                if systemd["fail_enable"]:
                    raise cli.Stop("command_failed", command="systemctl", exit=1)
                systemd["enabled"] = True
                return 0, ""
            if argv == ["/usr/bin/systemctl", "start", manager.unit_name]:
                if systemd["fail_start"]:
                    raise cli.Stop("command_failed", command="systemctl", exit=1)
                systemd["active"] = True
                systemd["live_argv"] = list(systemd["exec_argv"])
                sync_live_proc()
                if systemd["on_start"]:
                    systemd["on_start"]()
                return 0, ""
            raise AssertionError(f"unexpected systemctl call: {argv}")

        self.enterContext(patch.object(stock, "root", side_effect=fake_root))

        # 1. Fail during daemon-reload right after unit file sync: file exists, neither enabled nor active.
        systemd["fail_reload"] = True
        with self.assertRaisesRegex(cli.Stop, "command_failed"):
            manager.register(pin)
        self.assertTrue(unit_path.is_file())
        self.assertFalse(systemd["enabled"])
        self.assertFalse(systemd["active"])
        saved_unit_bytes = unit_path.read_bytes()
        # Read-only inspection performs ZERO systemctl calls and ZERO file writes.
        systemd["calls"].clear()
        self.assertEqual(manager.registered(), pin)
        self.assertEqual(systemd["calls"], [])

        # 2. Retry after daemon-reload clears, then fail during enable --now: unit loads, still not enabled/active.
        systemd["fail_reload"] = False
        systemd["fail_enable"] = True
        with self.assertRaisesRegex(cli.Stop, "command_failed"):
            manager.reconcile(pin)
        self.assertTrue(systemd["loaded"])
        self.assertFalse(systemd["need_reload"])
        self.assertFalse(systemd["enabled"])
        self.assertFalse(systemd["active"])
        self.assertEqual(unit_path.read_bytes(), saved_unit_bytes)

        # 3. Retry after enable clears: reconciles WITHOUT repeating daemon-reload, enables & starts once!
        systemd["fail_enable"] = False
        systemd["calls"].clear()
        manager.reconcile(pin)
        mutating = [c for c in systemd["calls"] if c[1] != "show"]
        self.assertEqual(mutating, [["/usr/bin/systemctl", "enable", "--now", manager.unit_name]])
        self.assertTrue(systemd["enabled"] and systemd["active"])

        # 4. Working retry performs ZERO mutating calls (no daemon-reload, no enable, no start, no restart).
        systemd["calls"].clear()
        manager.reconcile(pin)
        self.assertEqual([c for c in systemd["calls"] if c[1] != "show"], [])

        # 5. Enabled-but-inactive reconciles with start only; active-but-disabled reconciles with enable only (no restart).
        systemd["active"] = False
        systemd["calls"].clear()
        manager.reconcile(pin)
        self.assertEqual([c for c in systemd["calls"] if c[1] != "show"],
                         [["/usr/bin/systemctl", "start", manager.unit_name]])
        systemd["enabled"] = False
        systemd["calls"].clear()
        manager.reconcile(pin)
        self.assertEqual([c for c in systemd["calls"] if c[1] != "show"],
                         [["/usr/bin/systemctl", "enable", manager.unit_name]])

        # 5b. Stale or foreign active process with restored unit file MUST be refused BEFORE
        #     daemon-reload, enable, or start — never adopted, enabled, killed, or replaced!
        foreign_argv = ["/usr/bin/python3", "-I", "-B", str(manager.cli_path()), "--setup-watcher", other_pin]
        for need_reload, enabled in ((True, True), (False, True), (True, False), (False, False)):
            systemd.update(loaded=True, need_reload=need_reload, enabled=enabled, active=True,
                           exec_argv=manager.expected_argv(pin), live_argv=foreign_argv, calls=[])
            with self.assertRaisesRegex(cli.Stop, "watcher_binding_changed"):
                manager.reconcile(pin)
            self.assertEqual([c for c in systemd["calls"] if c[1] != "show"], [],
                             f"must not mutate foreign process (need_reload={need_reload}, enabled={enabled})")
            self.assertEqual(systemd["live_argv"], foreign_argv)
        # Wrong executable, wrong UID, missing cgroup PID, pending Job, or inactive with lingering cgroup PID: all refused!
        for mutate, restore in (
            (lambda: systemd.update(live_argv=manager.expected_argv(pin), live_exe="/bin/sleep"),
             lambda: systemd.update(live_exe=None)),
            (lambda: systemd.update(live_argv=manager.expected_argv(pin), live_uid=os.geteuid() + 1),
             lambda: systemd.update(live_uid=None)),
            (lambda: systemd.update(live_argv=manager.expected_argv(pin), cgroup_procs_override=""),
             lambda: systemd.update(cgroup_procs_override=None)),
            (lambda: systemd.update(live_argv=manager.expected_argv(pin), job="42"),
             lambda: systemd.update(job="")),
            (lambda: systemd.update(active=False, cgroup_procs_override="999\n"),
             lambda: systemd.update(active=True, cgroup_procs_override=None)),
        ):
            systemd.update(loaded=True, need_reload=False, enabled=True, active=True,
                           exec_argv=manager.expected_argv(pin), live_argv=manager.expected_argv(pin), calls=[])
            mutate()
            try:
                with self.assertRaisesRegex(cli.Stop, "watcher_binding_changed"):
                    manager.reconcile(pin)
                self.assertEqual([c for c in systemd["calls"] if c[1] != "show"], [])
            finally:
                restore()
        systemd.update(loaded=True, need_reload=False, enabled=True, active=True,
                       exec_argv=manager.expected_argv(pin), live_argv=manager.expected_argv(pin), calls=[])

        # 6. Foreign or altered units, drop-ins, shadowed fragments, or mismatched pins are strictly refused!
        with self.assertRaisesRegex(cli.Stop, "watcher_binding_changed"):
            manager.reconcile(other_pin)
        systemd["drop_ins"] = "/etc/systemd/system/pirate-web2-setup-watcher.service.d/override.conf"
        systemd["calls"].clear()
        with self.assertRaisesRegex(cli.Stop, "watcher_binding_changed"):
            manager.reconcile(pin)
        self.assertEqual([c for c in systemd["calls"] if c[1] != "show"], [])
        systemd["drop_ins"] = ""
        systemd["fragment"] = "/run/systemd/system/pirate-web2-setup-watcher.service"
        with self.assertRaisesRegex(cli.Stop, "watcher_binding_changed"):
            manager.reconcile(pin)
        systemd["fragment"] = None

        altered = saved_unit_bytes + b"ExecStartPre=/bin/true\n"
        unit_path.write_bytes(altered)
        systemd["calls"].clear()
        with self.assertRaisesRegex(cli.Stop, "watcher_binding_changed"):
            manager.registered()
        with self.assertRaisesRegex(cli.Stop, "watcher_binding_changed"):
            manager.reconcile(pin)
        with self.assertRaisesRegex(cli.Stop, "watcher_binding_changed"):
            manager.register(pin)
        self.assertEqual(unit_path.read_bytes(), altered)
        self.assertEqual(systemd["calls"], [])

        # 6b. Pre-existing foreign systemd unit or drop-in directory is refused BEFORE writing any unit file!
        unit_path.unlink()
        systemd.update(loaded=False, need_reload=True, enabled=False, active=False, exec_argv=None, live_argv=None,
                       drop_ins="", fragment="/run/systemd/system/" + manager.unit_name, calls=[])
        with self.assertRaisesRegex(cli.Stop, "watcher_binding_changed"):
            manager.register(pin)
        self.assertFalse(os.path.lexists(unit_path))
        systemd["fragment"] = None
        drop_dir = unit_path.parent / (manager.unit_name + ".d")
        drop_dir.mkdir()
        with self.assertRaisesRegex(cli.Stop, "watcher_binding_changed"):
            manager.register(pin)
        self.assertFalse(os.path.lexists(unit_path))
        drop_dir.rmdir()

        # 7. Full Supervisor.arm_setup_start retry: interrupted between unit sync and enablement
        #    (failed daemon-reload, failed enable --now, and partial enable without start),
        #    reconciled on matching retry with controlled concurrent child startup against the real
        #    host.setup lock, working retry preserving the running watcher, and browser reconnect!
        systemd.update(loaded=False, need_reload=True, enabled=False, active=False, exec_argv=None, live_argv=None,
                       fail_reload=True, fail_enable=False, partial_enable=False, fail_start=False, on_start=None, calls=[])
        keys = SITE_TEST["issue"]()
        draft_dir = self.home / ".pirate-private-setup"
        probe_host = cli.Host()
        files = cli.Setup(probe_host, DRAFT).program()
        files["service-interface.json"] = BASE["digest"](
            runpy.run_path(str(LINUX.parents[1] / "installer/fixture.py"))["SERVICE"])
        body = json.dumps(dict(sourceHead=SOURCE_HEAD, files=files)).encode()
        (self.inbox / "bootstrap-body.json").write_bytes(body)
        index = json.loads((self.inbox / "shipment.json").read_bytes())
        index["files"]["bootstrap-body.json"] = dict(size=len(body), sha256=BASE["digest"](body))
        for name in index["files"]:
            (self.inbox / name).touch()
        data = json.dumps(index).encode()
        (self.inbox / "shipment.json").write_bytes(data)
        for file in self.inbox.iterdir():
            file.chmod(0o600)
        self.pin = BASE["digest"](data)

        self.invoke()
        self.pair()
        self.save(DRAFT)
        install_id = self.invoke(status=True)["installationId"]
        installer_info = dict(uid=os.getuid(), installationId=install_id, shipmentSha256=self.pin)
        self.enterContext(patch.object(first, "ROOT_UID", os.getuid()))
        self.enterContext(patch.object(first, "listeners", lambda: []))
        self.enterContext(patch.object(cli, "SHARED_SERVICE", dict(origin="https://service.example", trust=keys["trust"])))

        controller_box = {}
        def observe_site(request):
            signed = SITE_TEST["issue"](request=request, keys=keys, change={})
            controller_box["controller"] = signed["body"]["controller"]
            return signed

        host = SimulatedHost(self.home / "retry-machine", installer_info, PUBLISHER)
        host.system = stock.system
        host.setup_manager = type(manager)(host)
        host.setup_manager.proc = sim_proc
        host.setup_manager.groups = sim_groups
        host.site_evidence = observe_site
        with self.assertRaises(cli.Stop) as proposed:
            cli.private_site(host, draft_dir, os.getuid(), install_id, self.inbox, self.pin, SERVICE)
        self.assertEqual(str(proposed.exception), "awaiting_site_consent")
        host.controller_addr = controller_box["controller"]
        host.current_authority["controller"] = controller_box["controller"]
        setup = cli.private_site(host, draft_dir, os.getuid(), install_id, self.inbox, self.pin, SERVICE,
                                 confirmation=proposed.exception.report["confirmation"])

        site_root = setup.root
        services_file = site_root / "shared-services.json"
        services_file.write_text('{"songEngagement":{"requested":true,"veryAppId":"app-1"}}')
        services_sha = hashlib.sha256(services_file.read_bytes()).hexdigest()
        host_cfg = host.folder / "host-cfg"
        host_cfg.mkdir(parents=True, exist_ok=True)
        identities = dict(communityId=COMMUNITY, addresses=dict(publisher=PUBLISHER))
        saved_compose = dict(
            review=dict(
                installationId=SITE, origin="https://community.example", communityId=COMMUNITY,
                sourceHead=SOURCE_HEAD, artifactDigest=ARTIFACT, addresses=identities["addresses"],
                features=["telegram"], issuerDigest=ISSUER_DIGEST, servicesSha256=services_sha,
                provisionSha256=PROVISION_SHA,
                funding=[dict(name="publisher", address=PUBLISHER, minimumWei="1000000000000000")],
                serverIpv4="203.0.113.9", signingOrigin="https://community.example",
            ),
            files={"provision.json": PROVISION_SHA},
        )
        host.saved = saved_compose
        with setup.site_lock():
            setup.recorded(adopt=False)
            setup.done.update(
                shipment=self.pin,
                verify=dict(action="verify", shipmentSha256=self.pin,
                            release=str(host.release_dir), plans=str(host.state_dir / "plans")),
                clear=True, tools=str(host.release_dir), image=True, folders=True,
                engine=dict(gid=1001),
                issuer=dict(issuerDigest=ISSUER_DIGEST),
                identities=dict(identities=identities),
                measure=True, install=True,
                recognition=dict(servicesSha256=services_sha, checkedSha256=PROVISION_SHA),
                prepare=dict(host=str(host_cfg), commitment=COMMITMENT),
                review=COMMITMENT,
                signed=True,
                temporary_agent=["--agent"],
                provisioned=dict(unitName=WEB, emittedUnitPath=str(host.emitted_web),
                                 unitSha256=hashlib.sha256(host.web_unit_bytes).hexdigest(),
                                 installation=str(host.state_dir / "service/install.json")),
                credential=dict(ref="service-auth"),
                agent_unit=dict(unitName=AGENT, emittedUnitPath=str(host.emitted_agent),
                                unitSha256=hashlib.sha256(host.agent_unit_bytes).hexdigest()),
                ready=True,
            )
            setup.saved = saved_compose
            setup.shared_proof = setup.done["recognition"]
            setup.shared_settings(None)
            with self.assertRaises(cli.Stop) as consent_stop:
                setup.shared_consent(COMMITMENT)
            self.assertEqual(str(consent_stop.exception), "awaiting_setup_consent")
            consent_digest = setup.done["consent"]
            setup.save("ready", True)
            setup.sync_steps()

        drop_bytes = f"[Service]\nEnvironment=HOME={host.state_dir}\n".encode()
        host.review = dict(
            installer=installer_info, installationId=SITE, origin="https://community.example",
            controller=controller_box["controller"], commitment=COMMITMENT, consent=consent_digest,
            communityId=COMMUNITY, publisher=PUBLISHER, releaseSourceHead=SOURCE_HEAD,
            releaseArtifactDigest=ARTIFACT, dropSha256=hashlib.sha256(drop_bytes).hexdigest(),
            funding=saved_compose["review"]["funding"], signedReviewSha256=start.digest(saved_compose),
        )
        attached = dict(activationDigest=ACTIVATION_DIGEST, handbackDigest=RECEIPT_HEX, sealDigest=RECEIPT_HEX)
        host.receipt = dict(
            installationId=SITE, origin="https://community.example", communityId=COMMUNITY,
            releaseSourceHead=SOURCE_HEAD, releaseArtifactDigest=ARTIFACT,
            publisher=PUBLISHER, controller=controller_box["controller"], commitment=COMMITMENT,
            chainId=6343, revision=1, planDigest=PLAN_DIGEST, activationDigest=ACTIVATION_DIGEST,
            practiceDigest=None, grant=dict(validFrom=100, expiresAt=200),
            delivery=host.readback, attached=attached, healthy=attached,
            authority=host.current_authority.copy(),
        )
        host.funding_rows[0].update(balanceWei="2000000000000000", funded=True)
        host.activation_state = "activation_pending"

        orig_root = SimulatedHost.root
        def routed_root(argv, **kw):
            if argv[0] == "/usr/bin/systemctl" and (
                (argv[1] == "daemon-reload" and unit_path.is_file())
                or manager.unit_name in argv
            ):
                return fake_root(argv, **kw)
            return orig_root(host, argv, **kw)

        def fake_node(self_setup, script, *args, **kwargs):
            if script == "web2-host-agent-cli.ts" and "verify-unit" in args:
                return dict(self_setup.done["agent_unit"])
            if script == "web2-host-compose-cli.ts" and "funding" in args:
                return host.funding_rows
            if script == "web2-host-inspect-cli.ts":
                active_pid = 51 if host.attended_state == "active" else 61 if host.web_state == "active" else None
                op = "web2-service-" + ("a" if host.attended_state == "active" else "b") * 36
                lease = (dict(present=True, ownerKind="web2-service", installationIdMatch=True, operationId=op,
                              holder=dict(lifetime="alive", uid=1000, hostPid=active_pid))
                         if active_pid else dict(present=False))
                ops = [dict(installationIdMatch=True, operationId=op, holder=lease["holder"])] if active_pid else []
                return dict(
                    schema="pirate.web2-host-inspect/1", readOnly=True,
                    installation=dict(origin="https://community.example", installationId=SITE,
                                      communityId=COMMUNITY, releaseSourceHead=SOURCE_HEAD,
                                      releaseArtifactDigest=ARTIFACT, generation=1,
                                      configurationRevision=dict(activeRevision=1, planRevision=1, source="web2-original.json")),
                    publisher=dict(address=PUBLISHER),
                    policy=dict(activeAtInspection=True, admission=dict(activeAtInspection=True)),
                    journals=dict(
                        upgradeJournal=dict(present=False), restoreJournal=dict(present=False),
                        wizardOriginal=dict(present=True, initializedMarkerPresent=True, markerValid=True,
                                            phase="running", registrationState="consumed", hasReselection=False),
                    ),
                    leases=dict(controlLock=lease, operationLeases=ops, maintenanceGuard=dict(present=False)),
                    ownerWindow=dict(activationGrant=dict(present=True, status="active",
                                                          managedProfileGeneration=1, validFrom=100, expiresAt=200)),
                    application=dict(status="no_open_stop" if active_pid else "not_running", failure=None),
                )
            if script == "web2-managed-delivery-cli.ts":
                return host.readback
            raise AssertionError(f"unexpected node call: {script} {args}")

        self.enterContext(patch.object(host, "root", side_effect=routed_root))
        self.enterContext(patch.object(cli.Setup, "node", fake_node))
        self.enterContext(patch.object(cli.Setup, "state_owner", lambda self_setup: SITE))
        self.enterContext(patch.object(cli.Setup, "owned", lambda self_setup, adopt=True: None))
        def fake_compose(self_setup):
            self_setup.host = host_cfg
            return saved_compose
        self.enterContext(patch.object(cli.Setup, "compose", fake_compose))
        self.enterContext(patch.object(cli.Setup, "space", lambda self_setup: None))
        self.enterContext(patch.object(cli.Setup, "together", lambda self_setup, *a: None))
        self.enterContext(patch.object(cli.Setup, "check_names", lambda self_setup: None))
        self.enterContext(patch.object(cli.Setup, "ens", lambda self_setup: None))
        self.enterContext(patch.object(host.updates, "write_rules", lambda *a: None))
        self.enterContext(patch.object(host.updates, "release", lambda *a: None))
        orig_snapshot = machine.snapshot
        self.enterContext(patch.object(machine, "snapshot", lambda s: host.snapshot_for(s, orig_snapshot)))
        channel_path = self.home / "retry-reconnect/reopen.sock"
        self.enterContext(patch.object(local, "CHANNEL", str(channel_path)))
        self.enterContext(patch.object(Path, "home", classmethod(lambda cls: self.home)))

        # Attempt 1: unit file synced, then daemon-reload fails! Neither enabled nor active, zero host starts.
        with self.assertRaisesRegex(cli.Stop, "command_failed"):
            with redirect_stdout(io.StringIO()):
                setup.main()
        self.assertTrue((host.setup / "watcher.json").is_file())
        self.assertTrue(unit_path.is_file())
        self.assertFalse(systemd["enabled"])
        self.assertFalse(systemd["active"])
        self.assertEqual(host.effects, [])
        # Absent watcher listener strands browser reconnect (--resume) while watcher.json exists.
        with self.assertRaisesRegex(cli.Stop, first.UNSAFE):
            first.private_setup(["--private-setup", str(self.inbox), self.pin, SERVICE, "--resume", install_id], host)

        # Attempt 2: daemon-reload succeeds, enable --now fails before enablement! Still zero host starts.
        systemd["fail_reload"] = False
        systemd["fail_enable"] = True
        with self.assertRaisesRegex(cli.Stop, "command_failed"):
            with redirect_stdout(io.StringIO()):
                cli.private_site(host, draft_dir, os.getuid(), install_id, self.inbox, self.pin, SERVICE, resume=True).main()
        self.assertTrue(systemd["loaded"] and not systemd["enabled"] and not systemd["active"])
        self.assertEqual(host.effects, [])

        # Attempt 3: enable --now enables the symlink then fails before starting the watcher! Still zero host starts.
        systemd["partial_enable"] = True
        with self.assertRaisesRegex(cli.Stop, "command_failed"):
            with redirect_stdout(io.StringIO()):
                cli.private_site(host, draft_dir, os.getuid(), install_id, self.inbox, self.pin, SERVICE, resume=True).main()
        self.assertTrue(systemd["enabled"] and not systemd["active"])
        self.assertEqual(host.effects, [])

        # Attempt 4: retry reconciles with start ONLY (no duplicate daemon-reload or enable).
        # During systemctl start (while arm_setup_start STILL holds the real host.setup flock!),
        # spawn the child watcher thread to prove lock-contention recovery without weakening exclusion.
        orig_owner_request = local.owner_request
        def deliver_owner(program, request):
            program.RUN = host.folder / "open"
            program.own = lambda path: path.mkdir(parents=True, exist_ok=True)
            program.write = lambda path, text, *args: path.write_text(text)

            def send(port):
                self.assertEqual(port, 8789)
                row = json.loads((program.RUN / SITE / "request.json").read_bytes())
                host.links.append(row)
                return dict(codeSha256=row["codeSha256"], localhost=True, expiresAt=(host.now + 60) * 1000)

            return orig_owner_request(program, request, send)

        self.enterContext(patch.object(local, "owner_request", deliver_owner))
        real_peer_uid = local.peer_uid
        def client_request(mode, pin_arg, installation):
            with socket.socket(socket.AF_UNIX, socket.SOCK_SEQPACKET) as channel:
                channel.settimeout(10)
                channel.connect(local.CHANNEL)
                self.assertEqual(real_peer_uid(channel), os.getuid())
                channel.sendall(json.dumps([mode, pin_arg, installation]).encode())
                data = channel.recv(4097)
                if not (0 < len(data) <= 4096):
                    raise cli.Stop("pending_operation_conflict")
                answer = json.loads(data)
                return json.dumps(answer) if mode == local.STATUS else answer

        self.enterContext(patch.object(local, "request", client_request))

        import web2_host_setup_supervisor as sup_mod
        orig_exclusive = sup_mod.exclusive
        contended = threading.Event()

        @contextmanager
        def tracking_exclusive(folder):
            try:
                with orig_exclusive(folder) as fd:
                    yield fd
            except cli.Stop as stop:
                if folder == host.setup and str(stop) == "setup_already_running":
                    contended.set()
                raise

        self.enterContext(patch.object(sup_mod, "exclusive", tracking_exclusive))

        reader, writer = os.pipe()
        results = Queue()
        child_box = {}

        def launch_watcher_on_start():
            def run_serve():
                try:
                    cli.setup_watcher(host).serve(reader, results.put)
                except Exception as error:
                    results.put(error)
            t = threading.Thread(target=run_serve, daemon=True)
            child_box["thread"] = t
            t.start()
            # Prove the child genuinely contended on parent's real host.setup flock before start returns!
            self.assertTrue(contended.wait(timeout=5), "child watcher must contend on real setup lock during registration")
            self.assertFalse(os.path.lexists(channel_path), "child must not bind listener before setup lock is released")

        systemd["fail_enable"] = False
        systemd["partial_enable"] = False
        systemd["on_start"] = launch_watcher_on_start
        systemd["calls"].clear()
        try:
            with redirect_stdout(io.StringIO()):
                cli.private_site(host, draft_dir, os.getuid(), install_id, self.inbox, self.pin, SERVICE, resume=True).main()
            self.assertEqual([c for c in systemd["calls"] if c[1] != "show"],
                             [["/usr/bin/systemctl", "start", manager.unit_name]])
            self.assertTrue(systemd["enabled"] and systemd["active"])
            self.assertEqual(host.effects, ["start-agent", "attend"])
            self.assertEqual(host.attended_state, "active")

            # After arm_setup_start releases host.setup, the child acquires the lock, publishes local.CHANNEL, and ticks!
            deadline = time.monotonic() + 5
            while not os.path.lexists(channel_path) and time.monotonic() < deadline:
                time.sleep(0.02)
            self.assertTrue(os.path.lexists(channel_path), "child watcher must publish reconnect listener after lock release")
            first_state = results.get(timeout=10)
            self.assertIn(first_state, ("setup_busy", "activation_pending"))
            if first_state == "setup_busy":
                os.write(writer, b"w")
                self.assertEqual(results.get(timeout=10), "activation_pending")

            # Real first_run status and reconnect succeed over the child-published channel!
            buf = io.StringIO()
            with redirect_stdout(buf):
                self.assertEqual(first.private_setup(["--private-setup-status", str(self.inbox), self.pin, SERVICE], host), 0)
            self.assertEqual(json.loads(buf.getvalue())["installationId"], install_id)
            buf = io.StringIO()
            with redirect_stdout(buf):
                self.assertEqual(first.private_setup(["--private-setup", str(self.inbox), self.pin, SERVICE, "--resume", install_id], host), 0)
            link1 = buf.getvalue().strip()
            self.assertRegex(link1, r"^http://localhost:8789/#[A-Za-z0-9_-]{43}$")

            # Attempt 5 (working retry while that exact watcher is ALREADY running):
            # ZERO mutating systemctl calls, ZERO restarts, ZERO duplicate attended starts, and reconnect keeps working!
            systemd["on_start"] = None
            systemd["calls"].clear()
            with redirect_stdout(io.StringIO()):
                cli.private_site(host, draft_dir, os.getuid(), install_id, self.inbox, self.pin, SERVICE, resume=True).main()
            self.assertEqual([c for c in systemd["calls"] if c[1] != "show"], [])
            self.assertEqual(host.effects, ["start-agent", "attend"])

            # Read-only watcher inspection performs ZERO systemctl calls.
            systemd["calls"].clear()
            watcher = cli.setup_watcher(host)
            self.assertEqual(watcher.read()["review"]["installationId"], SITE)
            self.assertEqual(systemd["calls"], [])

            # Same running watcher still serves reconnect and advances to permanent_ready once confirmed!
            host.activation_state = "confirmed"
            os.write(writer, b"w")
            self.assertEqual(results.get(timeout=10), "permanent_ready")
            buf = io.StringIO()
            with redirect_stdout(buf):
                self.assertEqual(first.private_setup(["--private-setup", str(self.inbox), self.pin, SERVICE, "--resume", install_id], host), 0)
            link2 = buf.getvalue().strip()
            self.assertRegex(link2, r"^http://localhost:8789/#[A-Za-z0-9_-]{43}$")
            self.assertNotEqual(link1, link2)
        finally:
            os.close(writer)
            if "thread" in child_box:
                child_box["thread"].join(timeout=10)
            os.close(reader)
        self.assertFalse(child_box["thread"].is_alive())
        self.assertFalse(os.path.lexists(channel_path))

    def test_watcher_service_type_exec_avoids_pre_exec_race_and_rejects_failures(self):
        """A manager modeling systemd Type=simple returns after fork before Python exec,
        exposing pre-exec launcher identity; Type=exec defers completion until exec
        succeeds while still rejecting unsuccessful exec and mismatched active processes."""
        folder = self.home / "type-exec-race"
        stock = cli.Host()
        stock.system = folder / "system"
        stock.setup = folder / "host"
        stock.library = folder / "library"
        stock.runtime = folder / "run"
        stock.commands = folder / "commands"
        sim_proc = folder / "proc"
        sim_groups = folder / "groups"
        for d in (stock.system, stock.setup, stock.library, stock.runtime, stock.commands, sim_proc, sim_groups):
            d.mkdir(parents=True, exist_ok=True)
            d.chmod(0o755)

        manager = stock.setup_manager
        manager.proc = sim_proc
        manager.groups = sim_groups
        pin = "c" * 64
        other_pin = "d" * 64
        unit_path = manager.unit_path()

        state = dict(
            loaded=False,
            need_reload=True,
            enabled=False,
            active_state="inactive",
            unit_type="",
            exec_argv=None,
            live_exe=None,
            live_cmdline=None,
            pid=882,
            exec_fail=False,
            silent_exec_fail=False,
            exec_completed=False,
            calls=[],
        )

        def write_proc():
            grp = sim_groups / manager.unit_name
            grp.mkdir(parents=True, exist_ok=True)
            pdir = sim_proc / str(state["pid"])
            pdir.mkdir(parents=True, exist_ok=True)
            if state["active_state"] == "active":
                (grp / "cgroup.procs").write_text(str(state["pid"]) + "\n")
                (pdir / "exe").unlink(missing_ok=True)
                (pdir / "exe").symlink_to(state["live_exe"])
                (pdir / "cmdline").write_bytes(state["live_cmdline"])
                uid, gid = str(os.geteuid()), str(os.getegid())
                (pdir / "status").write_text(f"Uid:\t{uid}\t{uid}\t{uid}\t{uid}\nGid:\t{gid}\t{gid}\t{gid}\t{gid}\n")
            else:
                (grp / "cgroup.procs").write_text("")

        def start_unit():
            if state["unit_type"] == "simple":
                # Type=simple completes right after fork while child still holds systemd launcher identity.
                state["active_state"] = "active"
                state["live_exe"] = "/usr/lib/systemd/systemd"
                state["live_cmdline"] = b"(sd-exec)\x00"
                state["exec_completed"] = False
                write_proc()
                return
            if state["unit_type"] == "exec":
                # Type=exec defers completion until execve finishes (or fails).
                if state["exec_fail"]:
                    state["active_state"] = "failed"
                    state["live_exe"] = None
                    state["live_cmdline"] = None
                    state["exec_completed"] = False
                    write_proc()
                    raise cli.Stop("command_failed", command="systemctl", exit=1)
                if state["silent_exec_fail"]:
                    state["active_state"] = "failed"
                    state["live_exe"] = None
                    state["live_cmdline"] = None
                    state["exec_completed"] = False
                    write_proc()
                    return
                state["active_state"] = "active"
                state["live_exe"] = state["exec_argv"][0]
                state["live_cmdline"] = ("\0".join(state["exec_argv"]) + "\0").encode()
                state["exec_completed"] = True
                write_proc()
                return
            raise AssertionError(f"unexpected unit Type: {state['unit_type']!r}")

        def fake_root(argv, **kw):
            state["calls"].append(list(argv))
            if argv[:2] == ["/usr/bin/systemctl", "show"] and argv[-1] == manager.unit_name:
                loaded = state["loaded"]
                active = state["active_state"] == "active"
                exec_argv = state["exec_argv"]
                exec_str = (
                    "{ path=" + exec_argv[0] + " ; argv[]=" + " ".join(exec_argv) + " ; ignore_errors=no ; }"
                    if (loaded and exec_argv) else ""
                )
                rows = dict(
                    Id=manager.unit_name,
                    LoadState="loaded" if loaded else "not-found",
                    UnitFileState="enabled" if state["enabled"] else ("disabled" if loaded else ""),
                    ActiveState=state["active_state"],
                    NeedDaemonReload="no" if (loaded and not state["need_reload"]) else "yes",
                    FragmentPath=str(unit_path) if loaded else "",
                    DropInPaths="",
                    User="root" if loaded else "",
                    Type=state["unit_type"] if loaded else "",
                    ExecStart=exec_str,
                    MainPID=str(state["pid"] if active else 0),
                    ControlGroup="/system.slice/" + manager.unit_name if active else "",
                    Job="",
                )
                props = next(a.split("=", 1)[1].split(",") for a in argv if a.startswith("--property="))
                return 0, "\n".join(f"{k}={rows[k]}" for k in props) + "\n"
            if argv == ["/usr/bin/systemctl", "daemon-reload"]:
                if unit_path.is_file():
                    text = unit_path.read_text()
                    m_type = re.search(r"^Type=(\S+)$", text, re.M)
                    state["unit_type"] = m_type[1] if m_type else "simple"
                    state["loaded"] = True
                    state["need_reload"] = False
                    state["exec_argv"] = manager.expected_argv(manager.registered())
                return 0, ""
            if argv == ["/usr/bin/systemctl", "enable", "--now", manager.unit_name]:
                state["enabled"] = True
                start_unit()
                return 0, ""
            if argv == ["/usr/bin/systemctl", "enable", manager.unit_name]:
                state["enabled"] = True
                return 0, ""
            if argv == ["/usr/bin/systemctl", "start", manager.unit_name]:
                start_unit()
                return 0, ""
            raise AssertionError(f"unexpected systemctl call: {argv}")

        self.enterContext(patch.object(stock, "root", side_effect=fake_root))

        # 1. Fresh registration must render Type=exec so start completion includes exec (no pre-exec identity race),
        #    without requiring local.CHANNEL to exist yet (listener lock wait happens inside Python).
        channel_path = folder / "reopen.sock"
        self.enterContext(patch.object(local, "CHANNEL", str(channel_path)))
        manager.register(pin)
        unit_text = unit_path.read_text()
        self.assertIn("Type=exec\n", unit_text)
        self.assertNotIn("Type=simple\n", unit_text)
        self.assertEqual(state["unit_type"], "exec")
        self.assertTrue(state["exec_completed"])
        self.assertFalse(os.path.lexists(channel_path))

        # 2. A Type=simple unit file on disk is rejected by read-only registered() without touching systemd.
        saved_exec_unit = unit_path.read_bytes()
        unit_path.write_text(unit_text.replace("Type=exec\n", "Type=simple\n", 1))
        state["calls"].clear()
        with self.assertRaisesRegex(cli.Stop, "watcher_binding_changed"):
            manager.registered()
        self.assertEqual(state["calls"], [])
        unit_path.write_bytes(saved_exec_unit)

        # 3. Unsuccessful exec (both systemctl error and failed ActiveState) fails closed and recovers on retry!
        state.update(active_state="inactive", exec_fail=True, silent_exec_fail=False, exec_completed=False, calls=[])
        write_proc()
        with self.assertRaisesRegex(cli.Stop, "command_failed"):
            manager.reconcile(pin)
        self.assertEqual(state["active_state"], "failed")

        state.update(exec_fail=False, silent_exec_fail=True, calls=[])
        with self.assertRaisesRegex(cli.Stop, "watcher_not_running"):
            manager.reconcile(pin)
        self.assertEqual(state["active_state"], "failed")

        state.update(silent_exec_fail=False, calls=[])
        manager.reconcile(pin)
        self.assertEqual([c for c in state["calls"] if c[1] != "show"],
                         [["/usr/bin/systemctl", "start", manager.unit_name]])
        self.assertEqual(state["active_state"], "active")
        self.assertTrue(state["exec_completed"])

        # 4. Mismatched active identity (foreign or pre-exec process already active) is NEVER waited out or replaced!
        for bad_exe, bad_cmd in (
            ("/usr/lib/systemd/systemd", b"(sd-exec)\x00"),
            ("/usr/bin/python3", ("\0".join(manager.expected_argv(other_pin)) + "\0").encode()),
            ("/bin/sleep", b"/bin/sleep\x00999\x00"),
        ):
            state.update(active_state="active", live_exe=bad_exe, live_cmdline=bad_cmd, calls=[])
            write_proc()
            with self.assertRaisesRegex(cli.Stop, "watcher_binding_changed"):
                manager.reconcile(pin)
            self.assertEqual([c for c in state["calls"] if c[1] != "show"], [])
            self.assertEqual(state["live_exe"], bad_exe)
            self.assertEqual(state["live_cmdline"], bad_cmd)

        # 5. Explicitly prove a Type=simple unit loaded in systemd memory is rejected (never adopted).
        state.update(active_state="active", unit_type="simple",
                     live_exe=state["exec_argv"][0],
                     live_cmdline=("\0".join(state["exec_argv"]) + "\0").encode(),
                     calls=[])
        write_proc()
        with self.assertRaisesRegex(cli.Stop, "watcher_binding_changed"):
            manager.reconcile(pin)
        self.assertEqual([c for c in state["calls"] if c[1] != "show"], [])


if __name__ == "__main__":
    unittest.main()
