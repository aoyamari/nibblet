# Audit T8 Verifier — commit 009d3fa
## /root/stocksmaxxing — 9 Dec 2026
### Read-only: no edits, no tx, no env/key exposure

---

## 1. KLASIFIKASI INFLOW BISA DIKIBULIN

### F1 — CRITICAL: transferWithAuthorization langsung ke vault tanpa lewat /preflight dihitung revenue x402

**Severity**: CRITICAL — inflasi revenue  
**Path**: `lib/verify.mjs:83-88` (`classifyInflow`)

**Repro**:
1. Siapa pun (builder, stranger, attacker) sign EIP-3009 `transferWithAuthorization(from=diriSendiri, to=vault, value=N)` lalu panggil langsung ke kontrak USDC
2. TX tersebut emit `AuthorizationUsed(authorizer, nonce)` + `Transfer(from, vault, value)` berurutan
3. `classifyInflow` line 85: cek `AuthorizationUsed` di `logIndex - 1` dengan `authorizer === from` → klasifikasi **x402**
4. Tidak ada pembeda on-chain antara "transferWithAuthorization lewat /preflight (x402 flow)" vs "transferWithAuthorization langsung"

**Dampak**:
- Builder inject "revenue" palsu: cukup panggil `transferWithAuthorization` alih-alih `transfer` biasa, inflow diklasifikasi x402 self-payment
- Attacker bisa membuat vault tampak punya traction/customer revenue yang tidak ada
- Angka `revenueX402` dan `customers` di laporan tidak bisa dipercaya sebagai metrik bisnis

**Root cause**: Verifier adalah pure on-chain observer. `transferWithAuthorization` emit event yang identik baik dipicu oleh x402 facilitator maupun oleh pemanggil langsung. Tidak ada event terpisah untuk "dibayar lewat x402."

**Fix**: Tidak bisa difix dari on-chain logs saja. Opsi:
- (a) Labeli sebagai "EIP-3009 inflow (termasuk x402 dan transfer langsung)" — upper bound, bukan actual revenue
- (b) Tambah verifikasi off-chain: facilitator attestation/certificate yang diverifikasi secara kriptografis
- (c) Bedakan: cek apakah `msg.sender` dari `transferWithAuthorization` adalah facilitator address yang dikenal

**Mutant coverage**: `verify/x402-any-earlier` dan `verify/x402-any-authorizer` (CAUGHT) menguji batasan `logIndex - 1` dan `authorizer` — tapi **tidak ada mutant yang menguji "transferWithAuthorization tanpa lewat x402"** karena tidak bisa dibedakan on-chain.

---

### F2 — MEDIUM: Builder seed via transferWithAuthorization → diklasifikasi x402 self-payment

**Severity**: MEDIUM — seed berkurang, revenue self-payment bertambah  
**Path**: `lib/verify.mjs:85-88` vs `lib/verify.mjs:90`

**Repro**:
1. Vault owner (builder default) sign EIP-3009 authorization ke vault sendiri
2. Panggil `transferWithAuthorization(owner, vault, 2.10)` langsung
3. Verifier lihat: `AuthorizationUsed(owner, nonce)` di logIndex N, `Transfer(owner, vault, 2.10)` di logIndex N+1
4. Karena `authorizer === from === owner` DAN owner ada di `roles` → **x402 self-payment**, bukan seed
5. Line 90 (`builders.some`) tidak pernah tercapai karena sudah match x402 di line 85-88

**Dampak**:
- Seed builder tampak 0, revenue self-payment tampak bertambah
- Kesan "traction" palsu dari pemilik vault sendiri
- Laporan tidak mencerminkan realitas: seed 2.10 vs revenue self-payment 2.10 adalah narasi yang sangat berbeda

**Mutant coverage**: `verify/seed-any-sender` (CAUGHT) hanya uji kalau list builders diabaikan. Tidak uji seed via EIP-3009.

**Fix**: Sama dengan F1 — tidak bisa dibedakan on-chain.

---

### F3 — ✅ LOW: AuthorizationUsed oleh payer LAIN persis sebelum Transfer — AMAN

**Status**: Terlindungi  
**Path**: `lib/verify.mjs:85` — cek `same(e.args.authorizer, t.from)`

Cek ini memastikan authorizer AuthorizationUsed harus sama dengan sender Transfer. Mutant `verify/x402-any-authorizer` (CAUGHT) mengonfirmasi proteksi ini.

---

### F4 — ✅ LOW: AuthorizationUsed dua log sebelum Transfer — AMAN

