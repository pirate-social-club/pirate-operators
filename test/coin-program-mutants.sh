#!/usr/bin/env bash
# Like mutants.sh, for the server's code: one fault at a time, and the tests
# must notice. Ends with 1 if one of them does not. "1/2" and "2/2" are the two
# halves. ONLY=a-name,another tries just those. DRY=1 only looks whether every
# fault still has its place in the program. JOBS is how many run side by side.
set -u; cd "$(dirname "$0")/.."; root=$PWD; logs=${COIN_MUTANT_LOGS:-${TMPDIR:-/tmp}/coin-program-mutants}; mkdir -p "$logs"
PART=${1:-1/1}; JOBS=${JOBS:-5}; nth=0
# Everything lives in memory when /dev/shm is writable: the copies, the tests'
# small databases, and viem as two files in place of thousands.
mem=/dev/shm; [ -d "$mem" ] && [ -w "$mem" ] || mem=${TMPDIR:-/tmp}
export UNIT_DIR=$(mktemp -d "$mem/coin-unit-XXXXXX"); base=$UNIT_DIR/base; trap 'rm -rf "$UNIT_DIR"' EXIT
: > "$UNIT_DIR/said"
mkdir -p "$base/packages/community" "$base/packages/protocol" "$base/test" "$UNIT_DIR/entry" "$UNIT_DIR/logs"
cp -r packages/community-coin "$base/packages/"
cp packages/community/common.ts "$base/packages/community/"
cp packages/protocol/index.ts "$base/packages/protocol/"
cp package.json "$base/"
cp test/community-coin-ledger.test.ts test/community-coin-coin.test.ts test/community-coin-calls.test.ts test/community-coin-deliver.test.ts test/community-coin-funds.test.ts test/community-coin-page.test.ts test/community-coin-page-model.ts "$base/test/"
ln -s "$UNIT_DIR/node_modules" "$base/node_modules"
echo 'export * from "viem";' > "$UNIT_DIR/entry/index.js"; echo 'export * from "viem/accounts";' > "$UNIT_DIR/entry/accounts.js"
NODE_PATH=$root/node_modules "$root/node_modules/.bin/esbuild" "$UNIT_DIR"/entry/*.js --bundle --splitting --format=esm --platform=node --external:isows --external:ws --outdir="$UNIT_DIR/node_modules/viem" --log-level=error || exit 1
echo '{"name":"viem","type":"module","exports":{".":"./index.js","./accounts":"./accounts.js"}}' > "$UNIT_DIR/node_modules/viem/package.json"
one() { local n=$1 f=$2 a=$3 b=$4 d=$UNIT_DIR/$1; cp -a "$base" "$d"
  if ! python3 - "$d/packages/community-coin/$f" "$a" "$b" <<'P'
import sys; p,a,b=sys.argv[1:]; s=open(p).read(); assert s.count(a)==1,(a,s.count(a)); open(p,"w").write(s.replace(a,b))
P
  then echo "$n: fault not placed"
  elif [ -n "${DRY:-}" ]; then echo "$n: placed"
  elif (cd "$d" && SEEDS=2 timeout 60 node --test --test-concurrency=2 test/community-coin-*.test.ts >"$UNIT_DIR/logs/$n.log" 2>&1); then echo "$n: NOT NOTICED"
  elif grep -qE "^✖|^not ok" "$UNIT_DIR/logs/$n.log"; then echo "$n: noticed"; else echo "$n: did not run"; fi; rm -rf "$d"; }
try() { [ -z "${ONLY:-}" ] || [[ ,$ONLY, == *,$1,* ]] || return; nth=$((nth + 1)); [ $((nth % ${PART#*/})) = $((${PART%/*} % ${PART#*/})) ] || return
  while [ "$(jobs -rp | wc -l)" -ge "$JOBS" ]; do wait -n; done; one "$@" 2>&1 | tee -a "$UNIT_DIR/said" & }
