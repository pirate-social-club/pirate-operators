"""Steps from the recognition check to the signed, provisioned installation."""
import json
from pathlib import Path
import signal
import stat
import subprocess
import time

from web2_host_setup_base import Stop, require
from web2_host_setup_choices import KEY_AGAIN
from web2_host_setup_record import Record


class ApprovalSteps(Record):
    def recognition(self):
        """Refuse a profile that the provider key does not match, before any
        attempt, signature or registration. The result holds for one file."""
        pin = self.saved["files"]["provision.json"]
        if self.done.get("recognition", {}).get("checkedSha256") == pin:
            self.checked = True
            return
        if self.key is None:
            raise Stop("awaiting_recognition_check", 3, **KEY_AGAIN)
        self.done.pop("recognition", None)
        self.step("recognition", self.recognition_check)
        require(self.done["recognition"]["checkedSha256"] == pin, "recognition_checked_another_file")
        self.checked = True

    def recognition_check(self):
        chosen = self.c["recognition"]
        key, self.key = self.key, None
        try:
            binding = Path(chosen["binding"]).read_bytes()
        except OSError:
            raise Stop("recognition_binding_unreadable")
        # The binding names the provider project, so its copy does not stay.
        copy = self.root / "requests" / "recognition-binding.json"
        try:
            self.write(copy, binding, owned=True)
            return self.node("web2-host-compose-cli.ts", "--action", "recognition", "--request", self.request("recognition", {
                "provision": str(self.host / "provision.json"), "binding": str(copy), "credentials": "fd:0"}), installed=True, feed=key)
        finally:
            copy.unlink(missing_ok=True)

    def preflight(self):
        self.docker_held()  # A hold can be gone since Docker was checked.
        for script, bundle, *flags in (("web2-lifetime-preflight.ts", "lifetimes", "--require-host-admission"),
                                       ("web2-provisioning-preflight.ts", "preflight")):
            _, text = self.node(script, "--bundle", self.host / (bundle + ".json"), *flags, "--json", installed=True, allow=(0, 1))
            try:
                report = json.loads(text)
            except ValueError:
                raise Stop("preflight_failed", check=script)
            # The owner enters the two provider keys later, in the Wizard. A community
            # that comes back is registered, so the service for that can be gone.
            silent = [r for r in report["refusals"] if bundle == "preflight" and "returning" in self.c
                      and r["check"] == "endpoint_reachability" and r["status"] in ("REFUSE_UNREACHABLE", "REFUSE_MISMATCH")]
            later = silent + [r for r in report["refusals"] if bundle == "preflight" and r["check"] in ("storage_provider", "speech_provider")
                              and r["status"] == "REFUSE_MISSING_EVIDENCE"]
            refused = [{"check": r.get("check", r.get("name")), "status": r["status"]} for r in report["refusals"] if r not in later]
            require(not refused, "preflight_refused", refusals=refused)
            waiting = [r["check"] for r in report.get("waiting", [])]
            if waiting:
                raise Stop("waiting_for_current_block", 3, checks=waiting)
            require(report["ok"] or later, "preflight_refused", refusals=[])
            if silent:
                # A Handshake main address stays closed until its registrar has approved this very server.
                without = ("is registered, so setup goes on. But it opens only after the registrar has approved this server, and that needs the "
                           "registration service with its database: bring them back. " if "hostnameMode" in self.c else
                           "is registered and comes back without it. ")
                print(json.dumps({"status": "registration_service_silent", "next": "The registration service does not answer. This community "
                                  + without + "Check that the signing, publishing and recognition services are still there."}), flush=True)
        self.writers()  # One can have appeared since the folders were clear.
        return True

    def playback_attempt(self):
        """Only a complete unsigned setup-1 can fill a lost prepare entry."""
        try:
            row = self.node("web2-host-compose-cli.ts", "--action", "playback-attempt", "--request", self.host / "provision.json")
            status = self.provision("status")  # Independently recompute the commitment from the installed inputs.
            require(row["provisionSha256"] == self.saved["files"]["provision.json"]
                    and row["dockerSocketGid"] == self.done["engine"]["gid"]
                    and row["installationId"] == status["installationId"] == self.id
                    and row["issuerDigest"] == status["issuerDigest"] == self.done["issuer"]["issuerDigest"]
                    and row["commitmentDigest"] == status["commitmentDigest"]
                    and status["incompleteStarts"] == row["starts"]
                    and status["reusableSignatures"] == status["signingPairs"] == [], "private_live_preparation_changed")
        except (Stop, KeyError, ValueError, TypeError):
            raise Stop("private_live_attempt_incomplete", ready=False,
                       next="The site is closed. Recover the complete matching setup-1 records before retrying.") from None
        return {"attempt": "setup-1", "commitment": row["commitmentDigest"], "host": str(self.host)}

    def prepare(self):
        # A new attempt name each time. Stock provisioning keeps the old ones.
        count = self.done.get("attempts", 0) + 1
        self.done["attempts"] = count
        self.write(self.root / "steps.json", json.dumps(self.done))
        row = self.provision("prepare", "--attempt", f"setup-{count}")
        require(row["dockerSocketGid"] == self.done["engine"]["gid"], "docker_socket_group_changed")
        prepared = {"attempt": row["attemptId"], "commitment": row["commitmentDigest"], "host": str(self.host)}
        if "playback" in self.done:
            require(self.playback_attempt() == prepared, "private_live_preparation_changed")
        return prepared

    def provision(self, action, *args):
        return self.node("web2-host-provision-cli.ts", "--config", self.host / "provision.json", "--action", action, *args, installed=True)

    def review(self):
        commitment = self.done["prepare"]["commitment"]
        if self.approve is None:
            print(json.dumps({"review": self.saved["review"], "recognition": self.done["recognition"],
                              "commitment": commitment}, indent=2), flush=True)
            if not self.h.interactive():
                raise Stop("awaiting_review", 3, commitment=commitment)
            self.approve = self.h.ask("Type the commitment that the reviewer approved: ")
        require(self.approve == commitment, "approved_commitment_mismatch")
        return commitment

    def sign(self):
        self.node("web2-host-issuer-cli.ts", "--action", "sign", "--issuer-dir", self.keys / "issuer", "--provision-config",
                  self.host / "provision.json", "--attempt", self.done["prepare"]["attempt"], "--commitment", self.done["review"],
                  "--bootstrap-out", self.keys / "signed/bootstrap.json", "--binding-policy-out", self.keys / "signed/binding-policy.json",
                  installed=True)
        return True

    def temporary_agent(self):
        path = self.keys / "agent/socket/temporary"
        prefix, linux = self.h.tools(self.release)
        began, said = time.monotonic(), b""
        child = self.h.spawn([*prefix, str(linux / "web2-host-agent-cli.ts"), "--action", "serve", "--config",
                              str(self.host / "temporary-agent.json")])
        try:
            # Field 22, after the command name, which can contain spaces.
            ticks = Path(f"/proc/{child.pid}/stat").read_text().rpartition(")")[2].split()[19]
            deadline = time.monotonic() + 60
            while not (path.exists() and stat.S_ISSOCK(path.lstat().st_mode) and stat.S_IMODE(path.lstat().st_mode) == 0o600):
                require(child.poll() is None and time.monotonic() < deadline, "temporary_agent_failed")
                time.sleep(0.05)
        finally:
            if child.poll() is None:
                child.send_signal(signal.SIGTERM)
            try:
                said = child.communicate(timeout=60)[1]
            except subprocess.TimeoutExpired:
                child.kill()
                child.communicate()
        require(child.returncode == 0, "temporary_agent_failed")
        self.parts("web2-host-agent-cli.ts", began, said or b"")
        args = ["--temp-agent-socket", str(path), "--temp-agent-pid", str(child.pid), "--temp-agent-start-ticks", ticks]
        self.provision("verify-shutdown", *args)
        return args

    def provisioned(self):
        row = self.provision("provision", "--attempt", self.done["prepare"]["attempt"], "--bootstrap-signature",
                             self.keys / "signed/bootstrap.json", "--binding-policy-signature", self.keys / "signed/binding-policy.json",
                             *self.done["temporary_agent"])
        unit = row["diagnostics"]["systemdUnit"]
        return {**{k: unit[k] for k in ("unitName", "emittedUnitPath", "unitSha256")},
                "installation": row["diagnostics"]["paths"]["localInstallation"]}
