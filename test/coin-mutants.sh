#!/usr/bin/env bash
# Puts one fault at a time into a copy of the community coin contracts; the
# Solidity tests must notice every planted fault.
# "1/2" and "2/2" run the two halves side by side.
set -u
cd "$(dirname "$0")/.."
root=$PWD
work=$(mktemp -d "${TMPDIR:-/tmp}/coin-mutants.XXXXXX")
trap 'rm -rf "$work"' EXIT
PART=${1:-1/1}
nth=0
mine() { nth=$((nth + 1)); [ $((nth % ${PART#*/})) = $((${PART%/*} % ${PART#*/})) ]; }
try() {
  local n=$1 f=$2 a=$3 b=$4 d=$work/$1
  mkdir -p "$d/contracts" "$d/test/solidity"
  cp -r contracts/coin "$d/contracts/coin"
  cp -r test/solidity/coin "$d/test/solidity/coin"
  cp foundry.toml "$d/"
  ln -sfn "$root/node_modules" "$d/node_modules"
  python3 - "$d/contracts/coin/$f" "$a" "$b" <<'P' || { echo "$n: fault not placed"; return; }
import sys
p, a, b = sys.argv[1:]
s = open(p).read()
assert s.count(a) == 1, (a, s.count(a))
open(p, "w").write(s.replace(a, b))
P
  if (cd "$d" && FOUNDRY_FUZZ_RUNS=64 forge test --offline --match-path "test/solidity/coin/*.t.sol" --fail-fast >out.log 2>&1); then
    echo "$n: NOT NOTICED"
  elif grep -q "FAIL" "$d/out.log"; then
    echo "$n: noticed"
  else
    echo "$n: did not build"
  fi
}
D=DailyRewards.sol
C=CoinStarter.sol
mine && { try no-id-check $D "if (paid[id].to != address(0)) revert AlreadySent();" "" & try id-not-marked $D "paid[id] = Paid(to, uint96(amount));" "" & try any-signer $D "!= signer) revert" "== address(0)) revert" & try receiver-unsigned $D "abi.encode(SEND, id, to, amount)" "abi.encode(SEND, id, amount)" & wait; }
mine && { try no-ceiling $D "if (sentToday + amount > dailyCeiling) revert OverTodaysCeiling();" "" & try ceiling-not-counted $D "sentToday += amount;" "" & try day-never-resets $D "if (now_ != day) (day, sentToday) = (now_, 0);" "" & try pause-ignored $D "if (paused) revert IsPaused();" "" & wait; }
mine && { try raise-replaces $D "dailyCeiling += by;" "dailyCeiling = by;" & try anyone-raises $D "raiseDailyCeiling(uint256 by) external onlyOwner" "raiseDailyCeiling(uint256 by) external" & try looks-elsewhere $D "there = coin.balanceOf(who);" "there = coin.balanceOf(address(this));" & try zero-send $D "amount == 0 || " "" & wait; }
mine && { try left-ignores-pause $D "paused || used" "used" & try second-launch $C "if (address(started[msg.sender][s.community].rewards) != address(0)) revert AlreadyStarted();" "" & try free-start $C "if (msg.value == 0) revert PurchaseFailed();" "" & try least-ignored $C "if (coins < minCoins) revert TooFewCoins(coins);" "" & wait; }
mine && { try market-opens-again $C "m.burn(START, END, 0);" "m.burn(START, END, ALL_COINS / 1000);" & try fees-to-caller $C "m.collect(address(rewards), START" "m.collect(msg.sender, START" & try pays-pretenders $C "if (factory.getPool(coin, address(weth), FEE) != msg.sender) revert NotAMarket();" "" & try takes-spoiled-address $C " && factory.getPool(coin, address(weth), FEE) == address(0)" "" & wait; }
mine && { try wrong-side $C "coin < address(weth) && " "" & try ceiling-too-high $C "coins / 20" "coins / 10" & try crumbs-left $C "IERC20(coin).balanceOf(address(this)));" "coins);" & try half-locked $C 'START, END, ALL_COINS, ""' 'START, END, ALL_COINS / 2, ""' & wait; }
mine && { try other-price $C "START_PRICE = 1_955_444_564_942_424_144_232_959" "START_PRICE = 1_955_444_564_942_424_144_232_960" & try foreign-rewards $C "if (address(m) == address(0)) revert NotStartedHere();" "" & try launch-forgotten $C "started[msg.sender][s.community] = Launch(rewards, s.attempt);" "" & try gift-for-giver $C "_buy(_marketOf(rewards), address(rewards))" "_buy(_marketOf(rewards), msg.sender)" & wait; }
mine && { try other-wallet-pays $C "if (msg.sender != s.owner) revert WrongWallet();" "" & try limit-too-low $C "NO_LIMIT = 1_461_446_703_485_210_103_287_273_052_203_988_822_378_723_970_341" "NO_LIMIT = 19_554_445_649_424_241_442_329_590" & try attempt-forgotten $C "Launch(rewards, s.attempt)" "Launch(rewards, 0)" & try launch-for-nothing $C "coins == 0 || " "" & try change-stays-here $C " || uint256(spent) != msg.value" "" & wait; }
:
