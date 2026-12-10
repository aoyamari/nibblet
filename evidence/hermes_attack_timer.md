# Hermes Attack Audit: commit d112bb3 "agent: autonomous timer + guards"

**Audited**: agent.mjs, deploy/stocksmaxxing-agent.service, deploy/stocksmaxxing-agent.timer, config/agent.base.json  
**Date**: 2026-12-09  
**Method**: Static analysis, trace-through of all guard paths, mutation coverage review  
**Pre-existing coverage**: 21/21 T11 mutants caught, group K tests pass (guards: gate, kill switch, daily cap, ETH floor, nothing to do, run log), 112/112 agent tests pass

---

## A1 — Griefing: Dust USDC Triggers allocate, Burns Daily TX Slots

**Severity**: HIGH  
**Repro**: Attacker sends 0.000001 USDC via `transferWithAuthorization` to the vault. The next agent cycle sees `inflow > 0`, scans logs, pairs the `AuthorizationUsed` + `Transfer`, simulates `allocate(refs)` successfully, and sends the allocate tx — consuming 1 of 6 daily slots. Repeat 6× → all daily tx burned. Genuine buys blocked until next UTC day.

**Root cause**: `runCycle` lines 604–612. The "nothing to do" idle check only fires when `inflow === 0n && budget < params.limits.minBuy`. ANY non-zero inflow, no matter how small, proceeds to the full allocate path — log scan, simulation, cross-RPC check — and if the EIP-3009 payment is well-formed (AuthorizationUsed + Transfer in the same tx, correct order), the allocate simulation succeeds and the tx is sent.

**Dust attack cost** (attacker pays):
- Gas for `transferWithAuthorization` (~$0.01–0.05 on Base)
- The dust USDC itself (negligible)
- 6 × ~$0.02 ≈ $0.12 total to DOS the agent for a day

**x402 $0.01 revenue impact**: A `minAllocateUsd` threshold set above $0.01 (e.g., $0.10) would block legitimate $0.01 preflight revenue from ever being allocated. The revenue would sit in vault balance (`balance > recordedBalance`) indefinitely, never moved to `investTotal`.

**Recommended fix**: Add `minAllocateUsd` config (default e.g., $0.10). When `inflow > 0` but `inflow < minAllocateUsd`, skip the allocate path entirely — no log scan, no simulation, no tx. The idle check becomes:
```
if (inflow < cfg.minAllocateUsd && budget < params.limits.minBuy) { idle; }
```
This lets dust accumulate until a real payment pushes inflow over the threshold, at which point one allocate sweeps everything. The x402 $0.01 revenue is not lost — it accumulates in `balance` until a larger payment arrives.

**Alternative**: Only allocate when the resulting `investTo` would make at least one buy possible (`investTotal + inflow - opex - reserve - spentTotal >= minBuy`). This is more precise but computationally identical to the simulation the vault already does; the vault's `allocate()` itself decides the split, so an exact precomputation is fragile. The simple threshold is more robust.

**Mutant coverage**: Not covered. The `idle-ignores-inflow` mutant (making inflow ignored) IS caught, but there is no mutant that tests *tiny-but-nonzero* inflow specifically. The test group B cycles only uses payments of $1.00+.

---

## A2 — Revert Loop: No Backoff, Up to 6 Gas-Wasting Retries/Day

**Severity**: MEDIUM  
**Repro**: A buy reverts on-chain (e.g., `CapExceeded`, `Blackout` set between simulation and landing). The revert is recorded in the journal (`status: 'reverted'`). Next cycle (15 min later), the reverted tx counts toward the daily cap (1 of 6). The agent proceeds to the same token buy: preflight simulates `vault.buy()`. If the cause persists (permanent cap), the simulation reverts → cycle stops exit 1, no additional tx sent. If the cause cleared but reoccurs (race), the simulation succeeds, tx is sent, reverts again → another slot burned. Repeat up to 6×/day.

