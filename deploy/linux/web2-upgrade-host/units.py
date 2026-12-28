"""Both units of the site, byte for byte as the release renders them. Root writes
only text from here, and the release confirms the digests."""
from base import UNSAFE, plain_path, require


def exec_start(root, program, rest):
    """web2-host-provision.ts and web2-host-agent.ts."""
    return (f"{root}/toolchain/node --import {root}/toolchain/node_modules/tsx/dist/loader.mjs "
            f"{root}/source/deploy/linux/{program} {rest}")


def unit_tail(line):
    return [f"ExecStart={line}", "StandardOutput=null", "StandardError=journal", "Restart=on-failure", "RestartSec=5",
            "Environment=PATH=/usr/bin:/bin", "UMask=0077", "", "[Install]", "WantedBy=multi-user.target", ""]


def web_unit(name, user, root, config, group=None, runtime=None, *, previous=False):
    """Byte for byte `renderSystemdSystemUnit`, web2-host-provision.ts."""
    needs = " ".join(["network-online.target", *(["docker.socket", "docker.service"] if runtime else []), f"pirate-web2-agent-{name}.service"])
    return unit_text((name, user, root, config, group or "", runtime or ""), [
        "[Unit]", f"Description=Pirate Web2 Host Service ({name})", f"After={needs}", f"Wants={needs}", "",
        "[Service]", "Type=simple", *([] if previous else ["LimitNOFILE=65536"]),
        f"User={user}", *([f"SupplementaryGroups={group}"] if group else []),
        *([f"RuntimeDirectory={runtime}", "RuntimeDirectoryMode=0700", "RuntimeDirectoryPreserve=yes"] if runtime else []),
        *unit_tail(exec_start(root, "web2-service-boot.ts", config))])


def agent_unit(name, user, root, config):
    """Byte for byte `renderWeb2HostAgentSystemdUnit`, web2-host-agent.ts."""
    return unit_text((name, user, root, config), [
        "[Unit]", f"Description=Pirate Web2 Managed Key Agent ({name})", "After=local-fs.target", "",
        "[Service]", "Type=notify", "NotifyAccess=all", f"User={user}",
        *unit_tail(exec_start(root, "web2-host-agent-cli.ts", f"--action serve --config {config}"))])


def unit_text(values, lines):
    """No value can add a line, a second argument or a specifier. The program
    starts with `/`, so it has no prefix such as `+` or `!` either."""
    require(not any(UNSAFE.search(v) for v in values) and plain_path(values[2]) and plain_path(values[3]), "unit_value_unsafe")
    return "\n".join(lines)
