---

## 5. Task 2 — Persilangan Mekanisme dengan Primitif Base

### 5.1 Lima belas mekanisme nyata yang disaring

Kolom "Status showcase" = berapa proyek yang sudah melakukan versi onchain-nya di 111 showcase. "Primitif Base" = bahan bangunan yang relevan. Putusan mengikuti aturan: buang yang masuk DILARANG (≥3 proyek), yang butuh izin regulasi berat, atau yang hanya jalan kalau ada user AS.

| # | Mekanisme nyata | Status di showcase | Primitif Base | Putusan | Alasan |
|---:|---|---|---|---|---|
| 1 | **Arisan saham / ROSCA** (rotating savings, tiap ronde dapat stock) | **Stockpot #53** (1, "Live") | B20 + escrow + event keeper | **Gugur** | Sudah ada yang persis: "Ajo savings circle paying out each round in real tokenized stock" [1]. Bukan white space. |
| 2 | **DRIP / dividen otomatis** | 0 | B20 multiplier, `balanceOfUI` | **Gugur** | Cash dividend already converted to shares via multiplier — DRIP is native, not a product [5]. |
| 3 | **Odd-lot / fractional** | 0 | B20 decimals 6–18 | **Gugur** | Token saham sudah fractional sejak awal; konsep odd-lot tidak relevan [6]. |
| 4 | **Stock-split handling** | **Stock Split Agent #98** (1, Demo) | B20 multiplier + ERC-8056 | **Gugur** | Split sudah otomatis via multiplier; yang tersisa hanya notifikasi/accounting, bukan produk baru [5]. |
| 5 | **Index rebalancing** | **10 proyek basket/index** | B20 + API + keeper | **DILARANG** | 10 proyek; sudah ada yang immutable/reviewed/auto-rebalance (ChipWorks) dan 100k user (Glider) [1][19]. |
| 6 | **Tax-loss harvesting** | 0 | Cost basis + trade history | **Gugur** | Wash-sale rules US-specific; yurisdiksi lain beda. Kalau mau, jual sebagai cost-basis data, bukan tax product [4]. |
| 7 | **Saham hadiah / gift** | **5 proyek** (Gifted, Stockings, Pocket Stocks, Moi, Base Stock Vouchers) | B20 transfer + claim link | **DILARANG** | 5 proyek; mekanisme paling matang di Meme [1]. |
| 8 | **Payroll dalam saham** | **BasePay #17 + usetenth #55** (2 adjacent) | Stream + x402 + B20 | **LOLOS** | Keduanya consumer/receipt-side; belum ada employer-side payroll stream. 2 proyek < 3 [1]. |
| 9 | **Earnings-event trigger** | **Pre-Bell #50 + AfterHours #79** (riset/prediksi, bukan eksekusi) | Agent + Chainlink + B20 | **LOLOS** | 0 produk eksekusi earnings; yang ada cuma gauge/prediksi [1]. |
| 10 | **Dividend capture** | 0 | Multiplier + lending | **Gugur** | Dividend sudah masuk multiplier; arbitrase ex-date tipis dan butuh leverage [5]. |
| 11 | **Merger arbitrage** | 0 | Event data + escrow | **Gugur** | Deal langka, butuh riset legal, dan pooled fund = regulasi berat; tidak bisa 4 hari. |
| 12 | **Proxy voting** | 0 | — | **Gugur** | Tokenized stocks tidak memberi voting rights; rules melarang mengklaim voting rights [2][11]. |
| 13 | **Securities lending** | **4 proyek lending/credit** + ChipWorks | B20 + Morpho | **DILARANG** | 4+ proyek; sudah ada Locke, Fortunando, Bounded, Creddit, plus stock lending ChipWorks [1]. |
| 14 | **Pre-IPO access** | **PIPO.VC #12** (1) | SPV + B20 | **Gugur** | Sudah ada 1; pre-IPO = securities offering, butuh izin berat dan pipeline deal [21]. |
| 15 | **Covered calls / options** | **8 proyek derivatif** | Options vault + Chainlink | **DILARANG** | 8 proyek: Optional, Vita, Vespera, Othelio, Zeus, Deri, NightShift, StonkBase [1]. |

