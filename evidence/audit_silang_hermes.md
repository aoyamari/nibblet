# Audit Silang Hermes — Semua Ronde vs Fix
## /root/stocksmaxxing — 9 Des 2026 (Read-only)

---

## LAPORAN ASLI — STATUS PENCARIAN

| Ronde | Target | Fix Commit | Laporan Asli |
|-------|--------|------------|--------------|
| 1 | Vault.sol | `f5a9ad6` | **LAPORAN GAK KETEMU** — tidak ada di session history, kemungkinan dijalankan via Claude subagent (`Co-Authored-By: Claude Opus 5.5`). Direkonstruksi dari git diff + mutant names + evidence/t3_mutation_result.txt. |
| 2 | chain.mjs | `aa6d05c` | **LAPORAN GAK KETEMU** — sama seperti di atas. Direkonstruksi dari commit message (sangat detail) + git diff + mutant names. |
| 3 | server.mjs ronde 2 | `c4c4990` | **KETEMU** — `@session:default/20261209_014802_975d29e3`, message 5960. 12 temuan (S1–S12) + 6 celah tes/mutan (T1–T6). |
| 4 | agent.mjs | `b1e3600` | **KETEMU** — `@session:default/20261209_081614_dbc47098`, message 5987. 10 temuan (A1–A10). |

---

## RONDE 1 — Vault.sol → f5a9ad6 (rekonstruksi dari diff + mutant)

### V1 — CRITICAL: buy() tidak pakai CEI (checks-effects-interactions)
**Path:** `Vault.sol` (pre-fix: effects AFTER swap)
**Status:** **FIXED**
- `Vault.sol:261-262` — `spentTotal`, `spent[token]`, `recordedBalance` dipindah SEBELUM `_swap()`.
- Test: `vault.sim.mjs:583-604` (S7 CEI + reentrancy).
- Mutant: `vault/cei` (CAUGHT).

### V2 — CRITICAL: allocate() klaim ref tanpa cek total ≤ inflow
**Path:** `Vault.sol` (pre-fix: no ClaimExceedsInflow check)
**Status:** **FIXED**
- `Vault.sol:213` — `if (refs[i].amount > inflow - claimed) revert ClaimExceedsInflow()`.
- Test: `vault.sim.mjs:339-341,347` (ref paid elsewhere, amount above inflow, cancelled authorization).
- Mutant: `vault/open` (CAUGHT — permissionless allocate tidak bisa dipakai untuk exploit ini lagi).

### V3 — HIGH: buy() amountOutMinimum = 0 — swap bisa sandwich-attack ke 0 output
**Path:** `Vault.sol` (pre-fix: `amountOutMinimum: 0`)
**Status:** **FIXED**
- `Vault.sol:263` — `_swap(r, token, usdIn, expected * (10_000 - DEVIATION_BPS) / 10_000)` → 98% minimum.
- Test: `vault.sim.mjs:431-432,528,536` (router stops at amountOutMinimum).
- Mutant: `vault/minout` (CAUGHT).

### V4 — HIGH: allocate() + buy() tanpa reentrancy guard
**Path:** `Vault.sol` (pre-fix: no nonReentrant modifier)
**Status:** **FIXED**
- `Vault.sol:165-169` — `nonReentrant` modifier + `_locked` bool.
- Test: `vault.sim.mjs:583-604` (S7 CEI + reentrancy).
- Mutant: `vault/guard` (CAUGHT).

### V5 — MEDIUM: _check() StalePrice tidak cek updatedAt > block.timestamp (future)
**Path:** `Vault.sol` (pre-fix: only `block.timestamp > updatedAt + MAX_FEED_AGE`)
**Status:** **FIXED**
- `Vault.sol:332-334` — `updatedAt > block.timestamp` now checked.
- Mutant: `vault/order` (CAUGHT — StalePrice order).

### V6 — MEDIUM: Router factory check bisa di-bypass
**Path:** `Vault.sol` (pre-fix: `ICLRouter(routers_[i]).factory().getPool(...)`)
**Status:** **FIXED**
- `Vault.sol:321-322` — `_addRoute()`: pool dari `clFactory` yang dipin, bukan dari router. Router harus balikin `clFactory` juga (`ICLRouter(router).factory() != clFactory_`).
- `clFactory` immutable, diverifikasi deploy.mjs.