L=ledger.ts; C=coin.ts; D=days.ts
try owed-ignores-arrived $L "JSON.stringify(arrived), member)" "JSON.stringify([]), member)"
try own-balance-ignored $L "(this.isChecked(c.member) ? 0 : this.due(c.member, arrived)), before" "0, before"
try always-funded $L "if (after > before && after > there)" "if (false)"
try paid-part-needed-again $L "if (after > before && after > there)" "if (plus.coins + plus.bonus > there - before)"
try paid-day-needs-coins $L "if (after > before && after > there)" "if (after > there)"
try no-most $L "Math.min(this.due(member, arrived), most, again?.coins || Infinity)" "Math.min(this.due(member, arrived), again?.coins || Infinity)"
try pays-what-was-planned $C "return a.coins === s.coins;" "return true;"
try no-second-look $C "if (this.ledger.stamp() !== stamp) continue;" ""
try scan-order $C "this.ledger.owed(arrived, member)" "this.ledger.owed(arrived)"
try latest-attempt $C "all.find((x) => x.attempt === l.attempt)" "all.at(-1)"
try coins-can-shrink $D "Math.max(0, sum(after, (d) => d.coins + d.bonus) - sum(before, (d) => d.coins + d.bonus))" "sum(after, (d) => d.coins + d.bonus) - sum(before, (d) => d.coins + d.bonus)"
try no-lowest-price $C "if (!Number.isFinite(shownDollars) || shownDollars <= 0) throw new Error(\"amount_invalid\");" ""
try rise-given-away $C "Math.max(dollars, shownDollars) * 0.995" "shownDollars * 0.995"
try stops-at-open $C "if (!(await this.#pay(c, send))) return null;" "if (!(await this.#pay(c, send))) return true;"
try never-shrinks $L "return { ...again, coins };" "return again;"
try pays-another-wallet $C "return !p || (!isSame(p.to, s.to) && this.ledger.isCurrent(s)) ? []" "return !p ? []"
try same-ids-after-new-key $L "this.#community, this.#signer.toLowerCase(), member, n" "this.#community, member, n"
try tomorrows-rule-for-today $L "last?.day === today ? today + 1 : today)" "today + 1)"
H=chain.ts
try fee-forgotten $H "(await from(usdm, room)) ?? " "(await from(usdm, 0n)) ?? "
try ether-not-checked $H "return eth >= own + kept ? { part, own } : null;" "return { part, own };"
try dust-exchanged $H "free < CENT ? 0n" "free < 1n ? 0n"
try asks-too-little $H "Math.ceil(dollars + feeWorth - has)" "Math.floor(dollars + feeWorth - has)"
try less-still-too-much $H "Math.floor(has - feeWorth)" "Math.floor(has)"
try dollars-ignored $H "free < want ? free : want" "want"
try draft-unchecked $C "const s = clean(wish); this.#db.prepare(\"insert into draft" "const s = wish; this.#db.prepare(\"insert into draft"
try less-without-new-money $C "f.missing > 0 && moneyCame && f.most" "f.missing > 0 && f.most"
try far-less $C "f.most >= dollars * 0.9" "f.most >= dollars * 0.8"
try old-question $C "row?.id === id && BigInt(held!) < holds ?" "row && BigInt(held!) < holds ?"
try shows-the-old-amount $C "pays: less ? f.most" "pays: less ? dollars"
try fees-left-behind $C 'await this.#inLine(() => this.chain.collect(this.#server, coin, () => this.mayPay())).catch((e) => failed.push(`fees ${String(e?.shortMessage ?? e)}`));' ''
try fees-stop-the-week $C 'await this.#inLine(() => this.chain.collect(this.#server, coin, () => this.mayPay())).catch((e) => failed.push(`fees ${String(e?.shortMessage ?? e)}`));' 'await this.#inLine(() => this.chain.collect(this.#server, coin, () => this.mayPay()));'
try fee-from-nowhere $H "(usdm >= inDollars ? await from(usdm - inDollars, 0n) : null)" "(await from(usdm - inDollars, 0n))"
try name-as-typed $C "{ ...c, ...l, state: \"live\", coins }" "{ ...l, ...c, state: \"live\", coins }"
try unknown-attempt $C " ?? all.findLast((x) => isSame(x.owner, owner))" ""
try only-the-newest $H "all.find((l) => l.rewards !== zeroAddress)" "all[0]"
try left-out-again $L "coalesce(max(s.rowid), 0), c.rowid" "c.rowid"
try nobody-told $C "if (!isAll) waiting.push(m);" ""
try rest-not-told $C "return send.coins === due || (send.coins === most ? false : null);" "return true;"
try typed-over-known $C "if (!wish || this.#attempts().some((a) => isSame(a.owner, owner))) return false;" "if (!wish) return false;"
try newer-contract-for-a-retry $C ", starters: this.#attempts().map((a) => a.starter)" ""
try adds-twice $C "if (came) return { coins: came, calls: [], note: last };" ""
try never-a-new-purchase $C 'this.#db.prepare("delete from adding where ceiling = ?").run(note);' ""
try somebody-elses-launch $H "args: [{ owner: s.owner," "args: [{ owner: s.signer,"
try no-least-on-add $H "coins * 97n / 100n" "0n"
try raises-for-anyone $H "if ((owner as Address).toLowerCase() === payer.toLowerCase()) calls.push" "calls.push"
try spends-more $H "amountInMaximum: most" "amountInMaximum: most * 2n"
try asks-for-money-again $C "if (came) return { came, note, has: 0, fee: 0, missing: 0, pays: 0 };" ""
try launch-not-looked-for $C "(await this.#isLive(payer, this.draft())) ? this.live().coins : 0" "0"
try purchase-not-seen $C "rise > 0n ? whole(rise * CEILING_PART) : 0" "0"
try unlisted-contract $H "s.starters?.find((x) => this.net.starters.includes(x)) ?? this.net.starters[0]" "s.starters?.[0] ?? this.net.starters[0]"
try any-wallet-adds $C 'if (!isSame(payer, this.live().owner)) throw new Error("wrong_wallet");' ""
try forgets-too-early $C "if (came) return { coins: came, calls: [], note: last };" "if (came) { this.added(last!); return { coins: came, calls: [], note: last }; }"
try emptied-wallet-forgotten $C "row?.id === id && BigInt(held!) < holds ?" "row?.id === id ?"
try looks-too-late $C 'what === "add" ? await this.came() :' 'what === "add" ? { came: 0, note: null } :'
try ticks-off-another $C 'delete from adding where ceiling = ?").run(note)' 'delete from adding").run()'
try only-the-first-attempt $C "this.#attempts().map((a) => a.starter)" "this.#attempts().slice(0, 1).map((a) => a.starter)"
try backup-asks-for-money $C "await this.#isLive(payer, this.draft())" "await this.confirm()"
try rules-from-the-look $C "this.ledger.setRules(c.perDay, c.streak, l.at);" "this.ledger.setRules(c.perDay, c.streak, Math.floor(Date.now() / 1000));"
try earlier-counts $C 'if (at < this.live().at) throw new Error("coin_not_started");' ''
try never-for-good $C "at > time - SURE" "true"
try for-good-too-soon $C "at > time - SURE" "false"
try never-compared $C "if (!found.length) return use(" "return use("
try compares-one-each $C "this.ledger.takeOver(found); i = 0;" "this.ledger.takeOver(found); return use(there, this.#arrived(open, was));"
try counts-nobody-new $C "if (member) who.add(member);" ""
try takes-over-anything $C "return p && isSame(p.to, s.to); });" "return p; });"
try week-without-comparing $C "coin = this.live(); await this.catchUp();" "coin = this.live();"
try goes-on-without-money $C 'if (e?.message === "fee_account_empty") break;' ''
try gives-up-at-once $H "i < (isFinal ? 1 : 10)" "i < 1"
try waits-for-a-refusal $H "i < (isFinal ? 1 : 10)" "i < 10"
try keeps-the-riddle $H 'throw has < DELIVERY_GAS * price ? new Error("fee_account_empty") : e;' 'throw e;'
try always-without-money $H "has < DELIVERY_GAS * price ?" "true ?"
try no-time-no-launch $H 'if (!event) throw new Error("launch_time_missing");' 'if (!event) return null;'
try no-wait-for-the-event $H "!event && i < 20" "false"
try any-launch $H "args: { rewards: l.rewards }, fromBlock" "fromBlock"
try half-a-minute $H "timeout: 5_000" "timeout: 30_000"
try palm-twice $L 'if (this.#all("select 1 from checked where subject_hash = ?", palm).length) throw new Error("palm_taken");' ''
try other-monday $D "Math.floor(day / 7) * 7" "Math.floor((day - 1) / 7) * 7 + 1"
try other-numbers $L "JSON.stringify([this.#community, this.#signer.toLowerCase(), member, n])" "JSON.stringify([this.#community, this.#signer.toLowerCase(), member, String(n)])"
try other-community $C "this.#id = keccak256(toHex(id));" "this.#id = keccak256(id as Hex);"
try gives-up-after-twelve $C "this.ledger.takeOver(found); i = 0;" "this.ledger.takeOver(found);"
try purse-not-compared $C "isPurse ? this.ledger.inTurn() : []" "[]"
try asks-for-everybody $L ".filter((m) => some.has(m))" ""
try other-moments $H "const at = blockNumber ?? await this.block()" "const at = blockNumber"
try lagging-is-empty $H "blockNumber !== undefined && e instanceof BaseError" "e instanceof BaseError"
try done-for-nothing $C "this.ledger.markDone(a.id, a.coins)" "this.ledger.markDone(a.id, 0)"
try settles-too-soon $C "(await this.chain.block()) - DEPTH" "(await this.chain.block())"
try pays-on-top $C "isUnsure = due > 0 && " "isUnsure = false && "
try counts-what-was-signed $C "isSame(p.to, s.to) ? p.coins : 0" "isSame(p.to, s.to) ? s.coins : 0"
try strangers-coins-count $C "isSame(p.to, s.to) ? p.coins : 0" "p.coins"
try rest-waits $C "(send.coins === most ? false : null)" "false"
try grows-again $L "most, again?.coins || Infinity)" "most)"
try any-member $L "/^0x[0-9a-f]{40}\$/.test(m)" "true"
try capital-letters $L "/^0x[0-9a-f]{40}\$/.test(m)" "/^0x[0-9a-f]{40}\$/i.test(m)"
try nobody-before-the-scan $L "this.wallet(member) ?? member as Address" "this.wallet(member) ?? zeroAddress"
try source-of-anybody $L 'if (known && known.member !== c.member) throw new Error("source_reused");' ""
try sent-again-another-day $L "known?.day ?? dayOf(c.at)" "dayOf(c.at)"
try source-forgotten $L 'if (!known) this.#db.prepare("insert into sources values (?,?,?)").run(c.source, c.member, day);' ""
try shrink-not-written $L 'this.#db.prepare("update sends set coins = ? where id = ?").run(coins, again.id);' ""
try main-chain $H "constructor(net: Network) { onlyTest(net.chainId);" "constructor(net: Network) {"
try main-signer $H "  onlyTest(net.chainId);" ""
try main-delivery $H "onlyTest(server.chain?.id); return server.account!;" "return server.account!;"
try main-community $C "onlyTest(chain.net.chainId);" ""
try handed-in-client $C "onlyTest(server.chain?.id);" ""
try signs-after-a-stop $H "await mayPay(); const signature" "const signature"
try sends-after-a-stop $H "simulateContract(call as any); await mayPay();" "simulateContract(call as any);"
try waits-after-a-stop $H "await mayPay(); if (i) await pause(300);" "if (i) await pause(300);"
try collects-after-a-stop $H "return false; await mayPay();" "return false;"
try stop-waits-for-the-block $H "if (!isOver) await mayPay(); }" "}"
try told-another-price $C "calls: this.chain.swap(wallet, c.coin, coins, least), dollars, least" "calls: this.chain.swap(wallet, c.coin, coins, least), dollars: await this.chain.worth(c.coin, coins), least"
try week-goes-on $C "for (const m of this.ledger.inTurn()) {
      await this.mayPay();" "for (const m of this.ledger.inTurn()) {"
try starts-after-a-stop $C "Promise<boolean | null> {
    await this.mayPay();" "Promise<boolean | null> {"
try stop-not-passed-on $C "this.chain.deliver(this.#server, c.rewards, s, () => this.mayPay())" "this.chain.deliver(this.#server, c.rewards, s)"
try stop-unknown-to-fees $C "this.chain.collect(this.#server, coin, () => this.mayPay())" "this.chain.collect(this.#server, coin)"
try no-return-recovery $L 'for (const r of rows) this.#db.prepare("insert into recovered values (?,?,?,?)").run(returnId, r.member, day, r.excess);' ''
try recovers-without-return $L 'if (!returnId) {' 'if (false) {'
try recovers-non-taken-over $L "and exists (select 1 from sends x join taken_over t on t.id = x.id where x.member = s.member and x.state = 'done')" ""
try repeats-return-settlement $L 'if (this.isReturnSettled(returnId)) {' 'if (false) {'
try recovered-ignored-in-due $L 'select member, coins as n from recovered ${only}' 'select member, 0 as n from recovered ${only}'
try same-day-paid-twice $L 'const take = Math.min(r.coins, left);' 'const take = 0;'
try same-day-boundary-off $L 'where member = ? and day >= ? and coins > 0' 'where member = ? and day > ? and coins > 0'
try ignores-conflicting-wallet-on-deliver $L 'if (this.conflicts(member).length || ' 'if (false && this.conflicts(member).length || '
try counts-before-return-final $C 'if (pending) throw new Error("try_again");' ''
try no-return-settlement-before-complete $C 'await this.#ensureReturnSettled();
      await this.#settleMemberOnReturn(done.member);' ''
try non-returned-absorbs-overpaid $C 'if (this.ledger.overpaid(done.member).length) {' 'if (false) {'
wait; cp "$UNIT_DIR"/logs/* "$logs/" 2>/dev/null
! grep -qvE ': (noticed|placed)$' "$UNIT_DIR/said"
