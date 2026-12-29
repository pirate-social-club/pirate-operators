"""The owner's approval, the host's signatures and the two new units. The site still
runs."""
import json
import os
from pathlib import Path
import pwd
import re
import time

from base import KEYS, Stop, canonical_digest, digest, plain_path, require, say
from host import port_free, spare_ports
from names import Names
from prepare import Copy, installed
from units import agent_unit, web_unit

APPROVAL_WAIT = 1800  # Seconds to wait for the owner before releasing locks.


def ssh_login():
    """How the operator reached this server, for a line that the owner can copy.
    sudo drops the address, so look at the processes that started this one. None
    if there is no SSH session, and the line then has marked parts to fill in."""
    process = os.getpid()
    try:
        while process > 1:
            found = dict(row.partition("=")[::2] for row in Path(f"/proc/{process}/environ").read_text(errors="replace").split("\0"))
            parts = found.get("SSH_CONNECTION", "").split()
            if len(parts) == 4:
                user, address = os.environ.get("SUDO_USER") or pwd.getpwuid(os.getuid()).pw_name, parts[2]
                if not (re.fullmatch("[A-Za-z0-9._-]+", user) and re.fullmatch("[0-9A-Fa-f.:]+", address) and re.fullmatch("[0-9]{1,5}", parts[3])):
                    return None
                return {"destination": f"{user}@[{address}]" if ":" in address else f"{user}@{address}", "port": int(parts[3])}
            process = int(re.search(r"^PPid:\s*([0-9]+)$", Path(f"/proc/{process}/status").read_text(), re.M)[1])
    except (OSError, KeyError):
        pass
    return None


class Approved(Names, Copy):
    ssh = staticmethod(ssh_login)

    def ports(self):
        """The same address on a repeat, unless something else took a port."""
        saved = self.h.done.get("pagePorts")
        return saved if saved and all(map(port_free, saved)) else self.h.save("pagePorts", spare_ports())

    def owner(self):
        """The one human approval on this machine. It comes from the page and from
        nowhere else. The command waits here while the page is open."""
        first, attempt = self.h.done["first"], self.h.attempt()
        give_up = (self.h.done.get("candidate") or {}).get("giveUpLive")
        if getattr(self.h, "give_up_live", None):
            require(isinstance(give_up, dict) and give_up.get("id") == self.h.give_up_live
                    and isinstance(give_up.get("approvalNonce"), str), "owner_approval_needed_again")
            folder = self.w / f"owner-{first['requestSha256'][:16]}-{attempt}-{give_up['approvalNonce'][:16]}"
        else:
            require(give_up is None, "owner_approval_needed_again")
            folder = self.w / f"owner-{first['requestSha256'][:16]}-{attempt}"
        page, access = folder / "page.json", str(folder / "owner-access.txt")
        front, inner = self.ports()
        ssh = self.ssh()
        text = json.dumps({
            "schema": "pirate.web2-upgrade-approval-page/1", "prepareFile": first["config"], "planDigest": first["plan"],
            "requestSha256": first["requestSha256"], "reviewSha256": first["reviewSha256"], "directory": str(folder),
            "prepareSha256": first["configSha256"], "shipmentSha256": self.h.release,
            "frontPort": front, "innerPort": inner,
            **({"ssh": ssh} if ssh else {})})
        pin = self.h.put(page, text)
        if give_up is not None or not self.h.present(folder / "owner-approval.json"):
            say(status="owner_page_opening", readThisFile=access, attempt=attempt, next="The page is being prepared until this file exists. It holds the SSH command and the link for the owner.")
            waiting = Stop("awaiting_owner_approval", 3, readThisFile=access, attempt=attempt)
            try:
                with self.h.updates.on(self.h.hold_updates):
                    if hasattr(self.h, "set_running"):
                        self.h.set_running("awaiting_owner_approval", access)
                    try:
                        done = self.h.page_tool("serve", str(page), pin, check=False, seconds=APPROVAL_WAIT)
                    finally:
                        if hasattr(self.h, "set_running"):
                            self.h.set_running("preparing")
            except KeyboardInterrupt:
                raise waiting from None
            except Stop as error:
                if error.reason == "command_timed_out":
                    raise Stop("awaiting_owner_approval", 3, readThisFile=access, attempt=attempt,
                               next="The approval page closed after waiting for the owner so backups and another run are not blocked. Repeat the command to open a fresh link.") from None
                raise
            if done.returncode == 2:  # Closed before the owner approved.
                raise waiting
            code = re.search(rb'"error":"([a-z][a-z0-9_]{2,96})"', done.stderr)
            require(done.returncode == 0, "owner_page_refused", code=code[1].decode() if code else None)
        # Check it now. A bad signature must not cost any downtime.
        verified = json.loads(self.h.page_tool("verify", str(page), pin).stdout)
        record = verified["commitment"]
        file = Path(self.h.done["candidate"]["keys"]) / "owner-approval.json"
        self.h.put(file, json.dumps(record))
        return {"file": str(file), "page": str(page), "pageSha256": pin, "commitmentSha256": canonical_digest(record)}

    def issue(self):
        """The issuer keeps a complete record that matches this exact plan, signs a
        missing one, and refuses any other. So a repeat after a crash is safe. It
        also refuses its own half-written file, so move such a file aside."""
        first, paths = self.h.done["first"], self.h.done["candidate"]["value"]["signingAdmissionPaths"]
        for path in map(Path, paths.values()):
            kept = path.with_name(f"{path.name}.partial-{time.time_ns()}")
            if self.h.as_service(["aside", path, kept]) == b"moved":
                say(status="half_written_record_kept", file=str(kept))
        self.h.release_tool("web2-host-successor-issuer.ts", "--issuer-dir", KEYS / self.h.id / "issuer", "--prepare", first["config"],
                            "--plan", first["plan"], "--request", first["requestSha256"], "--shipment", self.h.release)
        return paths

    def same_owner_approval(self, digest):
        """The service account can write the owner's file and the prepared files. A
        changed one is never used, and the owner is asked again on a repeat."""
        if digest != self.h.done["owner"]["commitmentSha256"]:
            self.h.drop("owner")
            self.h.save("attempt", self.h.attempt())
            raise Stop("owner_approval_changed", next="The site was not stopped. Find out what changed the file. A repeat asks the owner again.")

    def second(self):
        try:
            record = json.loads(self.h.get(self.h.done["owner"]["file"]))
        except (Stop, ValueError):
            record = None
        self.same_owner_approval(canonical_digest(record))
        paths = self.h.done["issue"]
        row = self.pass_config(2, {"successorBootstrapFile": paths["bootstrapFile"], "successorPolicyFile": paths["bindingPolicyFile"],
                                   "controllerApprovalFile": self.h.done["owner"]["file"]})
        first = self.h.done["first"]
        require(row["complete"] and row["plan"] == first["plan"] and row["requestSha256"] == first["requestSha256"], "prepared_plan_changed")
        return row

    def operation(self):
        """This file is what the upgrade tool acts on, so it must hold the approval
        that was verified. One read serves both the check and the digest."""
        path = Path(self.h.done["second"]["review"]) / "operation-config.json"
        data = self.h.get(path)
        self.same_owner_approval(canonical_digest(json.loads(data).get("controllerApproval")))
        return {"file": str(path), "sha256": digest(data)}

    def agent(self):
        """Root writes the new unit itself. The release only confirms its digest."""
        unit, user = f"pirate-web2-agent-{self.h.id}.service", self.h.user()
        text, root, current = installed(self.h, unit, "web2-host-agent-cli.ts")
        require(text == agent_unit(self.h.id, user, root, current) and root == self.h.facts["priorRoot"], "installed_unit_unknown", unit=unit)
        config = Path(self.h.done["candidate"]["keys"]) / "agent.json"
        value = self.h.helper("agent-config", current=current, service=self.h.facts["service"], paths=self.h.done["issue"],
                              ownerApproval=self.h.done["owner"]["file"])
        self.same_owner_approval(value["upgrade"]["controllerApprovalDigest"])
        require(plain_path(value["controlDirectory"]), "agent_configuration_unexpected")
        self.h.put(config, json.dumps(value))
        new = agent_unit(self.h.id, user, self.h.done["place"]["root"], str(config))
        row = json.loads(self.h.release_tool("web2-host-agent-cli.ts", "--action", "emit-unit", "--config", config).stdout)
        require(row["unitName"] == unit and row["unitSha256"] == digest(new), "unit_differs_from_release", unit=unit)
        return {"config": str(config), "controlDirectory": value["controlDirectory"], "old": text, "new": new}

    def web(self):
        """Update the release folder and file limit. The group, the runtime
        folder and the configuration come from the installed unit, and the
        site.conf drop-in stays."""
        unit, user = f"pirate-web2-{self.h.id}.service", self.h.user()
        text, root, config = installed(self.h, unit, "web2-service-boot.ts")
        group = re.search(r"^SupplementaryGroups=([1-9][0-9]*)$", text, re.M)
        runtime = re.search(r"^RuntimeDirectory=(\S+)$", text, re.M)
        group, runtime = group and group[1], runtime and runtime[1]
        previous = "LimitNOFILE=" not in text
        require(text == web_unit(self.h.id, user, root, config, group, runtime, previous=previous)
                and root == self.h.facts["priorRoot"]
                and config == self.h.facts["service"], "installed_unit_unknown", unit=unit)
        new = web_unit(self.h.id, user, self.h.done["place"]["root"], config, group, runtime)
        found = self.h.helper("web-unit", previous=previous, service=config, bootstrap=self.h.done["issue"]["bootstrapFile"], unit={
            "installationId": self.h.id, "unitName": unit, "serviceUser": user, "keyAgentUnit": f"pirate-web2-agent-{self.h.id}.service",
            **({"dockerSocketGid": int(group)} if group else {}), **({"runtimeDirectory": "/run/" + runtime} if runtime else {})})
        require(found == {"old": digest(text), "new": digest(new)}, "unit_differs_from_release", unit=unit)
        return {"old": text, "new": new}

    def plan(self):
        web, agent = f"pirate-web2-{self.h.id}.service", f"pirate-web2-agent-{self.h.id}.service"
        return {"web": web, "agent": agent,
                **{side: {web: self.h.done["web"][side], agent: self.h.done["agent"][side]} for side in ("old", "new")}}

    def rest(self):
        candidate = self.h.done.get("candidate")
        if getattr(self.h, "give_up_live", None) or (isinstance(candidate, dict) and "giveUpLive" in candidate):
            if "owner" in self.h.done:
                self.h.drop("owner")
                self.h.save("attempt", self.h.attempt())
        for name in ("owner", "issue", "second", "operation", "agent", "web", "plan"):
            self.h.step(name, getattr(self, name))
        return self.h.done["plan"]