**Status**: Terlindungi  
**Path**: `lib/verify.mjs:85` — cek `e.logIndex === t.logIndex - 1`

Cek ini memastikan AuthorizationUsed harus PERSIS satu log sebelum Transfer (bukan dua, bukan tiga). Mutant `verify/x402-any-earlier` (CAUGHT) mengonfirmasi.

---

### F5 — ✅ LOW: AuthorizationUsed dari kontrak selain USDC — AMAN

**Status**: Terlindungi  
**Path**: `lib/verify.mjs:84` — `filter((l) => same(l.address, usdc))`

Hanya AuthorizationUsed dari alamat USDC yang dihitung. Mutant `verify/x402-any-contract` (CAUGHT) mengonfirmasi.

---

## 2. FUNDEDBY SALAH ATAU DOUBLE COUNT

### F6 — ✅ INFO: Pro-rata split — aritmatika benar (integer division + remainder)

**Status**: Aman  
**Path**: `lib/verify.mjs:125-127`

```js
const share = n === a.inflows.length - 1 ? amount - given : (amount * i.amount) / total;
```

- `(amount * i.amount) / total` adalah BigInt division (floor)
- Entri terakhir (n === length-1) dapat remainder: `amount - given`
- Total share = `amount` (tepat)
- Dilabeli `'approx'` untuk >1 inflow, `'exact'` untuk 1 inflow

Mutant `verify/fundedby-no-remainder` (CAUGHT) mengonfirmasi tes mendeteksi kalau remainder hilang.

---

### F7 — ✅ INFO: fundedBy per-purchase, bukan agregat — tidak double-count

**Status**: By design  
**Path**: `lib/verify.mjs:169` — dipanggil sekali per `Purchased` event

Tiap purchase punya `fundedBy` sendiri yang mengatribusikan spending ke inflow. Agregat inflow (`totals.revenueX402`, `totals.seed`, dll) dihitung dari Transfer asli (`sum(inflows)` di line 192), bukan dari fundedBy. Jadi fundedBy adalah view per-purchase yang tidak mempengaruhi agregat.

---

## 3. BLOCK LAG / REORG

### F8 — MEDIUM: Log cache (memo) tidak survive reorg > SAFE_DEPTH (64 block)

**Severity**: MEDIUM — report bisa stale permanen setelah deep reorg  
**Path**: `lib/verify.mjs:296-305` (`scan`)

**Repro**:
1. Run pertama: scan log dari `deployBlock` ke `pin`. Cache semua log dengan `blockNumber ≤ pin - 64` ke `memo.scans`
2. `m.upTo = pin - 64` disimpan
3. Terjadi reorg 65+ block (~2 menit di Base): block yang di-cache sudah orphaned, diganti block baru
4. Run kedua: `m.upTo = pin_lama - 64`. Scan mulai dari `m.upTo + 1`. Log orphaned di cache TIDAK PERNAH diverifikasi ulang
5. `out = [...m.logs, ...hasilScanBaru]` — log orphaned ikut serta

**Dampak**:
- Jika reorg mengubah/menghapus Transfer USDC ke/dari vault, log lama tetap ada di report
- Balance consistency check (line 202) akan FAIL → PROBLEMS, tapi report tetap mengandung data salah
- Tidak ada mekanisme untuk mendeteksi atau flush cache yang stale

**Realitas**: 64-block reorg di Base (L2) sangat tidak mungkin. Tapi untuk verifier keuangan, ini tetap celah.

**Fix**: Verifikasi `blockHash` dari beberapa block di sekitar `m.upTo` terhadap kedua provider di awal setiap run. Jika ada perbedaan, flush cache untuk block yang bersangkutan.

---

### F9 — LOW: Pin = min(head) - 3 — finality 3 block di Base

**Severity**: LOW  
**Path**: `lib/verify.mjs:322`

3 block di Base (2s/block = 6 detik) cukup untuk soft finality L2. Base bisa reorg beberapa block dalam kasus langka, tapi `SAFE_DEPTH = 64` sudah memberikan margin. Konfigurasi masuk akal. Catat sebagai asumsi operasional.

---

## 4. MISMATCH BISA DILEWATI

### F10 — HIGH: Cross-provider RPC error (non-TransactionReceiptNotFoundError) → throw, report tidak keluar

**Severity**: HIGH — MISMATCH disembunyikan, availability hilang  
**Path**: `lib/verify.mjs:343-346`

```js
try {
    rc = await receipt('cross', cross, hash, pin);
} catch (e) {
    if (e?.name !== 'TransactionReceiptNotFoundError') throw e; // ← re-throw!
}
```