**Gas waste per revert**: `gasUsed × (baseFee + priorityFee) + L1 fee`. At the `maxFeeGwei = 0.05` cap and typical Base L1 fees, roughly $0.01–0.03 per revert. Worst case 6 reverts ≈ **$0.06–0.18/day** wasted.

**Daily cap as backstop**: The daily cap (6) bounds total waste. Without it, the timer would retry every 15 minutes indefinitely — 96 attempts/day. The cap is the effective backstop. The `dropAfterSec` (600s) and `receiptTimeoutSec` (120s) don't help here because reverts are settled immediately (receipt arrives, status `0x0`).

**No per-step backoff**: The agent has no memory of *which* step reverted or when. If `buy(NVDAc, $0.50)` reverts at 10:00, it will try the same `buy(NVDAc, $0.50)` again at 10:15, 10:30, etc. until the daily cap is hit or the condition clears. A same-step backoff would suppress retries of a step that reverted within the last N minutes.

**Recommended fix**: Track recent reverts in memory (per cycle, not persisted). If `sendTx` returns `TX_REVERTED` for a step `(kind, token, usdIn)`, skip that step for the rest of the current loop iteration OR for the next `backoffMinutes` (configurable, default e.g., 60). The journal already records the reason (`Blackout`, `CapExceeded`, `Deviation`). A revert with a persistent reason (cap, blackout) won't clear soon; a transient one (deviation, stale price) might. The simplest safe approach: if the same `(kind, to, data)` reverted this UTC day, skip it. This adds no state beyond what the journal already holds.

**Mutant coverage**: Partial. The `agent/sentat-wall-clock` mutant ensures `sentAt` uses the cycle clock. No mutant tests "revert → retry without backoff" as a specific behavior to catch.

---

## A3 — Kill Switch / Daily Cap TOCTOU Race

**Severity**: LOW  
**Repro**: The `held()` check (line 637, 702) runs before `sendTx()`. Between the check and the actual `sendRaw` broadcast (which takes multiple RPC calls + receipt wait), the kill switch file could be created. The tx would still go through.

**Window**: The `sendTx` function (lines 402–451) takes: fee read, nonce re-read, L1 fee estimation, balance check, signing, broadcast, receipt wait (up to `receiptTimeoutSec` = 120s). Total ~5–130 seconds. During this window, creating `/etc/stocksmaxxing/agent.disabled` would NOT stop the in-flight tx.

**Practical risk**: Low. The kill switch is a manual emergency control (`touch /etc/stocksmaxxing/agent.disabled`). It's designed to prevent NEW cycles, not abort in-flight transactions. A tx already in the mempool can't be cancelled on L2 anyway (no `cancel` transaction type). The kill switch stopping the NEXT step (e.g., between allocate and buy) is more useful.

**Daily cap TOCTOU**: Between `held()` check and `sendTx`, if another process sent a tx with the same key (bypassing the lock — e.g., a manual script sharing the key), the cap could be exceeded. The lock prevents this for send mode. Without the lock, it's a race. The `nonce` re-read right before signing (line 422) catches nonce mismatches but NOT cap overruns.

**Recommended fix**: None required for the kill switch — it works as designed (stops new cycles/steps, not in-flight txs). For the daily cap: the journal is the source of truth, and the lock prevents concurrent senders. Acceptable.

**Timer + manual race**: Manual `--send --mainnet` and timer `--send --mainnet` both acquire the same lock (`state/agent-8453-<address>.lock`). The second instance exits 2 immediately. Verified by test group I (lock). No bypass.

---

## A4 — Market Hours Edge Cases

**Severity**: LOW–MEDIUM

### A4a — DST Transition
**Verdict**: SAFE. `marketStatus` uses `Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York' })`, which uses the system's IANA tzdata. DST transitions (spring forward 2→3am, fall back 2→1am) are handled correctly. Market hours (9:30–16:00 ET, or 9:30–13:00 ET on early close days) are wall-clock hours — `Intl.DateTimeFormat` gives the correct wall-clock time in NY regardless of UTC offset.

