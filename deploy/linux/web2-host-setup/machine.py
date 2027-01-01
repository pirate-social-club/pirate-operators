"""Read-only observations for the host watcher. Run only under the setup lock."""
import ipaddress
import os
from pathlib import Path
import pwd
import re
import sys

from web2_host_setup_base import require, sha256
from web2_host_setup_attended import ATTENDED

FIELDS = ("Id", "ActiveState", "LoadState", "User", "ExecStart", "MainPID", "ControlGroup",
          "FragmentPath", "DropInPaths", "NeedDaemonReload", "Job")


def resident(user):
    row = pwd.getpwnam(user)
    return row.pw_uid, row.pw_gid


def unit(s, name):
    text = s.h.root(["/usr/bin/systemctl", "show", "--all", "--property="+",".join(FIELDS), name], seconds=10)[1]
    rows = [line.split("=", 1) for line in text.splitlines()]
    info = dict(rows)
    require(len(rows) == len(FIELDS) and info.keys() == set(FIELDS) and info["Id"] == name,
            "unit_state_unverified")
    if name == ATTENDED and info["ActiveState"] == "inactive":
        require(info["MainPID"] == "0" and not info["ControlGroup"], "attended_not_released")
        return info
    require(info["LoadState"] == "loaded" and info["NeedDaemonReload"] == "no"
            and info["User"] == s.fixed["serviceUser"], "setup_unit_changed")
    if name != ATTENDED:
        path = s.h.system / name
        require(info["FragmentPath"] == str(path) and path.resolve(strict=True) == path, "setup_unit_changed")
        info["sha256"] = sha256(path)
    if name == s.units["web"]:
        drop = s.h.system / (name+".d/site.conf")
        require(info["DropInPaths"] == str(drop) and drop.resolve(strict=True) == drop, "setup_unit_changed")
        info["dropSha256"] = sha256(drop)
    else:
        require(not info["DropInPaths"], "setup_unit_changed")
    # Setup emits one command with no quoting or escaped arguments.
    match = re.fullmatch(r"\{ path=(/\S+) ; argv\[\]=([^;{}]+) ; [^{}]*\}", info["ExecStart"])
    require(match and match[2].split()[0] == match[1], "unit_command_unverified")
    info["argv"] = match[2].split()
    return info


def processes(info, proc, groups):
    if info["ActiveState"] == "inactive":
        require(info["MainPID"] == "0" and not info["ControlGroup"], "service_state_conflict")
        return []
    name = info["Id"]
    require(info["ControlGroup"] == "/system.slice/" + name, "unit_group_changed")
    pids = sorted(map(int, (groups / name / "cgroup.procs").read_text().split()))
    pid = int(info["MainPID"])
    require(pid > 1 and pid in pids, "unit_process_changed")
    main = proc / str(pid)
    status = (main / "status").read_text()
    for key in ("Uid", "Gid"):
        match = re.search(rf"^{key}:[ \t]+([0-9 \t]+)$", status, re.M)
        require(match and match[1].split() == ["1000"]*4, "service_account_changed")
    require(os.readlink(main / "exe") == info["argv"][0]
            and (main / "cmdline").read_bytes() == ("\0".join(info["argv"])+"\0").encode(), "unit_command_unverified")
    return pids


def listening(proc, ports):
    result = {}
    for table in ("tcp", "tcp6"):
        path = proc / "net" / table
        if table == "tcp6" and not path.exists():
            continue
        for line in path.read_text().splitlines()[1:]:
            fields = line.split()
            address, number = fields[1].split(":")
            port = int(number, 16)
            if fields[3] != "0A" or port not in ports:
                continue
            packed = b"".join(int(address[i:i+8], 16).to_bytes(4, sys.byteorder) for i in range(0, len(address), 8))
            inode = int(fields[9])
            require(inode > 0 and inode not in result, "port_not_held_by_site")
            result[inode] = (port, str(ipaddress.ip_address(packed)))
    return result


def listeners(proc, pids, inner):
    ports = (80, 443, 8789, inner)
    rows = listening(proc, ports)
    if not rows:
        return []
    holders = {inode: set() for inode in rows}
    # Include foreign processes sharing an inherited descriptor. A different
    # listener on the same port also has to pass independently.
    for process in proc.iterdir():
        if not process.name.isdecimal():
            continue
        try:
            for descriptor in (process / "fd").iterdir():
                try:
                    match = re.fullmatch(r"socket:\[([0-9]+)\]", os.readlink(descriptor))
                except FileNotFoundError:
                    continue
                if match and int(match[1]) in holders:
                    holders[int(match[1])].add(int(process.name))
        except (FileNotFoundError, ProcessLookupError):
            continue
    require(rows == listening(proc, ports) and all(group and group <= set(pids) for group in holders.values()),
            "port_not_held_by_site")
    return sorted((port, address, inode, sorted(holders[inode])) for inode, (port, address) in rows.items())


def snapshot(s, proc=Path("/proc"), groups=Path("/sys/fs/cgroup/system.slice"), account=resident):
    user = s.fixed["serviceUser"]
    uid, gid = account(user)
    agent, web, attended = (unit(s, name) for name in (s.units["agent"], s.units["web"], ATTENDED))
    controller = attended if attended["ActiveState"] != "inactive" else web
    processes(agent, proc, groups)
    pids = processes(controller, proc, groups)
    require(web["argv"] == controller["argv"], "unit_command_unverified")
    return dict(web=web["ActiveState"], attended=attended["ActiveState"], agent=agent["ActiveState"],
                job=any(row["Job"] for row in (web, attended, agent)), user=user, uid=uid, gid=gid,
                webSha256=web["sha256"], agentSha256=agent["sha256"], dropSha256=web["dropSha256"],
                unit=controller["Id"], argv=controller["argv"], agentArgv=agent["argv"],
                pids=pids, sockets=listeners(proc, pids, s.c["ports"]["inner"]))