**Repro**:
1. Primary provider berhasil scan logs dan baca receipt
2. Cross provider error: rate-limit (429), DNS gagal, connection timeout, 500 internal
3. Exception name bukan `TransactionReceiptNotFoundError` → **`throw e`** (line 346)
4. Seluruh `verify()` throw. Server return 503 `VERIFY_UNAVAILABLE`
5. **Tidak ada report** — user/public tidak bisa lihat data sama sekali
6. Primary provider diterima begitu saja tanpa cross-check

**Dampak**:
- Jika cross provider konsisten error (maintenance, rate limit), verifier mati total — padahal primary masih sehat
- Attacker yang bisa membuat cross provider error (misal: memicu rate limit dengan request lain) bisa DoS verifier
- Primary provider yang punya data salah tidak terdeteksi karena cross-check tidak pernah selesai
- Tidak ada fallback: tidak ada report dengan status `MISMATCH` + detail cross unavailable

**Mutant coverage**: `verify/rpc-error-swallowed` (CAUGHT) menguji ini — memastikan throw, bukan swallow. **Tapi mutant ini menguji behavior yang salah**: seharusnya error tidak disembunyikan (bukan swallow), tapi juga tidak throw (tetap hasilkan report dengan status MISMATCH).

**Fix**: 
- Tangkap SEMUA error dari cross provider reader
- Catat sebagai MISMATCH: `{ what: 'cross_provider', detail: 'unavailable: ' + redact(e.message) }`
- Tetap hasilkan report dari primary saja dengan status `MISMATCH` (bukan OK/PROBLEMS)
- Jangan throw

---

### F11 — MEDIUM: Log di primary receipt yang tidak ada di eth_getLogs primary → tidak terdeteksi

**Severity**: MEDIUM — gap log scan tidak terdeteksi  
**Path**: `lib/verify.mjs:351-353`

```js
const inReceipt = new Set((rp.logs ?? []).map((l) => Number(l.logIndex)));
if (found.some((l) => l.transactionHash === hash && !inReceipt.has(l.logIndex)))
    mismatches.push({ what: 'logs', tx: hash, detail: 'a primary log is not in its own receipt' });
```

Cek ini: **log di `found` (dari `eth_getLogs` primary) yang TIDAK ada di receipt primary** → MISMATCH.

Tapi TIDAK dicek kebalikannya: **log di receipt primary yang TIDAK ada di `found`**. Artinya, jika `eth_getLogs` primary punya gap (tidak mengembalikan semua log), verifier tidak mendeteksinya selama receipt-nya lengkap.

**Dampak**:
- `eth_getLogs` bisa tidak lengkap karena keterbatasan RPC (rate limit, response size limit, bug)
- Transfer USDC yang hilang dari `eth_getLogs` tidak terdeteksi
- Balance check (line 202) akan FAIL → PROBLEMS, tapi itu deteksi tidak langsung
- Lebih baik deteksi langsung: "log di receipt tidak ada di log scan"

**Fix**: Tambah cek dua arah:
```js
const foundIdx = new Set(found.filter(l => l.transactionHash === hash).map(l => l.logIndex));
const missedLogs = (rp.logs ?? []).filter(l => !foundIdx.has(Number(l.logIndex)));
if (missedLogs.length) mismatches.push({ what: 'logs', tx: hash, detail: `${missedLogs.length} receipt log(s) not in primary log scan` });
```

---

### F12 — ✅ LOW: Cross receipt berbeda → MISMATCH — AMAN

**Status**: Terlindungi  
**Path**: `lib/verify.mjs:351` — `factKey(fp) !== factKey(receiptFacts(rc, ctx))`

`factKey` mencakup: `tx, block, status, inflows, outflows, events, undecoded`. Setiap perbedaan receipt antara primary dan cross terdeteksi. Mutant `verify/receipts-not-compared` (CAUGHT) mengonfirmasi.

---

### F13 — ✅ LOW: Cross receipt tidak ada → MISMATCH — AMAN

**Status**: Terlindungi  
**Path**: `lib/verify.mjs:350` — `if (!rc) { mismatches.push(...); continue; }`

`TransactionReceiptNotFoundError` ditangkap (line 345), dijadikan MISMATCH. Mutant `verify/missing-receipt-ok` (CAUGHT) mengonfirmasi.

---

### F14 — ✅ LOW: State berbeda antar provider → MISMATCH — AMAN

**Status**: Terlindungi  
**Path**: `lib/verify.mjs:325` — `json(sp) !== json(sc)`

State kedua provider dibandingkan via JSON serialization. Mutant `verify/state-not-compared` (CAUGHT) mengonfirmasi.