### A4b — NYSE Holiday Coverage
**Verdict**: PARTIAL. The `NYSE` object hardcodes holidays for 2026 and 2027 only. Any year not listed → `CALENDAR_UNKNOWN` → closed (fail-closed). For known years: the lists cover *published* holidays only. Unexpected closures (national day of mourning, weather, technical failure) are NOT in the list. The agent would trade during an unscheduled closure.

**Risk**: Medium. The vault itself doesn't check market hours (only preflight does). If the agent buys while NYSE is unexpectedly closed, the feed may be stale, and the vault's `StalePrice` check would revert. But if the feed is still updating (possible for some tokenized stocks during after-hours), the buy could succeed at a potentially stale price. The `closeMargin` check (line 688) uses block time + `closeMarginSec`, not wall clock, so it wouldn't catch this.

**Recommended fix**: For production, replace the hardcoded calendar with a real NYSE calendar API or at minimum add a configurable `forceClosed` file (similar to the kill switch) that an operator can `touch` to close trading manually.

### A4c — 16:00 ET Exact Boundary
**Verdict**: CORRECT. `min >= close` where `close = 16 * 60 = 960`. At exactly 16:00:00 ET, `min = 960`, so `960 >= 960` → AFTER_CLOSE. A buy submitted at 16:00:00.000 would be rejected. This matches NYSE rules (orders after 16:00:00 are not accepted). Same logic for 13:00 early close (`close = 780`).

### A4d — closeMargin Uses Block Time, Not Wall Clock
**Verdict**: MINOR CONCERN. Line 688: `chain.marketStatus(BigInt(v.source.blockTime) + cfg.closeMargin)`. The `closeMargin` is added to the pinned block's timestamp, not the wall clock. The block timestamp can lag up to `MAX_BLOCK_LAG` (60 seconds). At 15:59 ET wall clock, the block might say 15:58. `15:58 + 15min = 16:13` → AFTER_CLOSE → buy skipped. But the market is actually still open at 15:59. This is conservative (fails closed), so it's safe — just potentially skips a buy that could have landed.

**Recommended fix**: Use `Math.max(wallClockSec, blockTime) + closeMargin` to be less conservative, or document that `closeMarginSec` should account for the 60s block lag. Current default 900s (15 min) has enough headroom.

---

## A5 — Systemd Unit Security Review

**Severity**: Findings range from LOW to MEDIUM

### A5a — User=root
**Risk**: MEDIUM. The agent runs as root because the state files (journal, lock, evidence) are root-owned from manual runs. If the agent process is compromised (e.g., via a malicious RPC response that exploits a Node.js/viem vulnerability), the attacker gains root.

**Hardening in place**: `NoNewPrivileges=yes`, `CapabilityBoundingSet=` (empty), `ProtectSystem=strict`, `ProtectHome=read-only` significantly limit what a compromised process can do. It can't write outside `state/` and `evidence/agent/`, can't execute setuid binaries, can't load kernel modules.

**Recommended fix**: Create a dedicated `stocksmaxxing` user. `chown` the state directory and evidence/agent to that user. Change `User=stocksmaxxing`. Remove the root requirement. The agent only needs: network access, read access to the project, write access to `state/` and `evidence/agent/`, read access to `/etc/stocksmaxxing/server.env`. All achievable with a non-root user.

### A5b — EnvironmentFile Leaks CDP Keys Before Unset
**Risk**: LOW. `EnvironmentFile=/etc/stocksmaxxing/server.env` reads ALL variables. `UnsetEnvironment=CDP_API_KEY_ID CDP_API_KEY_SECRET` unsets the CDP keys before `ExecStart`. However, systemd first sets all env vars from the file, THEN applies `UnsetEnvironment`. The window is in systemd's own process, not the agent. The agent never sees them. But they're in systemd's memory briefly. Negligible risk.

