#!/bin/bash -p
# Runs managed-worker-update.mjs without swap, core dumps, inherited environment or stray output.
#   NODE_BIN=/absolute/node CLOUDFLARE_API_TOKEN=... bash -p managed-worker-update.sh plan --state DIR --target FILE
# The token goes to the program on stdin, never in arguments. Only its JSON result is printed.

# Without -p bash imports functions from BASH_FUNC_* variables, and one named printf would receive the token.
# This check uses only keywords and a path with a slash, which no function can replace. The unset element ends the shell.
{ [[ $- == *p* ]] || { /usr/bin/printf '{"ok":false,"phase":"wrapper","code":"start_with_bash_p"}\n'; stop=${BASH_VERSINFO[99]:?}; }; } 2>/dev/null

set +x -u
umask 077
fail() { builtin printf '{"ok":false,"phase":"wrapper","code":"%s"}\n' "$1"; exit 1; }
ulimit -c 0 2>/dev/null || fail core_dumps_not_disabled
builtin printf 0 2>/dev/null > /proc/self/coredump_filter || fail core_dumps_not_disabled

self=$(/usr/bin/realpath -- "$0")
stage=${WORKER_UPDATE_STAGE:-}
swap=unknown
# The line of cgroup v2 starts with 0:: and is not the first one where an old controller such as net_cls is mounted too.
group=
while IFS= read -r line; do [[ $line != 0::* ]] || group=${line#0::}; done < /proc/self/cgroup
[[ -z $group ]] || read -r swap 2>/dev/null < "/sys/fs/cgroup$group/memory.swap.max"
if [[ $swap != 0 ]]; then
  case $stage in
    "")
      # Hand the token over in a pipe and replace this process, so that the one waiting outside the scope never holds it.
      token=${CLOUDFLARE_API_TOKEN:-}
      [[ -n $token ]] || fail token_missing
      exec 0< <(builtin printf %s "$token")
      exec /usr/bin/env -u CLOUDFLARE_API_TOKEN WORKER_UPDATE_STAGE=outside /bin/bash -p "$self" "$@"
      ;;
    outside)
      result=$(WORKER_UPDATE_STAGE=inside /usr/bin/systemd-run --user --scope --quiet -p MemorySwapMax=0 -- /bin/bash -p "$self" "$@" 2>/dev/null)
      code=$?
      [[ $result == \{* ]] || fail scope_failed
      builtin printf '%s\n' "$result"
      exit "$code"
      ;;
    *) fail swap_limit_not_active ;;
  esac
fi

if [[ -n $stage ]]; then IFS= read -r -d '' token; else token=${CLOUDFLARE_API_TOKEN:-}; fi
unset CLOUDFLARE_API_TOKEN
[[ -n $token ]] || fail token_missing
node=${NODE_BIN:-}
[[ $node == /* && -x $node ]] || fail node_missing
here=$(/usr/bin/dirname -- "$self")
result=$(builtin printf %s "$token" | /usr/bin/env -i PATH=/usr/bin:/bin LANG=C "$node" "$here/managed-worker-update.mjs" "$@" 2>/dev/null)
code=$?
unset token
[[ $result == \{* ]] || fail no_result
builtin printf '%s\n' "$result"
exit "$code"