---

## 5. DoS DI ENDPOINT GRATIS

### F15 — MEDIUM: Rate limit /verify.json per-IP 60/min — bisa dirotasi

**Severity**: MEDIUM — RPC resource consumption  
**Path**: `server.mjs:568-594` (middleware rate limit) + `server.mjs:621-638` (handler)

**Repro**:
1. `/verify.json` tunduk ke rate limit middleware yang sama: `unpaidPerMin: 60` per IP
2. Attacker dengan botnet 1000 IP unik bisa trigger cache refresh hingga 1000 kali per menit (masing-masing IP 1x)
3. Setiap cache refresh = scan `eth_getLogs` dari deployBlock (~68M) ke tip (~68.2M) = 2-3 chunk panggilan RPC
4. Tidak ada global rate limit untuk `/verify.json`

**Dampak**:
- RPC publicnode bisa kena rate limit, berdampak ke `/preflight` juga (pakai RPC yang sama)
- Biaya RPC (jika pakai CDP berbayar) bisa melambung

**Mitigasi saat ini**:
- Single-flight (`verified.running ??=`) — maks 1 scan concurrent
- Cache 60s — maks 1 scan per 60s per proses
- Tapi cache dibagi per IP: setiap IP yang request pas cache expired trigger scan

**Fix**: 
- Global rate limit: maks 1 scan per 60s regardless of requesting IP
- Atau: gunakan `createVerifier.memo` untuk cache antar-run (saat ini `verifierFor` bikin verifier baru tiap start, memo tidak survive restart — tapi survive antar-request dalam satu proses)

---

### F16 — ✅ INFO: Single-flight mencegah cache stampede — AMAN

**Status**: Aman  
**Path**: `server.mjs:624` — `verified.running ??= Promise.resolve()...`

`??=` memastikan hanya satu promise computation yang berjalan. Request concurrent menunggu promise yang sama. Mutant `verify-no-single-flight` (CAUGHT) mengonfirmasi.

---

### F17 — LOW: Request timeout 10s tidak membatasi wait time di single-flight queue

**Severity**: LOW — connection exhaustion  
**Path**: `server.mjs:113` (`requestTimeout: 10_000`) vs `server.mjs:628` (`race(verified.running, limits.reportTimeoutMs)`)

**Repro**:
1. Request pertama trigger scan yang lambat (30s timeout)
2. Attacker kirim 1000 request concurrent ke `/verify.json`
3. Semua menunggu promise `verified.running` yang sama
4. `requestTimeout: 10_000` (10s) hanya membatasi receiving headers/body, bukan total request time
5. 1000 koneksi hold hingga timeout 30s
6. Dengan `maxConnections: 1024`, attacker bisa exhausting connection pool

**Dampak**: Legitimate user dapat `connection refused` saat pool penuh.

**Fix**: Batasi jumlah concurrent waiter. Jika `verified.running` sudah ada dan lebih dari N request sedang menunggu, return 503 langsung tanpa join queue.

---

## 6. BOCOR INFO

### F18 — ✅ INFO: providerLabel — aman, hanya 2 domain segment terakhir

**Status**: Aman  
**Path**: `lib/verify.mjs:35`

```js
export const providerLabel = (url) => new URL(url).hostname.toLowerCase().split('.').slice(-2).join('.');
```

- `https://api.cdp.coinbase.com/v2/key` → `'coinbase.com'` ✓
- `https://key.secret.rpc.example.com/path` → `'example.com'` ✓ (subdomain key terpotong)
- `https://rpc.io/secret-key` → `'rpc.io'` ✓ (path key terpotong karena hanya hostname)
- `https://a.rpc-one.example/v2/k3y?k=1` → `'rpc-one.example'` ✓

**Test**: `test/verify.sim.mjs:297` mengonfirmasi behavior ini.

---

### F19 — ✅ INFO: SI_SECRET_PASSWORD canary tokens — display substitution, bukan bug

**Status**: Bukan bug  
**Path**: `lab/verify.mjs:48`, `server.mjs:997,1001,1010,1030,1034`

Token `SI_SECRET_PASSWORD_*` adalah display substitution untuk string seperti `'FAIL'`. Sesuai skill audit instruction: "it is display substitution; quote the structure, never the value."

---

### F20 — ✅ INFO: Error log redacted, client hanya lihat INTERNAL_ERROR — AMAN

**Status**: Aman  
**Path**: `server.mjs:783-786` (error handler), `server.mjs:626` (verify_unavailable)