**Yang lolos dari 15:** payroll (8) dan earnings-event trigger (9). Enam kandidat tambahan yang lolos (A–F) plus dua cadangan (G–H) ada di tabel bawah.

**Matriks 15 mekanisme × primitif Base** (● = inti, ○ = pendukung, — = tidak relevan):

| Mekanisme | B20 | Tokenized Stocks API | Multiplier-aware | Builder Codes | x402 | Agent onchain |
|---|:---:|:---:|:---:|:---:|:---:|:---:|
| 1. Arisan saham | ● | ○ | ● | ○ | — | ● |
| 2. DRIP | ● | ○ | ● | — | — | — |
| 3. Odd-lot/fractional | ● | ○ | ● | — | — | — |
| 4. Stock-split handling | ● | ● | ● | — | — | ○ |
| 5. Index rebalancing | ● | ● | ● | ● | — | ● |
| 6. Tax-loss harvesting | ● | ● | ● | — | ● | ● |
| 7. Gifting | ● | ○ | ● | ● | — | — |
| 8. Payroll dalam saham | ● | ● | ● | ● | ● | ● |
| 9. Earnings-event trigger | ● | ● | ● | ● | ● | ● |
| 10. Dividend capture | ● | ● | ● | — | — | ● |
| 11. Merger arbitrage | ● | ● | ● | — | — | ● |
| 12. Proxy voting | — | — | — | — | — | — |
| 13. Securities lending | ● | ● | ● | ● | — | ● |
| 14. Pre-IPO | ● | ● | ● | ● | — | — |
| 15. Covered calls/options | ● | ● | ● | ● | — | ● |

**Bacaan:** semua mekanisme yang lolos butuh **B20 + multiplier-aware**; yang membedakan adalah penggunaan **Tokenized Stocks API** (corporate action/NAV), **Builder Codes** (atribusi), **x402** (monetisasi query/agent), dan **agent onchain** (eksekusi otomatis). Mekanisme yang tidak butuh agent (DRIP, odd-lot) sudah native, jadi bukan peluang.

### 5.2 Delapan kandidat yang lolos (skor 1–5)

Skor: **Demand** (seberapa banyak yang butuh), **White space** (sedikitnya kompetitor), **Tx speed** (cepat dapat tx asli), **Solo 4d** (bisa dibangun solo 4 hari), **Regulatory** (5 = ringan). Total maksimum 25.