**But**: `AGENT_PRIVATE_KEY` is NOT in `UnsetEnvironment`. It's left in the environment. The agent reads it then deletes it from `process.env` via `agentFrom()`. It remains in `/proc/<pid>/environ` (root-readable only). This is by design and documented.

### A5c — ReadWritePaths Does Not Include evidence/ (parent dir)
**Risk**: LOW (operational). `ReadWritePaths=/root/stocksmaxxing/state /root/stocksmaxxing/evidence/agent`. The `writePrivate` function calls `mkdirSync(dirname(file), { recursive: true })`. If `evidence/agent/` doesn't exist at service start, `mkdirSync` with `recursive: true` would try to ensure the parent `evidence/` exists too — but only `evidence/agent/` is in ReadWritePaths. This would fail with EACCES.

**Current status**: `evidence/agent/` exists in the repo and in git. But if it's deleted or the repo is freshly cloned without it, the service would fail to write evidence. The `state/` directory is fully in ReadWritePaths, so no equivalent issue there.

**Recommended fix**: Add `evidence/agent` directory creation to the deploy script, or add `/root/stocksmaxxing/evidence` (read-only, just for traversal) to ReadWritePaths. Better: create the directory in a `ExecStartPre=` command.

### A5d — ProtectClock=yes Prevents WRITES Only
**Risk**: INFO. `ProtectClock=yes` prevents the service from changing the system clock but doesn't prevent reading it. An attacker who gains code execution could manipulate the wall-clock checks by adjusting the system time before the agent starts. But this requires separate root access (to change the clock) — at which point the agent is the least of your concerns.

### A5e — No Restart Policy
**Risk**: INFO. The service is `Type=oneshot` with no `Restart=`. Systemd won't restart it if it fails (exit 1). The timer will start it again in 15 minutes anyway. This is correct behavior.

### A5f — MemoryMax=512M
**Risk**: INFO. Reasonable limit for a Node.js process that reads logs and signs transactions. If the log scan for payment refs hits `MAX_REFS` (200) or log chunks are large, memory could spike. Watch for OOM kills in production.

---

## A6 — Journal / runs.jsonl Corruption Under SIGKILL

### A6a — Journal (state/agent-8453.json)
**Verdict**: SAFE. The journal uses `writePrivate()` which writes to a temp file then atomically renames over the target. A crash during the write leaves the temp file (cleaned up on next start) and the old journal intact. The rename is atomic on Linux (same filesystem).

**Pending entry edge case**: `settleEntry` at line 453 updates the in-memory journal (removes from pending, adds to done) then calls `saveJournal` (which calls `writePrivate`). If killed BEFORE `saveJournal`: the on-disk journal still has the pending entry. On restart, `resolveJournal` finds the receipt for the pending hash → settles it again → done array gets a duplicate entry (same hash, two settled records). The daily cap `txsToday` counts both → overcounts by 1. This is conservative (safe) and the duplicate is pruned when `done` exceeds `JOURNAL_KEEP` (200).

### A6b — Run Log (state/agent-8453-runs.jsonl)
**Verdict**: MOSTLY SAFE. `runLine()` uses `appendFileSync(file, line, { mode: 0o600 })`. On Linux, `write()` to a file opened with `O_APPEND` is atomic for writes up to the filesystem block size (typically 4096 bytes). JSON run log lines are ~150–300 bytes. A SIGKILL during `appendFileSync` either writes the full line or doesn't — no partial line.

**Duplicate risk**: If the process is killed between `log(line(ev))` (stdout) and `runLine(cfg, mode, summaryOf(ev))`, the run log misses an entry that was printed to journald. The next cycle writes its own entry. No duplicates.

**Concurrent append risk**: Two send processes can't run simultaneously (lock). Dry-run doesn't write run log lines. Safe.