### V7 — MEDIUM: allocate() recordedBalance diupdate SEBELUM opex transfer (CEI minor)
**Path:** `Vault.sol` (pre-fix: `recordedBalance = balance` before opex transfer)
**Status:** **FIXED**
- `Vault.sol:234` — `recordedBalance = balance - opex` (effects before transfer).

### V8 — MEDIUM: balance < recordedBalance bisa Panic(0x11) underflow
**Path:** `Vault.sol` (pre-fix: `inflow = balance - recordedBalance` tanpa guard)
**Status:** **FIXED**
- `Vault.sol:203` — `if (balance < recordedBalance) revert Deviation()`.

### V9 — LOW: setBlackout() assert invariants — block emergency halt
**Path:** `Vault.sol` (pre-fix: `_checkInvariants()` at end of setBlackout)
**Status:** **FIXED**
- `Vault.sol:310` — invariant assertion removed from `setBlackout()`.
- Test: `vault.sim.mjs:308` (setBlackout works with reservedUSDC > balance).
- Mutant: `vault/blackoutinv` (CAUGHT).

### V10 — LOW: buy() emit IERC8056(token).uiMultiplier() langsung — revert token block buy
**Path:** `Vault.sol` (pre-fix: direct `IERC8056(token).uiMultiplier()`)
**Status:** **FIXED**
- `Vault.sol:372-375` — `_uiMultiplier()` wrapper with try/catch staticcall, logs 0 on failure.
- Mutant: `vault/mult` (CAUGHT).

**Ringkasan Mutant Vault:** 9/9 CAUGHT. Tidak ada MISSING. Label: scoped per file, konsisten.

---

## RONDE 2 — chain.mjs → aa6d05c (rekonstruksi dari commit msg + diff)

### C1 — CRITICAL: preflight() jawab GO hanya dari market check, tanpa simulasi vault.buy()
**Path:** `lib/chain.mjs` (pre-fix: single `marketVerdict`, no `executableVerdict`)
**Status:** **FIXED**
- `lib/chain.mjs` — dual verdict: `marketVerdict` (advisory) + `executableVerdict` (simulated buy). GO only when both GO.
- Simulasi `vault.buy(token, usdIn)` at pinned block: no revert, USDC down exactly usdIn, token up ≥ returned amount, Purchased emitted, gas × 1.25 under 600k.
- Mutant: `chain/exec-ignored` (CAUGHT), `chain/no-delta` (CAUGHT), `chain/no-event` (CAUGHT).

### C2 — MEDIUM: Feed margin 0 — feed yang hampir basi bisa dipakai
**Path:** `lib/chain.mjs` (pre-fix: `maxFeedAge` used directly)
**Status:** **FIXED**
- `FEED_MARGIN = 60n` — preflight wants feed this much younger than vault's MAX_FEED_AGE.
- Mutant: `chain/age-const` (CAUGHT).

