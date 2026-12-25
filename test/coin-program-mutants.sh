#!/usr/bin/env bash
# Like coin-mutants.sh, for the coin program's TypeScript code: one fault at a
# time, the program tests must notice every planted fault.
# "1/2" and "2/2" run the two halves side by side.
set -u
cd "$(dirname "$0")/.."
root=$PWD
work=$(mktemp -d "${TMPDIR:-/tmp}/coin-program-mutants.XXXXXX")
export UNIT_DIR=$(mktemp -d "${TMPDIR:-/tmp}/coin-unit.XXXXXX")
trap 'rm -rf "$work" "$UNIT_DIR"' EXIT
PART=${1:-1/1}
nth=0
mine() { nth=$((nth + 1)); [ $((nth % ${PART#*/})) = $((${PART%/*} % ${PART#*/})) ]; }
# ONLY=a-name,another tries just those.
try() {
  local n=$1 f=$2 a=$3 b=$4 d=$work/$1
  [ -z "${ONLY:-}" ] || [[ ,$ONLY, == *,$n,* ]] || return
  mkdir -p "$d/packages" "$d/test"
  cp -r packages/community-coin "$d/packages/community-coin"
  ln -sfn "$root/packages/community" "$d/packages/community"
  cp package.json "$d/"
  cp test/community-coin-{ledger,coin,calls,deliver,funds,page}.test.ts test/community-coin-page-model.ts "$d/test/"
  ln -sfn "$root/node_modules" "$d/node_modules"
  python3 - "$d/packages/community-coin/$f" "$a" "$b" <<'P' || { echo "$n: fault not placed"; return; }
import sys
p, a, b = sys.argv[1:]
s = open(p).read()
assert s.count(a) == 1, (a, s.count(a))
open(p, "w").write(s.replace(a, b))
P
  if (cd "$d" && SEEDS=2 timeout 60 node --test test/community-coin-*.test.ts >out.log 2>&1); then
    echo "$n: NOT NOTICED"
  elif grep -qE "^✖|^not ok" "$d/out.log"; then
    echo "$n: noticed"
  else
    echo "$n: did not run"
  fi
}
L=ledger.ts; C=coin.ts; D=days.ts
mine && { try owed-ignores-arrived $L " or id in (select value from json_each(?1))" " or ?1 = ''" & try own-balance-ignored $L "(this.isChecked(c.member) ? 0 : this.balance(c.member))" "0" & try always-funded $L "plus.coins + plus.bonus <= free" "true" & try no-most $L "Math.min(this.balance(member), most)" "this.balance(member)" & wait; }
mine && { try pays-what-was-planned $C "if (isExact(s, p)) return true;" "return true;" & try no-second-look $C "if (this.ledger.stamp() !== stamp) continue;" "" & try scan-order $C "this.ledger.owed(arrived.map((s) => s.id), member))" "this.ledger.owed(arrived.map((s) => s.id)))" & try latest-attempt $C "all.find((x) => x.attempt === l.attempt)" "all.at(-1)" & wait; }
mine && { try coins-can-shrink $D "Math.max(0, sum(after, (d) => d.coins + d.bonus) - sum(before, (d) => d.coins + d.bonus))" "sum(after, (d) => d.coins + d.bonus) - sum(before, (d) => d.coins + d.bonus)" & try no-lowest-price $C "if (!Number.isFinite(shownDollars) || shownDollars <= 0) throw new Error(\"amount_invalid\");" "" & try rise-given-away $C "Math.max(now, shownDollars) * 0.995" "shownDollars * 0.995" & try stops-at-open $C "if (!(await this.#pay(c, s))) return null;" "{ await this.#pay(c, s); return true; }" & wait; }
mine && { try never-shrinks $C "if (s.coins > most) {" "if (false) {" & try pays-another-wallet $C "if (!isSame(p.to, s.to) && this.ledger.isCurrent(s)) return false;" "" & try same-ids-after-new-key $L "this.#community, this.#signer.toLowerCase(), member, n" "this.#community, member, n" & try tomorrows-rule-for-today $L "last?.day === today ? today + 1 : today)" "today + 1)" & wait; }
H=chain.ts
mine && { try fee-forgotten $H "(await from(usdm, room)) ?? " "(await from(usdm, 0n)) ?? " & try ether-not-checked $H "return eth >= own + kept ? { part, own } : null;" "return { part, own };" & try dust-exchanged $H "free < CENT ? 0n" "free < 1n ? 0n" & try asks-too-little $H "Math.ceil(dollars + feeWorth - has)" "Math.floor(dollars + feeWorth - has)" & wait; }
mine && { try less-still-too-much $H "Math.floor(has - feeWorth)" "Math.floor(has)" & try dollars-ignored $H "free < want ? free : want" "want" & try draft-unchecked $C "const s = clean(wish); this.#db.prepare(\"insert into draft" "const s = wish; this.#db.prepare(\"insert into draft" & wait; }
mine && { try less-without-new-money $C "f.missing > 0 && moneyCame && f.most" "f.missing > 0 && f.most" & try far-less $C "f.most >= dollars * 0.9" "f.most >= dollars * 0.8" & try old-question $C "row?.id === id && BigInt(held!) < holds ?" "row && BigInt(held!) < holds ?" & try shows-the-old-amount $C "pays: less ? f.most" "pays: less ? dollars" & wait; }
mine && { try fees-left-behind $C 'await this.#inLine(() => this.chain.collect(this.#server, coin)).catch((e) => failed.push(`fees ${String(e?.shortMessage ?? e)}`));' '' & try fees-stop-the-week $C 'await this.#inLine(() => this.chain.collect(this.#server, coin)).catch((e) => failed.push(`fees ${String(e?.shortMessage ?? e)}`));' 'await this.#inLine(() => this.chain.collect(this.#server, coin));' & wait; }
mine && { try fee-from-nowhere $H "(usdm >= inDollars ? await from(usdm - inDollars, 0n) : null)" "(await from(usdm - inDollars, 0n))" & try name-as-typed $C "{ ...c, ...l, state: \"live\", coins }" "{ ...l, ...c, state: \"live\", coins }" & try unknown-attempt $C " ?? all.findLast((x) => isSame(x.owner, owner))" "" & try only-the-newest $H "all.find((l) => l.rewards !== zeroAddress)" "all[0]" & wait; }
mine && { try left-out-again $L "coalesce(max(s.rowid), 0), c.rowid" "c.rowid" & try nobody-told $C "if (!isAll) waiting.push(m);" "" & try rest-not-told $C "? !this.ledger.balance(member) : null" "? true : null" & try typed-over-known $C "if (!wish || this.#attempts().some((a) => isSame(a.owner, owner))) return false;" "if (!wish) return false;" & wait; }
mine && { try newer-contract-for-a-retry $C ", starters: this.#attempts().map((a) => a.starter)" "" & try adds-twice $C "if (came) return { coins: came, calls: [], note: last };" "" & try never-a-new-purchase $C 'this.#db.prepare("delete from adding where ceiling = ?").run(note);' "" & try somebody-elses-launch $H "args: [{ owner: s.owner," "args: [{ owner: s.signer," & wait; }
mine && { try no-least-on-add $H "coins * 97n / 100n" "0n" & try raises-for-anyone $H "if ((owner as Address).toLowerCase() === payer.toLowerCase()) calls.push" "calls.push" & try spends-more $H "amountInMaximum: most" "amountInMaximum: most * 2n" & wait; }
mine && { try asks-for-money-again $C "if (came) return { came, note, has: 0, fee: 0, missing: 0, pays: 0 };" "" & try launch-not-looked-for $C "(await this.#isLive(payer, this.draft())) ? this.live().coins : 0" "0" & try purchase-not-seen $C "rise > 0n ? whole(rise * CEILING_PART) : 0" "0" & wait; }
mine && { try unlisted-contract $H "s.starters?.find((x) => this.net.starters.includes(x)) ?? this.net.starters[0]" "s.starters?.[0] ?? this.net.starters[0]" & try any-wallet-adds $C 'if (!isSame(payer, this.live().owner)) throw new Error("wrong_wallet");' "" & try forgets-too-early $C "if (came) return { coins: came, calls: [], note: last };" "if (came) { this.added(last!); return { coins: came, calls: [], note: last }; }" & try emptied-wallet-forgotten $C "row?.id === id && BigInt(held!) < holds ?" "row?.id === id ?" & try looks-too-late $C 'what === "add" ? await this.came() :' 'what === "add" ? { came: 0, note: null } :' & wait; }
mine && { try ticks-off-another $C 'delete from adding where ceiling = ?").run(note)' 'delete from adding").run()' & try only-the-first-attempt $C "this.#attempts().map((a) => a.starter)" "this.#attempts().slice(0, 1).map((a) => a.starter)" & try backup-asks-for-money $C "await this.#isLive(payer, this.draft())" "await this.confirm()" & wait; }
mine && { try rules-from-the-look $C "this.ledger.setRules(c.perDay, c.streak, l.at);" "this.ledger.setRules(c.perDay, c.streak, Math.floor(Date.now() / 1000));" & try earlier-counts $C 'if (at < c.at) throw new Error("coin_not_started");' '' & try never-for-good $C "at > time - SURE" "true" & try for-good-too-soon $C "at > time - SURE" "false" & wait; }
mine && { try never-compared $C "return (this.#caughtUp ??= this.#compare().catch((e) => { this.#caughtUp = null; throw e; }));" "return Promise.resolve();" & try compares-one-each $C "left.push(s.member);" "" & try stays-behind $C "this.#caughtUp = null; throw e;" "throw e;" & try scan-not-compared $C "palm, at); this.#caughtUp = null; }" "palm, at); }" & wait; }
mine && { try takes-over-anything $C "if (p && isSame(p.to, s.to)) { this.ledger.takeOver" "if (p) { this.ledger.takeOver" & try week-without-comparing $C "coin = this.live(); await this.catchUp();" "coin = this.live();" & try goes-on-without-money $C 'if (e?.message === "fee_account_empty") break;' '' & try takes-over-twice $L "if (this.next(s.member).id === s.id) this.#start(s, coins);" "this.#start(this.next(s.member), coins);" & wait; }
mine && { try gives-up-at-once $H "i < (isFinal ? 1 : 10)" "i < 1" & try waits-for-a-refusal $H "i < (isFinal ? 1 : 10)" "i < 10" & try keeps-the-riddle $H 'throw has < DELIVERY_GAS * price ? new Error("fee_account_empty") : e;' 'throw e;' & try always-without-money $H "has < DELIVERY_GAS * price ?" "true ?" & wait; }
mine && { try no-time-no-launch $H 'if (!event) throw new Error("launch_time_missing");' 'if (!event) return null;' & try no-wait-for-the-event $H "!event && i < 20" "false" & try any-launch $H "args: { rewards: l.rewards }, fromBlock" "fromBlock" & try half-a-minute $H "timeout: 5_000" "timeout: 30_000" & try palm-twice $L 'if (this.#all("select 1 from checked where subject_hash = ?", palm).length) throw new Error("palm_taken");' '' & wait; }
mine && { try other-monday $D "Math.floor(day / 7) * 7" "Math.floor((day - 1) / 7) * 7 + 1" & try other-numbers $L "JSON.stringify([this.#community, this.#signer.toLowerCase(), member, n])" "JSON.stringify([this.#community, this.#signer.toLowerCase(), member, String(n)])" & try other-community $C "this.#id = keccak256(toHex(id));" "this.#id = keccak256(id as Hex);" & wait; }