**File descriptor/fsync**: `appendFileSync` doesn't `fsync`. After a system crash, the last few writes MAY be lost (in the kernel buffer). The run log is an operational log, not a consistency-critical file. Lost lines are acceptable.

### A6c — Evidence Files
**Verdict**: SAFE. Same `writePrivate` atomic rename as the journal. SIGKILL-safe.

---

## Summary of Findings

| ID | Severity | Finding | Fix Complexity | Mutant Covered? |
|----|----------|---------|----------------|------------------|
| A1 | **HIGH** | Dust USDC griefing burns daily tx slots, blocks genuine buys | Add `minAllocateUsd` threshold (1 config line + 3 guard lines) | No |
| A2 | **MEDIUM** | Revert loop: up to 6 gas-wasting retries/day, no per-step backoff | Track recent reverts in-memory, skip same step for backoff period | Partial |
| A3 | LOW | Kill switch TOCTOU: in-flight tx not stopped (design limitation) | Accept; document that kill switch prevents new cycles, not in-flight txs | Yes (kill-switch-once) |
| A4a | SAFE | DST transition handled correctly by Intl.DateTimeFormat | None | Yes (gate-no-market) |
| A4b | LOW–MED | Hardcoded NYSE calendar misses unscheduled closures | Add `forceClosed` file or live calendar API | No |
| A4c | SAFE | 16:00 ET boundary correct (closed at 16:00:00) | None | Implicit (gate tests) |
| A4d | LOW | closeMargin uses block time, may skip buys ~1 min early | Use `max(wallClock, blockTime)` or document | No |
| A5a | MEDIUM | User=root despite extensive sandboxing | Create dedicated user, chown state dirs | No |
| A5b | LOW | CDP keys briefly in env before UnsetEnvironment | Negligible; keys never reach agent process | No |
| A5c | LOW | evidence/agent dir must pre-exist or mkdir fails | ExecStartPre mkdir or add to ReadWritePaths | No |
| A5d | INFO | ProtectClock blocks writes only; clock reads allowed | Accept | No |
| A6a | SAFE | Journal atomic-write safe; duplicate done entry on crash is harmless | Accept (conservative overcount is safe) | Yes (journal integrity tests) |
| A6b | SAFE | Run log appendFileSync atomic for sub-4KB lines; no fsync, acceptable | Accept | Yes (no-run-log) |
| A6c | SAFE | Evidence files atomic-write safe | Accept | Yes (idle-evidence) |

## Priority Action Items

1. **Fix A1** (HIGH): Add `minAllocateUsd` to config. Default $0.10. Guard before the allocate path. This is the only HIGH finding — a trivial dust attack can DOS the agent for a full UTC day at near-zero cost.

2. **Fix A2** (MEDIUM): Add in-memory revert backoff. Skip a `(kind, to, data)` step that reverted in the current cycle. Simple check: scan `journal.data.done` for entries with `status === 'reverted'` and matching kind+to — if one was sent today, skip. This prevents wasting the remaining daily cap on doomed retries.

3. **Fix A5a** (MEDIUM): Deploy as non-root user. The sandbox is good but defense-in-depth demands least privilege. Create `stocksmaxxing` user, chown state/, evidence/agent/, grant read on /etc/stocksmaxxing/server.env via group or ACL.

4. **Address A4b** (LOW–MED): Before going live with real money, implement a `forceClosed` mechanism (similar to kill switch but named `/etc/stocksmaxxing/market.closed`) for unscheduled NYSE closures. Document the operational procedure.

5. **Fix A4d** (LOW): Use `Math.max(wallClockSec, blockTime) + closeMarginSec` to avoid skipping buys when the block timestamp lags.

6. **Fix A5c** (LOW): Add `ExecStartPre=/bin/mkdir -p /root/stocksmaxxing/evidence/agent` to the service unit, or add the parent dir to ReadWritePaths.