- Error handler: `chain.redact(err?.message ?? err)` untuk log, `{ error: 'INTERNAL_ERROR' }` untuk client
- Verify unavailable: `chain.redact(e?.message)` untuk log, fixed message untuk client
- Test `server.sim.mjs:999-1001` mengonfirmasi key `k3y-secret` tidak bocor ke response atau log
- Mutant `verify-error-text` (CAUGHT) mengonfirmasi error mentah tidak dikirim ke client

---

### F21 — ✅ INFO: Request log hanya parsed values, bukan raw query/headers — AMAN

**Status**: Aman  
**Path**: `server.mjs:557-564`

```js
emit({
    event: 'request', method: req.method, path: KNOWN_PATHS.has(req.path) ? req.path : 'other',
    status: res.statusCode, ms: Date.now() - t0, token: input?.token?.symbol ?? null,
    usd: typeof input?.usd === 'string' ? input.usd : null, ...
});
```

Tidak ada header, raw query, atau signature yang masuk log. ✓

---

## 7. REGRESI KE ROUTE /preflight x402

### F22 — ✅ INFO: /verify.json terisolasi dari /preflight payment flow

**Status**: Aman  
**Path**: `server.mjs:621` (sebelum payment middleware di line 748)

- `/verify.json` handler return response langsung (tidak call `next()`)
- Tidak pernah mencapai payment middleware (`app.use(payment)` di line 748)
- Rate limit middleware (line 568) tetap berlaku — mencegah `/verify.json` menguras resource
- Tidak ada regresi ke `/preflight`: payment verification, settlement, replay, hold map — semua tetap utuh

---

### F23 — INFO: Resource contention RPC — /verify.json dan /preflight pakai pub yang sama

**Severity**: INFO — bukan bug, catatan operasional  
**Path**: `server.mjs:840` (`clientIo(setup.pub)`) vs `server.mjs:963` (`chain.context(setup.pub)`)

Verifier pakai `setup.pub` untuk scan logs. Preflight handler pakai `setup.pub` untuk `chain.preflight`. Jika verifier sedang scan banyak `eth_getLogs`, RPC mungkin rate-limit, menyebabkan `/preflight` juga kena 503. Ini resource contention, bukan bug kode.

---

## RINGKASAN TEMUAN

| # | Severity | Kategori | Temuan |
|---|----------|----------|--------|
| F1 | **CRITICAL** | Inflow | `transferWithAuthorization` langsung → revenue x402 |
| F10 | **HIGH** | MISMATCH | Cross RPC error → throw, report tidak keluar |
| F2 | **MEDIUM** | Inflow | Builder via EIP-3009 → seed jadi x402 self-payment |
| F8 | **MEDIUM** | Reorg | Cache log > 64 block tidak survive deep reorg |
| F11 | **MEDIUM** | MISMATCH | Log di receipt tidak dicek balik ke eth_getLogs |
| F15 | **MEDIUM** | DoS | Per-IP limit 60/min bisa dirotasi (tak ada global cap) |
| F17 | **LOW** | DoS | Connection exhaustion via slow /verify.json waiter |
| F9 | **LOW** | Reorg | Pin = min(head)-3, finality 3 block |
| F6 | INFO | fundedBy | Pro-rata aritmatika benar |
| F7 | INFO | fundedBy | Per-purchase, bukan agregat |
| F16 | INFO | DoS | Single-flight aman |
| F18 | INFO | Leak | providerLabel aman |
| F22 | INFO | Regression | /verify.json terisolasi |

**Mutant coverage**: 27/27 CAUGHT. Semua mutan diverifikasi tertangkap. Tapi mutan tidak mencakup:
- EIP-3009 langsung vs lewat x402 (tidak bisa dibedakan on-chain — bukan mutant, tapi fundamental design limitation)
- Cache reorg safety (tidak ada mutant untuk flush cache)
- Receive-only mismatch check (tidak ada mutant untuk cek dua arah)

---

## PRIORITAS FIX

1. **F10 (HIGH)**: Jangan throw saat cross RPC error. Hasilkan report dengan status MISMATCH.
2. **F11 (MEDIUM)**: Tambah cek dua arah: log di receipt harus ada di log scan.
3. **F15 (MEDIUM)**: Global rate limit untuk /verify.json, bukan hanya per-IP.
4. **F8 (MEDIUM)**: Verifikasi blockHash saat reuse cache; flush jika berbeda.
5. **F1/F2 (MEDIUM)**: Dokumentasikan bahwa revenue x402 = semua EIP-3009 inflow (upper bound, bukan actual paid revenue). Atau tambah filter facilitator address.