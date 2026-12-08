---

### 6.4 #4 — Earnings-Event Execution Agent ("Earnings Sniper")

**Apa:** agen yang menyimpan kalender earnings untuk 236 token live, menerima aturan user ("kalau NVDA gap > +3% saat open, beli $100; kalau < -3%, jual 50%"), memantau Chainlink/DEX price di sekitar open, dan mengeksekusi via Uniswap. Position/limit onchain; semua tx pakai Builder Code.

**Siapa yang butuh:**
- Retail non-US yang memegang saham lewat earnings tapi tidak bisa memantau saat pasar buka.
- Komunitas/DAO yang punya "earnings pool" dan ingin eksekusi otomatis.
- Agen yang menjalankan strategi event-driven.

**Kenapa belum ada:**
- Tanggal earnings ada di offchain (Nasdaq/Yahoo/kalender publik), bukan di Tokenized Stocks API [4].
- Proyek yang ada hanya **riset/prediksi**: Pre-Bell mengukur opening gap, AfterHours memprediksi gap, bukan eksekusi [1].
- Conditional-order demo #104 generik, bukan earnings-specific, dan bukan live [1].
- Butuh kalender + aturan + keeper + risk limit; kebanyakan agent fokus riset, bukan execution.

**Primitif Base:** agent wallet + Builder Codes [8]; Chainlink NAV [4]; B20 [5]; x402 untuk premium signal/alert [9].

**Bisa dapat tx asli cepat?** **Ya, tapi musiman.** Setiap eksekusi = tx stock token. Earnings terjadi setiap minggu untuk beberapa ticker; dalam 5 hari pasti ada beberapa nama besar. Untuk menjaga tx tetap mengalir, tambahkan "pre-earnings rebalance" atau "post-earnings DCA" sebagai fitur.

**Bisa dibangun solo 4 hari?** **Ya.**
- Hari 1: scrape kalender earnings publik + map ticker ke contract B20; rules schema.
- Hari 2: keeper + Chainlink price + Uniswap execution + limit.
- Hari 3: Telegram bot UI + konfirmasi + risk cap.
- Hari 4: test dengan 1 ticker nyata, rekam demo.

**MVP scope:** 10 ticker besar; 2 aturan (gap-up buy, gap-down sell); max $100/order; hanya saat market open.

**Risiko/filter:** akurasi tanggal earnings (bisa berubah); slippage saat open; jangan beri advice. Banned check: riset 10 + AI trading 8 — **risiko dianggap "agent trading generik"**. Posisikan sebagai **event-execution infrastructure** dengan aturan eksplisit, bukan agen discretioner. Kalau judge melihat "AI trading agent", ini bisa masuk DILARANG secara persepsi.

---

### 6.5 #5 — OTC / RFQ Block Desk ("Stock Block")

**Apa:** papan RFQ non-custodial untuk block tokenized stocks. Seller posting $5k–$100k NVDAc; buyer mengirim quote; settlement atomic delivery-vs-payment via escrow; harga referensi Chainlink NAV dengan diskon/premium, bukan AMM spot.

**Siapa yang butuh:**
- DAO/whale/fund yang punya posisi besar dan tidak mau slippage AMM 1–3%.
- Market maker yang ingin quote block tanpa menyediakan likuiditas terus-menerus.
- Treasury yang rebalance antar-ticker.