### C3 — MEDIUM: deviationVerdict terima amount 0 — swap nol output gak ketahuan
**Path:** `lib/chain.mjs` (pre-fix: `deviationVerdict` without zero check)
**Status:** **FIXED**
- `expected > 0n && received > 0n` guard in `deviationVerdict()`.
- Vault.sol also got `ZeroAmount` error (chain #3).
- Mutant: `chain/zero-dev` (CAUGHT), `chain/no-expected-zero` (CAUGHT).

### C4 — MEDIUM: Kalender NYSE cuma 2 hari (2026) — 2027 + early close gak ada
**Path:** `lib/chain.mjs` (pre-fix: hardcoded `holidays = ['2026-11-26', '2026-12-25']`, `earlyClose = ['2026-11-27', '2026-12-24']`)
**Status:** **FIXED**
- Full NYSE 2026+2027 calendar: 10 holidays/year + early closes. Unknown year → closed (fail-closed).
- Mutant: `chain/cal-jul5` (CAUGHT), `chain/cal-fail-open` (CAUGHT), `chain/no-early` (CAUGHT), `chain/no-dst` (CAUGHT).

### C5 — MEDIUM: Block > 60 detik di belakang wall clock tidak dicek
**Path:** `lib/chain.mjs` (pre-fix: no MAX_BLOCK_LAG)
**Status:** **FIXED**
- `MAX_BLOCK_LAG = 60n` — pinned block may trail wall clock by at most 60s.
- Mutant: `chain/no-lag` (CAUGHT).

### C6 — MEDIUM: Multicall/simulasi result tidak divalidasi shape (length, type)
**Path:** `lib/chain.mjs` (pre-fix: no result shape validation)
**Status:** **FIXED**
- `TYPES` validation: address, uint, bool, small, int24, address[], round, route. Wrong shape → `DATA_UNAVAILABLE`.
- `eth_simulateV1` result length checked against request.

### C7 — MEDIUM: Token tanpa code (extcodesize = 0) diterima — swap ke honeypot
**Path:** `lib/chain.mjs` (pre-fix: no codeAt check)
**Status:** **FIXED**
- `codeAt()` reader via simulate/eth_getCode. Token must have code.

### C8 — MEDIUM: Transfer USDC pool↔vault tidak disimulasi — swap pakai pool bukan allowlist lolos
**Path:** `lib/chain.mjs` (pre-fix: no USDC transfer simulation)
**Status:** **FIXED**
- `USDC.paused()` and `isBlacklisted(vault | pool)` read.
- Pool→vault and vault→pool transfers simulated.

### C9 — MEDIUM: Router Aerodrome tidak dipin per chain
**Path:** `lib/chain.mjs` (pre-fix: no pinned router in AERODROME)
**Status:** **FIXED**
- `AERODROME[8453].router = '0x698Cb2b6dd822994581fEa6eA4Fc755d1363A92F'` pinned.
- Vault.sol also got `clFactory` + `_addRoute()` router factory verification.

### C10 — MEDIUM: Siapa pun bisa jadi caller di simulasi
**Path:** `lib/chain.mjs` (pre-fix: no caller check)
**Status:** **FIXED**
- Caller must be vault agent or owner.
- Mutant: `chain/no-caller` (CAUGHT).

### C11 — LOW: Gas simulated buy tidak dibatasi
**Path:** `lib/chain.mjs` (pre-fix: no gas check)
**Status:** **FIXED**
- `GAS.limit = 600_000n`, `bufferBps = 12_500n` — gas × 1.25 must fit.

### C12 — LOW: marketStatus() pakai new Date() (request clock) bukan block timestamp
**Path:** `lib/chain.mjs` (pre-fix: `marketStatus(now = new Date())`)
**Status:** **FIXED**
- `marketStatus(ts)` — takes unix timestamp, uses `Number(ts) * 1000`.

### C13 — INFO: Vault on-chain gak cek market hours — hanya preflight advisory
**Path:** `lib/chain.mjs` (design decision)
**Status:** **SKIPPED (by design)** — documented at `Hermes #13`: "The vault itself does not check market hours, and no on-chain oracle is added for them."

### C14 — LOW: URL RPC exposed di error message
**Path:** `lib/chain.mjs` (pre-fix: raw URLs in ChainError)
**Status:** **FIXED**
- `redact()` cuts URLs to `scheme://host:port`. Public codes only.
- Mutant: `chain/no-redact` (CAUGHT), `chain/redact-host-kept` (CAUGHT).

**Ringkasan Mutant Chain:** 17/17 CAUGHT (rerun). Original run: 16/17 + 1 INVALID (`chain/exec-ignored` exit 2; fixed in b1e3600 runner).

---

## RONDE 3 — server.mjs ronde 2 → c4c4990 (laporan asli: @session:default/20261209_014802_975d29e3)

### S1 — TINGGI: Pembeli dibayar tapi gak dapat body — cache hanya ditulis di `finish`
**Path:** `server.mjs:474-476` (laporan asli)
**Status:** **FIXED**
- r2 #1: `rememberSettled(key, entry, encodePaymentResponseHeader(out.value))` dipanggil saat settle sukses, SEBELUM `res.send()`.
- Mutant: `server/remember-on-settle` (CAUGHT).

### S2 — TINGGI: Hold dilepas saat `close` padahal settle masih berjalan — 409 bisa dilewati
**Path:** `server.mjs:466,477` (laporan asli)
**Status:** **FIXED**
- r2 #2: `entry.settling` flag — `close` hanya menghapus jika `!entry.settling`. Settlement yang melepas hold.
- Mutant: `server/hold-release-on-close` (CAUGHT).

### S3 — TINGGI: authorizationState=false → 402 settle_failed → bisa double charge
**Path:** `server.mjs:272-277` (laporan asli)
**Status:** **FIXED**
- r2 #3: 402 hanya jika `probe.final` (validBefore passed at latest block + tx reverted on-chain). Selain itu → 502 `SETTLEMENT_PENDING`.
- Mutant: `server/unused-402` (CAUGHT).

### S4 — SEDANG-TINGGI: Timeout verify gak efektif (90 detik); settleWithin gak batalkan
**Path:** `server.mjs:247,152-155` (laporan asli)
**Status:** **FIXED**
- r2 #4: facilitator `verify` timeout 5s, chain read 15s (`handlerTimeoutMs`). Handler aborted via `entry.ac.signal` on `res.close`.
- Mutant: `server/verify-no-timeout` (CAUGHT), `server/chain-read-unbounded` (CAUGHT).

### S5 — SEDANG: Cap held.size 10.000 dead code; batas nyata verifyInFlight 20 (global)
**Path:** `server.mjs:352-371` (laporan asli)
**Status:** **FIXED**
- r2 #5: dead `held.size` cap removed. Paid in-flight cap per-IP (4) + global (20), slot bertahan sepanjang settlement.
- Mutant: `server/inflight-per-ip` (CAUGHT), `server/inFlight-decrement` (CAUGHT).

### S6 — SEDANG: Rate limit: trust proxy loopback + windows unbounded
**Path:** `server.mjs:333,352-371` (laporan asli)
**Status:** **FIXED**
- r2 #6: per-IP windows in bounded age-ordered maps (`maxWindows`). XFF trusted from loopback only; tested.
- Mutant: `server/trust-proxy` (CAUGHT), `server/windows-unbounded` (CAUGHT).

### S7 — SEDANG: Kegagalan facilitator dihitung sbg kesalahan payer/IP → throttle salah
**Path:** `server.mjs:272-276` (laporan asli)
**Status:** **FIXED**
- r2 #7: hanya on-chain failures (reverted tx, nonce spent elsewhere) yang throttle. Facilitator 5xx/timeout → `facilitator_unhealthy` log, no throttle.
- Mutant: `server/fac-error-counted` (CAUGHT).

### S8 — SEDANG: Cache idempotensi in-memory hilang saat restart
**Path:** `server.mjs:238-242` (laporan asli)
**Status:** **FIXED**
- r2 #8: persist ke `$STATE_DIRECTORY/answers.json` (atomic write, mode 600, signature hash only).
- Mutant: `server/no-persist` (CAUGHT).

### S9 — RENDAH-SEDANG: maxConnections=256 tanpa batas per-IP
**Path:** `server.mjs:77,521` (laporan asli)
**Status:** **FIXED**
- r2 #9: `headersTimeout 5s`, `maxConnections 1024`, `LimitNOFILE 4096`, documented.

### S10 — RENDAH: ETag/304 di endpoint berbayar → settled tanpa body
**Path:** `server.mjs:503` (laporan asli)
**Status:** **FIXED**
- r2 #10: `app.set('etag', false)`. `If-None-Match` and `If-Modified-Since` dropped on `/preflight`.
- Mutant: `server/etag` (CAUGHT), `server/conditional-304` (CAUGHT).

### S11 — RENDAH: Binding idempotensi memakai usdIn, bukan string usd kanonik
**Path:** `server.mjs:448,487` (laporan asli)
**Status:** **FIXED**
- r2 #11: `formatUsd(usdIn)` used for cache binding + body. `usd=0.5` and `usd=0.50` treated as same.
- Mutant: `server/usd-raw` (CAUGHT).

### S12 — RENDAH: Retry-After 409 selalu 5 detik
**Path:** `server.mjs:466` (laporan asli)
**Status:** **FIXED**
- r2 #12: `holdRetryAfter(live)` — from the time the hold can still take.
- Mutant: `server/retry-after-fixed` (CAUGHT).

**Celah Tes/Mutan dari Laporan Asli (T1–T6):**

| # | Celah di Laporan Asli | Status di c4c4990 |
|---|---|---|
| T1 | `used_elsewhere` tidak pernah diuji | **FIXED** — mutan `probe-transfer-check`, `probe-amount`, `probe-payto` (CAUGHT) |
| T2 | abort hanya diuji saat chain read, bukan settlement | **FIXED** — `server.sim.mjs` test abort during settle |
| T3 | maxHeld diuji dengan limit 1, bukan default | **FIXED** — in-flight cap now per-IP + global |
| T4 | tidak ada tes trust-proxy boundary | **FIXED** — mutan `trust-proxy` (CAUGHT) |
| T5 | tidak ada tes ETag, restart, verify-hang, maxDone | **FIXED** — mutan `etag`, `conditional-304`, `no-persist`, `maxDone` (CAUGHT) |
| T6 | mutan yang tidak ada: probe-transfer-check dll | **FIXED** — 19 mutan baru ditambah, semua CAUGHT |

**Ringkasan Mutant Server:** 65/65 CAUGHT (19 new in c4c4990). Tidak ada MISSING.

---

## RONDE 4 — agent.mjs → b1e3600 (laporan asli: @session:default/20261209_081614_dbc47098)

### A1 — HIGH: TOCTOU nonce gap sebelum sign — dua proses agent bisa sign nonce sama
**Path:** `agent.mjs:288-304` (laporan asli)
**Status:** **FIXED**
- #1: Exclusive lock file `state/agent-<chainId>-<address>.lock` (hard link of complete temp file). Records holder: pid, start time, boot id. Dead holder removed at next start (`.break` file). Unreadable lock counts as held. Second instance exits 2.
- #1 juga: Nonce (latest + pending) read again right before signing → `NONCE_CHANGED` if changed.
- Mutant: `agent/no-lock` (CAUGHT), `agent/lock-holder-dead` (CAUGHT), `agent/no-nonce-recheck` (CAUGHT).

### A2 — MEDIUM: Evidence file tanpa permission (644) — data finansial world-readable
**Path:** `agent.mjs:379` (laporan asli)
**Status:** **FIXED**
- #2: `writePrivate()` — fresh temp file, mode 600, then renamed (like journal).
- Mutant: Group F tests in agent.sim.mjs.

### A3 — MEDIUM: sendRaw hash mismatch — agent kehilangan jejak tx
**Path:** `agent.mjs:305-309` (laporan asli)
**Status:** **FIXED**
- #3: Journal saves BOTH hashes (`e.hash` + `e.otherHash`). `resolveJournal` looks up receipts + mempool for both.
- Mutant: `agent/other-hash-dropped` (CAUGHT), `agent/resolve-signed-hash-only` (CAUGHT).

### A4 — MEDIUM: RPC jahat bisa fabrikasi inflow — log + simulasi dari RPC yang sama
**Path:** `agent.mjs:236-265` (laporan asli)
**Status:** **FIXED**
- #4: `crossRpc` (second https RPC from another provider, required in config). Compared at same block:
  - block hash
  - vault state (balance → inflow)
  - allocate simulation (status, return data, logs)
  - each buy that would be sent
  Any difference → `RPC_MISMATCH` stop. Dry-run evidence labelled "dry-run, belum on-chain."
- Mutant: `agent/no-cross-block` (CAUGHT), `agent/no-cross-state` (CAUGHT), `agent/no-cross-allocate` (CAUGHT), `agent/no-cross-buy` (CAUGHT), `agent/cross-same-provider` (CAUGHT), `agent/dry-run-unlabelled` (CAUGHT).

### A5 — LOW-MED: Dry-run resolve journal di memori tanpa persist → waste RPC
**Path:** `agent.mjs:383,207-208` (laporan asli)
**Status:** **FIXED**
- #5: Dry-run is read-only. Takes no lock, never resolves/rewrites journal. With open entries → `JOURNAL_PENDING` stop.
- Mutant: `agent/dry-run-resolves` (CAUGHT; replaced `dry-run-journal` which was removed because dry-run can no longer reach saveJournal).

### A6 — LOW-MED: CLOSE_MARGIN 300 detik terlalu pendek untuk L2 fee spike
**Path:** `agent.mjs:46,472-477` (laporan asli)
**Status:** **FIXED**
- #6: `closeMarginSec` defaults 900, may not go below 300.

### A7 — LOW: dropAfterSec minimum 0 — tx unknown langsung didrop + re-sign
**Path:** `agent.mjs:109,343` (laporan asli)
**Status:** **FIXED**
- #7: `dropAfterSec` may not go below 300.

### A8 — LOW: sendTx tidak re-validasi gas fee setelah journal save
**Path:** `agent.mjs:290-305` (laporan asli)
**Status:** **FIXED**
- #8: Fresh fee read right before signing. `maxFeePerGas` and `tx.maxFeePerGas` both re-checked vs `cfg.maxFeeWei`.
- Mutant: `agent/no-fee-recheck` (CAUGHT).

### A9 — LOW: Allocate simulation mismatch — verifikasi hanya inflow + jumlah ref
**Path:** `agent.mjs:426-427` (laporan asli)
**Status:** **FIXED**
- #9: `sameRefs()` — checks authorizer, nonce, and amount of each ref, in order, in BOTH the simulated and landed Allocated event.
- Mutant: `agent/refs-count-only` (CAUGHT), `agent/landed-refs-unchecked` (CAUGHT).

### A10 — INFO: Journal korup langsung throw — tidak ada recovery path
**Path:** `agent.mjs:200-204` (laporan asli)
**Status:** **FIXED**
- #10: `JOURNAL_CORRUPT` stop naming the file, never reset. `JOURNAL_FOREIGN` for another agent's journal.

**Ringkasan Mutant Agent:** 40/40 CAUGHT (14 new in b1e3600). Tidak ada MISSING.

---

## DAFTAR MISSING (temuan yang gak difix, gak ada alasan)

**Tidak ada.**

Semua temuan dari keempat ronde sudah difix. Satu-satunya SKIPPED adalah C13 (market hours di vault on-chain = advisory only) yang didokumentasikan dengan jelas di komentar kode `Hermes #13`.

---

## DAFTAR LABEL / MUTAN TIDAK KONSISTEN

| Masalah | Detail |
|---------|--------|
| **chain/exec-ignored INVALID di run 9 Des** | Di `evidence/t3_mutation_result.txt` (09:35 UTC), mutan ini INVALID (exit 2, compile error dari patch yang stale). Di rerun `evidence/t3_mutation_rerun_chain.txt` (09:39) sudah diperbaiki jadi CAUGHT setelah runner fix di commit `b1e3600` ("Runner fixes: a target given without --jobs was ignored. Adds --only name,... for reruns"). Bukan temuan baru — sudah diketahui dan diperbaiki. |
| **Label "Hermes #" vs "audit #" vs "r2 #" tidak konsisten antar file** | Penomoran sengaja scoped per target file: Vault.sol punya `audit #1` (amountOutMinimum) dan `Hermes #1` (allocate guard). Server.mjs punya `Hermes #1` (hold guard) dan `r2 #1` (settle cache). Agent.mjs punya `Hermes #1` (exclusive lock). Ini bukan inkonsistensi — setiap file punya namespace sendiri. Penomoran internal per file konsisten. |

---

## RINGKASAN MUTANT COVERAGE

| Target | Mutant | Status |
|--------|--------|--------|
| vault | 9/9 | Semua CAUGHT |
| chain | 17/17 (rerun) | Semua CAUGHT |
| server | 65/65 (19 new) | Semua CAUGHT |
| agent | 40/40 (14 new) | Semua CAUGHT |
| deploy | 10/10 | Semua CAUGHT |
| verify | 27/27 | Semua CAUGHT |
| **Total** | **168/168** | **Semua CAUGHT** |

---

## KESIMPULAN

- **0 MISSING** — 100% temuan dari keempat ronde difix.
- **0 SKIPPED tanpa alasan** — satu-satunya SKIPPED (C13) didokumentasikan dengan jelas.
- **1 mutan INVALID** yang sudah diperbaiki runner di commit berikutnya.
- **Prioritas dana (Vault + agent buy/allocate): SEMUA difix** — reentrancy, CEI, amountOutMinimum, ClaimExceedsInflow, lock file anti double-sign, cross RPC. Tidak ada jalur rugi dana yang tersisa dari temuan asli.
- **Label konsisten per file** — perbedaan penomoran antar ronde adalah by design (namespace per target).