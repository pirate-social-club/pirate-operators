"""Probe only: how often each order comes, and what systemd did."""
import os, pwd, shutil, subprocess, sys, time
from collections import Counter
from pathlib import Path
L=Path("deploy/linux").resolve(); sys.path.insert(0,str(L/"web2-upgrade-host"))
from units import agent_unit, web_unit
R=Path("/opt/pirate-updates-test"); S=Path("/etc/systemd/system"); N="agent-site-1"
A,W=f"pirate-web2-agent-{N}.service",f"pirate-web2-{N}.service"
def run(*a): return subprocess.run(a,check=True,stdout=subprocess.PIPE,text=True).stdout.strip()
def ts(u,p): return int(run("systemctl","show","--value","--property="+p+"TimestampMonotonic",u))
src=subprocess.run(["git","-c","safe.directory=*","show",os.environ["OLD"]+":test/fixtures/web2-system-updates-host.py"],check=True,stdout=subprocess.PIPE,text=True).stdout
new=Path("test/fixtures/web2-system-updates-host.py").read_text()
def program(t):
    b=t.split('PROGRAM = """',1)[1].split('""" % ROOT',1)[0]
    return (b.encode().decode("unicode_escape")) % R
for d in ("toolchain/node_modules/tsx/dist","source/deploy/linux"): (R/d).mkdir(parents=True)
shutil.copy(sys.argv[1],R/"toolchain/node"); (R/"toolchain/node_modules/tsx/dist/loader.mjs").touch()
f=R/"started"; f.touch(); f.chmod(0o666); user=pwd.getpwnam("nobody").pw_name
def trial(label,prog,order,n,after=True,busy=0):
    for x in ("web2-host-agent-cli.ts","web2-service-boot.ts"): (R/"source/deploy/linux"/x).write_text(prog)
    (S/A).write_text(agent_unit(N,user,str(R),"/none.json")); w=web_unit(N,user,str(R),"/none.json")
    if not after: w="\n".join(l for l in w.split("\n") if not l.startswith("After="))
    (S/W).write_text(w); run("systemctl","daemon-reload"); run("systemctl","start",W)
    load=[subprocess.Popen([sys.argv[1],"-e","for(;;);"]) for _ in range(busy)]
    c=Counter()
    try:
        for _ in range(n):
            time.sleep(.2); run("systemctl","reset-failed"); f.write_text(""); run("systemctl","restart",*order)
            end=time.monotonic()+15
            while len(f.read_text().split())<2 and time.monotonic()<end: time.sleep(.02)
            ws,ae,ax=ts(W,"ExecMainStart"),ts(A,"ActiveEnter"),ts(A,"ActiveExit")
            how="after new agent ready" if ws>=ae else "on old agent, before it left" if ws<=ax else "WHILE NO AGENT WAS READY"
            c[" ".join(f.read_text().split())+" | site started "+how]+=1
    finally:
        for p in load: p.kill(); p.wait()
    print(label,"load",busy,dict(c),flush=True)
o,nw=program(src),program(new)
trial("old test (site first)",o,(W,A),40); trial("old test (site first)",o,(W,A),40,busy=8)
trial("new test (agent first)",nw,(A,W),8); trial("new test (agent first)",nw,(A,W),8,busy=8)
trial("new test, unit without After=",nw,(A,W),5,after=False)
run("systemctl","stop",W,A)