**Kenapa belum ada:**
- AMM mendominasi; stock token liquidity terfragmentasi di Uniswap/Aerodrome/o1.
- Tidak ada venue block/RFQ di showcase; Middn (#71) melakukan P2P escrow stock/USDC, tapi bukan RFQ/price discovery (1 proyek) [1].
- Butuh escrow + quote signing + NAV reference + counterparty trust; lebih dari sekadar swap UI.

**Primitif Base:** B20 transfer/policy [6]; Chainlink NAV [4]; x402 untuk quote fee [9]; Builder Codes [8].

**Bisa dapat tx asli cepat?** **Medium.** Settlement adalah tx nyata, tapi butuh counterparty. Seed dengan 1–2 market maker/DAO dan block kecil $5k. Kalau tidak ada counterparty, tx = 0.

**Bisa dibangun solo 4 hari?** **Ya untuk versi sederhana:** escrow contract + RFQ board + signed quotes + settlement. Tidak perlu order book matching engine.

**MVP scope:** 3 ticker; block minimum $5k; quote expiry 1 jam; escrow 2-of-3 atau atomic swap; non-custodial.

**Risiko/filter:** facilitating securities trades bisa menyentuh broker-dealer/custody; batasi ke non-custodial software, non-US, no solicitation; legal review. **Kalau ini dianggap regulasi berat, ganti dengan grant vesting** (skor 18, regulasi lebih ringan).

---

### 6.6 #6 — Payroll-to-Stock Streaming ("StockPay")

**Apa:** employer/DAO menyetor USDC ke stream; setiap tick payroll, kontrak menukar persentase tetap ke B20 stock basket dan mengalirkannya ke wallet contributor. Contributor bisa pilih ticker/opt-out; accounting multiplier-aware; attestation non-US.

**Siapa yang butuh:**
- Crypto-native company/DAO dengan contributor di yurisdiksi non-US (SG, AE, EU, ID, dll.).
- Contributor yang mau exposure saham tanpa beli sendiri.
- Treasury yang ingin program benefit tanpa brokerage.

**Kenapa belum ada:**
- Payroll rails fiat; BasePay StockFlow hanya mengubah receipt stablecoin jadi **proposal** alokasi [1].
- usetenth meng-auto-invest 10% pembayaran, tapi **consumer-side**, bukan employer-side [1].
- Tidak ada streaming payroll berbasis stock token di showcase; 0 menyebut "payroll" [1].
- Butuh stream contract + swap + compliance; lebih kompleks dari gift/claim link.

**Primitif Base:** Sablier-style stream (atau stream contract sendiri) + B20 [6]; x402 untuk payroll API [9]; Builder Codes [8].

**Bisa dapat tx asli cepat?** **Ya, kalau dapat 1 employer.** Satu DAO dengan 5 contributor = 5 stream/draw tx per bulan; kalau weekly, 20+ tx. Bisa dimulai dengan 1 tim kecil (termasuk tim sendiri).

**Bisa dibangun solo 4 hari?** **Maybe.** Stream contract + swap + employer dashboard + contributor claim UI = 4 hari tight. Legal review employment/tax tidak selesai 4 hari; frame sebagai **optional benefit**, bukan wages.

**MVP scope:** 1 employer, 3 contributor, 10%–20% payroll ke basket NVDA/AAPL/MSFT, stream weekly; USDC untuk sisanya.

**Risiko/filter:** employment/tax law; stock token non-US; jangan custody. Banned check: treasury 8 + savings 4, tapi employer payroll adalah mekanisme berbeda; 2 proyek adjacent (BasePay/usetenth). **Lolos, tapi paling berat dari enam.**

---

## 7. Perbandingan Enam Persilangan

| # | Persilangan | Track | Buyer utama | Tx saham asli? | Kecepatan tx | Solo 4 hari | Regulasi | Banned risk | Skor |
|---:|---|---|---|---|---|---|---|---|---:|
| 1 | Limit/stop order desk multiplier-aware | Programmable | Retail non-US, DAO, agen | **Ya** (order/fill) | Tinggi | Ya | Rendah | Rendah | 24 |
| 2 | Cost basis/PnL API via x402 | Agentic | Agen, dashboard, fund | Tidak (USDC query) | Tinggi | Ya | Rendah | Rendah | 24 |
| 3 | Corporate-action guard/accounting SDK | Programmable | App, wallet, agen | Tidak langsung | Medium | Ya | Rendah | Rendah | 21 |
| 4 | Earnings-event execution agent | Agentic | Retail, komunitas | **Ya** (trade) | Musiman | Ya | Rendah–medium | Medium | 20 |
| 5 | OTC/RFQ block desk | Programmable | Whale, DAO, MM | **Ya** (settlement) | Medium | Ya (simple) | Medium | Rendah–medium | 18 |
| 6 | Payroll-to-stock streaming | Programmable | DAO, crypto company | **Ya** (stream/swap) | Medium | Maybe | Medium | Medium (adjacent treasury 8) | 17 |

**Cara membaca:** kalau target utama adalah **50% traction**, #1 paling langsung: tx saham asli, demo visual, tidak butuh partner besar. #2 paling mudah dibangun dan cepat dapat tx USDC, tapi bukan tx saham. #3 adalah moat untuk #1, bukan produk berdiri sendiri. #4 bisa menang di Product/creativity, tapi riskan dianggap agent trading generik. #5/#6 cocok kalau punya akses ke whale/DAO.

---

## 8. Rekomendasi Eksekusi (5 Hari Tersisa)

**Pilihan utama: #1 + #3 sebagai satu paket.** Bangun "Stocks Orders" — limit/stop order desk untuk 3–5 ticker, dengan multiplier/corporate-action guard yang membuat order aman saat split/dividen. Ini:
- menghasilkan **tx saham asli** yang bisa diverifikasi di Basescan (50% traction);
- punya **demo visual** yang mudah direkam Loom (25% product);
- punya **cerita build-in-public** jelas: "kami menemukan 14 dari 236 token punya multiplier ≠ 1; order desk kami tidak akan salah harga" (25% build in public);
- tidak masuk 16 kelompok DILARANG.

**Rencana 5 hari:**
- **7 Des (hari ini):** kunci scope 3 ticker (NVDAc, AAPLc, TSLAc); daftarkan Builder Code di Base Dashboard; deploy escrow skeleton di Base Sepolia; post build-in-public #1.
- **8 Des:** escrow mainnet + keeper + Uniswap routing; test limit buy kecil.
- **9 Des:** UI Telegram/Next.js; stop-loss; multiplier guard; post #2 dengan tx hash.
- **10 Des:** onboarding 10–20 user dari X/Telegram; 2 order per user; kumpulkan tx.
- **11 Des:** rekam Loom 2–3 menit; submit form; post #3 dengan metrik (wallets, orders, volume).
- **12 Des:** buffer; submit sebelum **23:59 UTC** (06:59 WIB 13 Des).

**Tactical untuk traction:**
- Pasang **Builder Code** di semua tx — 0 dari 111 proyek menyebutnya, jadi ini pembeda dan membuat activity lo terbaca oleh dashboard Base [8].
- Tampilkan **Basescan links** di submission: jumlah order, fill, unique wallet, volume. Jangan cuma klaim "live".
- Pakai **mainnet** untuk demo; testnet boleh, tapi traction mainnet lebih meyakinkan [2].
- Build-in-public: daily post dengan screenshot + tx hash + angka; tag @buildonbase. Ini 25% skor [3].
- Jangan habiskan waktu di UI polish; 4 hari cukup untuk escrow+keeper+Telegram.

**Kalau tidak mau ambil risiko smart contract:** pilih **#2 Cost Basis API**. Lebih aman, bisa solo, dan x402 memberi tx USDC yang jelas. Tapi traction-nya tidak sekuat order desk.

**Jangan bangun:** basket/index, AI research agent, AI trading agent generik, gifting, options/perp, lending, compliance/KYC, analytics/directory, social/league, prediction market, launchpad, DEX aggregator, agent guardrails. Semua sudah 3+ proyek (lihat §3).

---

## 9. Sumber

1. Base — Stocks Maxxing Season (showcase 111 proyek, track, status, partner, FAQ). https://www.base.org/stocksmaxxing — diakses 7 Des 2026.
2. Base — Stocks Maxxing Season Official Rules (periode, eligibility, submission, deadline 12 Des 2026 23:59 UTC). https://www.base.org/stocksmaxxing/rules — diakses 7 Des 2026.
3. Base (@base) — post X tentang judging 50% traction / 25% product / 25% build in public. https://x.com/base/status/2118282380683206951
4. Base Docs — Tokenized Stocks API overview (read-only, no API key, no wallet positions/cost basis/PnL, NAV feed, multipliers). https://docs.base.org/sdks/tokenized-stocks/overview
5. Base Docs — List Tokenized Stocks (B20 multiplier; cash dividends converted to shares; stock splits; `balanceOfUI`). https://docs.base.org/build-on-base/integrate-defi/list-tokenized-stocks
6. Base Docs — B20 Token Standard (Asset vs Stablecoin, 6–18 decimals, multiplier, announcements, precompile). https://docs.base.org/base-chain/network-information/b20-token-standard
7. Base Docs — B20 Specification (roles, policies, multiplier, ERC-8056). https://docs.base.org/specifications/b20/specification-overview
8. Base Docs — Builder Codes overview (ERC-8021 attribution, agent registration). https://docs.base.org/specifications/builder-codes/overview
9. x402 — open payment standard (HTTP 402, stablecoin, agentic payments). https://x402.org
10. Base Docs — Get Corporate Action (UUID from `Announcement` URI, multiplier_before/after, status). https://docs.base.org/sdks/tokenized-stocks/api-reference/get-corporate-action
11. Base — Stocks (Coinbase tokenized stocks, 1:1 backed, Reg S, non-US only). https://www.base.org/stocks
12. Yahoo Finance — "Jesse Pollak Says Tokenized Stocks on Base Have Crossed $1 Billion in Weekly Volume" (~250 assets, $30M borrowed, Token Terminal $850M/week). https://finance.yahoo.com/markets/crypto/articles/jesse-pollak-says-tokenized-stocks-190900928.html
13. CryptoBriefing — "Base crosses $5 billion in DEX volume for tokenized stocks". https://cryptobriefing.com/base-tokenized-stocks-5-billion-dex-volume/
14. Base Blog — "This Week on Base: Tokenized stocks, B20, and milestones" (4 Des 2026; 62% market cap in DeFi, 50 new stocks). https://base.org/blog/weekly-update-2026-12-04
15. Business Insider / GlobeNewswire — "As 50 public companies reject tokenized securities venues, Glider launches permissionless alternative" (100,000+ investors; a16z/Coinbase Ventures; Bitwise). https://markets.businessinsider.com/news/stocks/as-50-public-companies-reject-tokenized-securities-venues-glider-launches-permissionless-alternative-1036755562
16. DefiLlama — Deri V4 (TVL $4,94M; chains include Base). https://defillama.com/protocol/deri-v4
17. X — @DeriProtocol (45.589 follower, dicek via FxTwitter 7 Des 2026). https://x.com/DeriProtocol
18. X — @zeus_exchange (21.775 follower, dicek via FxTwitter 7 Des 2026). https://x.com/zeus_exchange
19. ChipWorks — CHIPX whitepaper (8-stock index, 5 contracts, immutable vault, cap $500k, fee split, multiple independent reviews). https://getchipped.xyz/chipx/whitepaper/
20. DexScreener — token **ChipWorks (CHIP)** `0x75Af968d2e58749FDA1b42C58186B76f5E511bA3`: likuiditas $28.819, volume 24 jam $90,15, harga $0,0000004001 (cocok dengan harga di situs ChipWorks), 7 Des 2026. https://api.dexscreener.com/latest/dex/tokens/0x75Af968d2e58749FDA1b42C58186B76f5E511bA3
21. PIPO.VC — halaman utama (1 deal live XCF/SAFX; 4 in structuring) dan halaman Pre-IPO. https://pipo.vc/ · https://pipo.vc/pre-ipo
22. Base Blog — "Stocks just got updated" (tokenized stocks live 24 Agu 2026, B20, 1:1 custody). https://base.org/blog/tokenized-stocks
23. Base Blog — "B20 tokenized stocks on Base" (multiplier untuk split/dividen, freeze/seize). https://base.org/blog/b20-tokenized-stocks-on-base
24. Coinbase Tokenized Stocks API — query langsung: `GET https://api.coinbase.com/v1/tokenized-stocks?page_size=500&include_zero_supply=false` (236 live; 478 record; 14 multiplier ≠ 1), 7 Des 2026. https://api.coinbase.com/v1/tokenized-stocks
25. GitHub API — repo `lopeselio/base-stocks`, `dipdass/clipfund`, `0xkenichi/beat-the-bot`, `fachruz/stockguard`, `sadiomonro-boop/stockpilot-agent`, `guosongyi427-creator/stocksage-base`, `Ritapossible/Vespera`, `GBMRAFLI/pre-trade-exit-check` (0 star; ukuran/last push dicek 7 Des 2026). https://api.github.com/repos/lopeselio/base-stocks
26. Base RPC — `eth_getLogs` di https://base-rpc.publicnode.com (window 3.000 blok untuk 127 address; 100.000 blok untuk Clanked/Gifted/STAQ/NVDAc), 7 Des 2026. Ini metode internal, bukan halaman publik.
27. FxTwitter API — follower count 58 handle showcase, 7 Des 2026. https://api.fxtwitter.com/giftedstock
28. Base — Stocks registry (daftar contract address tokenized stocks). https://www.base.org/stocks#registry
29. Base Docs — `balanceOfUI` (IB20Asset; raw balance × multiplier). https://docs.base.org/specifications/b20/reference/interfaces/ib20-asset/balance-of-ui
30. EIP-8056 — Scheduled Multiplier Updates. https://eip.tools/eip/8056

---

### Lampiran: Catatan Kejujuran Data

- **Klasifikasi mekanisme** adalah judgment analis dari 111 deskripsi showcase, bukan label resmi Base. Satu proyek bisa masuk 2 kelompok; tabel memakai mekanisme primer.
- **"0 log"** berarti tidak ada log kontrak dalam window yang dicek, bukan vonis mati. Window 1,7 jam terlalu pendek untuk proyek yang aktivitasnya mingguan.
- **Follower X** bukan traction produk; dipakai hanya sebagai sinyal distribusi.
- **Glider 100k** adalah klaim perusahaan yang dikutip pers, bukan audit independen.
- **Deri/Zeus** adalah TVL/follower seluruh platform, bukan stock-specific.
- **ChipWorks** angka likuiditas/volume dari DexScreener saat dicek; bisa berubah cepat.
- **PIPO** angka "1 deal live + 4 in structuring" dari halaman situs, self-reported.
- **"Live on Base"** di showcase adalah status yang diisi proyek, bukan verifikasi Base.
- **Repo GitHub** dicek ukuran/last push, bukan review kode; label "stub/mock" adalah inferensi dari ukuran/aktivitas.
- **Basescan** memblokir fetch otomatis; tx diverifikasi lewat Base RPC, bukan scrape Basescan.
- **API count 236/478** berubah setiap kali Coinbase menambah token; angka ini snapshot 7 Des 2026.
- **Regulatory:** dokumen ini bukan nasihat hukum. Untuk OTC/payroll, perlu review counsel di yurisdiksi operasi.