| Kandidat | Showcase | Demand | White space | Tx speed | Solo 4d | Regulatory | Total | Putusan |
|---|---|---:|---:|---:|---:|---:|---:|---|
| **A. Limit/stop order desk multiplier-aware** | 1 demo (#104) | 5 | 5 | 5 | 4 | 5 | **24** | **Pilih #1** |
| **B. Cost basis / PnL API via x402** | 0 | 5 | 5 | 4 | 5 | 5 | **24** | **Pilih #2** |
| **C. Corporate-action guard / accounting SDK** | 1 demo (#98) | 4 | 4 | 4 | 4 | 5 | **21** | **Pilih #3** |
| **D. Earnings-event execution agent** | 0 (riset saja) | 4 | 4 | 4 | 4 | 4 | **20** | **Pilih #4** |
| **E. OTC / RFQ block desk** | 0 | 4 | 5 | 3 | 3 | 3 | **18** | **Pilih #5** |
| **F. Payroll-to-stock streaming** | 2 adjacent | 3 | 4 | 4 | 3 | 3 | **17** | **Pilih #6** |
| G. Stock grant vesting untuk DAO | 0 | 3 | 4 | 4 | 3 | 4 | 18 | Cadangan (overlap payroll) |
| H. Stock-backed invoice factoring | 0 | 3 | 5 | 3 | 2 | 2 | 15 | Cadangan (credit risk) |

**Dua yang dicadangkan:** *grant vesting* skornya 18 (lebih tinggi dari payroll 17), tapi overlap payroll — bisa jadi fitur, bukan produk terpisah; kalau tidak mau risiko payroll, G bisa menggantikan F. *Invoice factoring* butuh underwriting kredit dan modal, tidak cocok 4 hari.

---

## 6. Enam Persilangan Terbaik

### 6.1 #1 — Limit/Stop Order Desk yang Multiplier-Aware ("Stocks Orders")

**Apa:** order book non-custodial untuk B20 stock tokens: limit buy/sell, stop-loss, take-profit. Dana di-escrow di kontrak; keeper mengeksekusi via Uniswap v4/Aerodrome saat harga trigger; sebelum eksekusi kontrak membaca `uiMultiplier()` dan membatalkan/menyesuaikan order kalau ada corporate action (split/dividen) yang mengubah rasio.

**Siapa yang butuh:**
- Retail non-US yang memegang tokenized stocks dan tidak bisa memantau 24/7 — stock tokens trading 24/7, tapi limit order native tidak ada di Uniswap/Aerodrome.
- DAO/treasury kecil yang perlu exit otomatis tanpa bot sendiri.
- Agen yang butuh programmatic exit/entry dengan harga tertentu.

**Kenapa belum ada:**
- Uniswap v4/Aerodrome tidak punya order type native; semua swap adalah market order.
- Satu-satunya conditional-order di showcase (#104 StockPilot) adalah demo YouTube, bukan produk live [1].
- Stock tokens 24/7, tapi Chainlink NAV feed "hold last value" di luar jam pasar [4]; trigger naif akan salah harga.
- Multiplier berubah untuk dividen/split [5]; order yang di-place sebelum corporate action bisa mengeksekusi di harga yang salah. Tidak ada proyek yang menangani ini (hanya 1 dari 111 menyebut "multiplier").

**Primitif Base:** B20 `uiMultiplier()` / `balanceOfUI()` [5][29]; Tokenized Stocks API `/corporate-actions` [10]; Chainlink NAV feed [4]; Builder Codes untuk atribusi [8]; x402 opsional untuk alert premium [9].

**Bisa dapat tx asli cepat?** **Ya.** Setiap create/cancel/fill adalah tx. 20 user × 2 order = 40 tx; satu fill = satu swap stock token. Demo di Basescan langsung terlihat. Tidak butuh 100k user — 10–20 trader aktif cukup untuk traction yang kredibel.

**Bisa dibangun solo 4 hari?** **Ya, tight tapi realistis.**
- Hari 1: escrow contract (USDC/stock, order struct, expiry, refund, nonce) + test.
- Hari 2: keeper (Python/Node) + Uniswap Universal Router/Aerodrome routing + Chainlink price check.
- Hari 3: Telegram bot/Next.js UI + wallet connect + multiplier guard.
- Hari 4: mainnet test kecil, rekam Loom, publish tx links, build-in-public post.

**MVP scope:** satu arah dulu (limit buy USDC→NVDAc) + stop-loss sell; 3 ticker (NVDAc, AAPLc, TSLAc); order expiry 7 hari; keeper interval 30 detik.

**Risiko/filter:** smart contract risk (batasi ukuran); routing liquidity tipis di beberapa ticker; non-custodial + non-US attestation; jangan klaim sebagai broker. Banned check: trading automation hanya 1 proyek; DEX/aggregator 3 tapi bukan order desk. **Lolos.**

**Kenapa ini pilihan #1:** langsung menghasilkan **tx saham asli** (bukan USDC micropayment), demo-nya visual (order → fill di Basescan), dan moat-nya multiplier/corporate-action yang tidak dipahami 110 proyek lain. Cocok untuk 50% traction + 25% product.

---

### 6.2 #2 — Cost Basis / PnL API untuk Agen ("Stock Ledger")

**Apa:** indexer yang membaca semua transfer B20 + swap DEX di Base, menghitung cost basis FIFO/weighted-average per wallet, realized/unrealized PnL, dan return yang sudah disesuaikan multiplier (dividen/split). API REST/MCP; bayar per query pakai USDC via x402.

**Siapa yang butuh:**
- AI agent yang mengelola portofolio stock tokens dan butuh PnL untuk rebalance/keputusan.
- Dashboard/portfolio tracker yang ingin menampilkan posisi & PnL tanpa membangun indexer sendiri.
- Fund/accounting team yang butuh laporan realized/unrealized.

**Kenapa belum ada:**
- Tokenized Stocks API read-only dan **tidak** menyediakan wallet positions, cost basis, trade history, atau PnL [4]. API hanya memberi metadata, supply, multiplier, NAV.
- Trade tersebar di Uniswap v4, Aerodrome, o1, P2P, dan transfer biasa; tidak ada satu sumber.
- Multiplier mengubah jumlah share yang diwakili token [5]; FIFO naif akan salah.
- 0 dari 111 proyek menyebut cost basis/PnL [1].

**Primitif Base:** x402 untuk pembayaran per query [9]; Builder Codes untuk atribusi agent [8]; B20 events + Tokenized Stocks API metadata [4][5].

**Bisa dapat tx asli cepat?** **Ya, tapi beda jenis.** Setiap query berbayar = tx USDC via x402. 100 query/hari = 100 tx onchain. Tapi ini bukan tx saham; judge yang fokus "stock activity" mungkin menilai lebih rendah. Cocok kalau dikombinasikan dengan dashboard yang juga mengeksekusi trade.

**Bisa dibangun solo 4 hari?** **Ya.**
- Hari 1: indexer `eth_getLogs` untuk Transfer 236 token + Swap di 3 venue; simpan SQLite/Postgres.
- Hari 2: FIFO + multiplier adjustment + realized/unrealized PnL.
- Hari 3: FastAPI + x402 middleware + API key-less; dokumentasi.
- Hari 4: dashboard sederhana + demo query berbayar + Loom.

**MVP scope:** 20 ticker populer, 3 venue, FIFO, PnL USD; belum tax reporting.

**Risiko/filter:** kelengkapan data (kalau ada route terlewat, PnL salah); jangan klaim tax advice; exclude US tax features. Banned check: 0 proyek; bukan riset/analitik karena ini data akuntansi per wallet. **Lolos.**

---

### 6.3 #3 — Corporate-Action Guard / Accounting SDK ("CA Guard")

**Apa:** layanan yang memantau event `Announcement` B20 dan endpoint `/corporate-actions`, memberi alert sebelum multiplier berubah, dan menyediakan SDK/API untuk mengonversi raw ↔ UI amount, menyesuaikan NAV/PnL/order price. Dijual sebagai subscription via x402 atau API berbayar.

**Siapa yang butuh:**
- Semua aplikasi yang mengintegrasikan stock tokens: 10 basket/index, 5 analytics, wallet, order desk, agent.
- Tim accounting/compliance yang perlu tahu kapan split/dividen terjadi.
- Agen yang memegang posisi lintas corporate action.

**Kenapa belum ada:**
- B20 corporate actions baru aktif 2026 (Cobalt/Denim); API corporate action baru tersedia [5][10].
- Hanya 1 demo (Stock Split Agent #98) dan itu di Sepolia [1].
- 110 dari 111 proyek mengabaikan multiplier; docs Base secara eksplisit memperingatkan "one B20 token does not permanently equal one share" [5].
- 14 dari 236 token live sudah punya multiplier ≠ 1, termasuk SNDKc 8x dan PMc 1,559 [24] — ini masalah hari ini.

**Primitif Base:** B20 `Announcement` event + ERC-8056 scheduled multiplier [5][7][30]; `uiMultiplier()`/`balanceOfUI()` [29]; Tokenized Stocks API `/corporate-actions` [10]; x402 subscription [9].

**Bisa dapat tx asli cepat?** **Medium.** Pembayaran subscription x402 adalah tx, tapi B2B sales cycle lebih lambat. Kalau digabung dengan #1, alert-nya langsung dipakai trader dan tx-nya berasal dari order desk.

**Bisa dibangun solo 4 hari?** **Ya.**
- Hari 1: listener `Announcement` + API corporate actions; database.
- Hari 2: multiplier math + SDK function (raw↔UI, PnL adjustment).
- Hari 3: webhook/Telegram alert + halaman calendar.
- Hari 4: npm package + demo + Loom.

**MVP scope:** alert untuk 20 ticker; SDK TypeScript; webhook; belum audit.

**Risiko/filter:** moat rendah (API publik), tapi speed dan UX bisa menang. Banned check: corporate actions 1 proyek; compliance 8 tapi ini accounting, bukan KYC. **Lolos.**