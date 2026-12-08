---

## 3. Kelompok Mekanisme & Daftar DILARANG

Klasifikasi dilakukan manual dari 111 deskripsi showcase (satu proyek = satu mekanisme primer; proyek bisa menyentuh mekanisme lain). Aturan main: **kelompok dengan ≥3 proyek masuk DILARANG** — jangan bangun produk yang bersaing langsung di kelompok itu.

### 3.1 Enam belas kelompok DILARANG (≥3 proyek)

| # | Kelompok mekanisme | Jumlah | Proyek (contoh / anggota) | Putusan |
|---:|---|---:|---|---|
| 1 | **Basket / index / portfolio builder** | 10 | ChipWorks, Glider, Engine Protocol, EMC2 AI, BAG Protocol, Haul, Tilt, Bucketof.fun, Stockpilot (#76), Folio | **DILARANG** |
| 2 | **Riset / analitik saham (AI research)** | 10 | ASPERN, FilingDelta, Great Media Stock Intelligence, StockPilot (#59), AfterHours, Boyun, StockPilot (#102), StockSage (#105), StockSage (#106), StockSentinel | **DILARANG** |
| 3 | **Compliance / risk / verification** | 8 | SlipNope, Lexifi, Proofofstock, AssetGate, Equibase, Insight, ShadeHook, Pre-trade Exit Check | **DILARANG** |
| 4 | **Derivatif / options / perps** | 8 | Zeus, Deri Protocol, StonkBase, Othelio, NightShift, Optional, Vespera, Vita | **DILARANG** |
| 5 | **Treasury / auto-invest (fee/revenue → stocks)** | 8 | STAQ, BasePay StockFlow, PaySplit, usetenth, ClipFund, BotHire, QuantL, Research-to-Treasury | **DILARANG** |
| 6 | **AI trading agent / managed vault** | 8 | BunnBase, YieldSeeker, Agents Circle, Maat, StockPilot (#75), ylalo, StockPilot (#103), Yuerta Stock | **DILARANG** |
| 7 | **Stock-paired memecoin** | 7 | Clanked, Curb, TokenizedBlock, Prime, Memestock.market, Cashy, Relist | **DILARANG** |
| 8 | **Social / community / league** | 6 | Hup, Roomzz, Creative Platform, Beat the Bot, beef., Superfloat | **DILARANG** |
| 9 | **Gifting / vouchers / gift links** | 5 | Gifted Stock, Base Stock Vouchers, Stockings, Pocket Stocks, Moi | **DILARANG** |
| 10 | **Analytics / directory / screener** | 5 | B20 Stocks Airspace, Stock Check, Stocks On Chain, Anystock, Basis Board | **DILARANG** |
| 11 | **Lending / credit / stock-backed borrowing** | 4 | Locke, Fortunando, Bounded, Creddit Link | **DILARANG** |
| 12 | **Savings / recurring buy / club** | 4 | Kite, Stockpot, Accasa, Stockclub | **DILARANG** |
| 13 | **Prediction market** | 4 | Precog Markets, ANYONE, Brail Market, RepMarket | **DILARANG** |
| 14 | **Launchpad (token launch)** | 3 | OnOne, Flash, Revvy | **DILARANG** |
| 15 | **DEX / aggregator / swap UI** | 3 | BlazePhoenix, ESDS Swaps, Fluxor | **DILARANG** |
| 16 | **Agent guardrails / spend controls** | 3 | Aegis StockGuard, StockGuard, StockMandate | **DILARANG** |

**Total proyek di 16 kelompok DILARANG: 96 dari 111 (86,5%).** Sisanya 15 proyek di 13 kelompok kecil:

| Kelompok (≤2 proyek) | Jumlah | Proyek |
|---|---:|---|
| NFT / collectible | 2 | LPing Cat, flooor.fun |
| Weekend / market-hours pricing | 2 | Pre-Bell, WeekendMark |
| Managed vault (creator/AI) | 1 | Owl AI |
| Pre-IPO | 1 | PIPO.VC |
| Dev tooling | 1 | base-stocks |
| Meme non-stock | 1 | Pampu |
| LP management | 1 | SoFinance |
| Regional brokerage | 1 | Tachi |
| P2P settlement | 1 | Middn |
| Installments | 1 | LIUM |
| Education | 1 | Stock Buddy |
| Corporate actions | 1 | Stock Split Agent |
| Trading automation | 1 | StockPilot (#104) |

### 3.2 Lima kelompok paling ramai

1. **Basket/index/portfolio — 10 proyek.** Ini mekanisme paling padat di Programmable; sudah ada yang immutable, reviewed, auto-rebalancing (ChipWorks CHIPX), yang punya 100k user (Glider), dan yang punya creator fee (Engine/Glider). Jangan bangun index/basket generik.
2. **Riset/analitik — 10 proyek.** Semua Agentic. Sudah ada due diligence (ASPERN), SEC filing cards (FilingDelta), price verification (Proofofstock), gap gauge (Pre-Bell), what-if simulation (Boyun), scoring (StockSage), dan research marketplace via x402 (FilingDelta/Research-to-Treasury). Jangan bangun "AI research agent" generik.
3. **Compliance/risk — 8 proyek.** Sudah ada Uniswap v4 fair-price hook (SlipNope), KYC hook (Lexifi), ERC-3643 gating (AssetGate), B20 read verification (Equibase), oracle-risk checks (Insight), delegated liquidity mandates (ShadeHook), exit-liquidity checks (Pre-trade Exit Check). Jangan bangun "compliance layer" generik.
4. **Derivatif/options/perps — 8 proyek.** Covered calls (Optional, Vita), weekend cover (Vespera), leveraged baskets (Othelio), perps (Zeus, Deri, NightShift), synthetic equity (StonkBase). Jangan bangun options/perp desk generik.
5. **Treasury/auto-invest — 8 proyek.** "Save a slice of every trade/revenue into stocks" sudah dilakukan STAQ, ClipFund, BotHire, QuantL, PaySplit, usetenth, BasePay, Research-to-Treasury. Jangan bangun "fee/revenue auto-invest" generik.

**Catatan:** AI trading agent (8) dan kelompok di atas berbagi posisi 4–6; kalau dihitung sebagai satu keluarga "agentic trading", jumlahnya 16 dan makin padat. Yang penting: **Agentic track bukan tempat untuk agen trading/research generik** — 18 dari 47 proyek sudah di sana.

---

## 4. Audit Traksi: Siapa yang Benar-benar Onchain, Siapa yang Cuma Demo

### 4.1 Metode

1. **Scrape showcase** 111 baris (nama, handle X, deskripsi, track, status, link) dari halaman [1].
2. **Crawl 96 situs** yang bisa di-fetch (10 proyek hanya punya X; 5 hanya YouTube/Loom). Ekstrak address `0x...`, link Basescan, teks status.
3. **Scan 127 address unik non-B20** dengan Base RPC `eth_getLogs` di `base-rpc.publicnode.com`: window **3.000 blok terakhir (~1,7 jam)** untuk semua address; window **100.000 blok (~2,3 hari)** untuk address kunci (Clanked, Gifted, STAQ, NVDAc). Ini menghindari counters Blockscout yang ternyata rusak (USDC pun tampil 0) [26].
4. **DexScreener** untuk likuiditas/volume token proyek [20]; **DefiLlama** untuk TVL [16]; **GitHub API** untuk ukuran/last push repo [25]; **FxTwitter** untuk follower X (58 dari 111 handle ditemukan) [27].
5. **Review manual** 111 deskripsi untuk klasifikasi mekanisme dan cek bahasa "planned/coming soon/testnet".

**Keterbatasan:** "0 log dalam 1,7 jam" bukan berarti proyek mati — bisa saja aktivitasnya lebih lama. Untuk tiga proyek yang paling mencurigakan (Clanked, Gifted, STAQ) plus NVDAc, dicek window 2,3 hari. Address yang diekstrak dari HTML juga bisa berupa factory yang belum dipakai, bukan kontrak produk. Semua angka di bawah adalah **lower bound**, bukan vonis final. Hasil scan 1,7 jam: hanya kontrak Pre-Bell yang menunjukkan log signifikan (505/165/50); satu address infra punya 7 log; sisanya 0. **Basescan memblokir fetch otomatis (Cloudflare 403)**, jadi tx diverifikasi lewat Base RPC yang membaca chain yang sama; halaman Basescan tetap bisa dibuka manual. **Repo GitHub dicek ukuran/last push, bukan audit kode** — "mock" di sini disimpulkan dari ukuran/aktivitas, bukan review baris kode.

### 4.2 Tiga proyek dengan traksi paling kuat

| Rank | Proyek | Bukti | Caveat |
|---:|---|---|---|
| 1 | **Glider** | 100.000+ investor telah trading di platform; backed by a16z, Coinbase Ventures, Uniswap, GSR; Bitwise meluncurkan Automated Token Portfolios di Glider (Agustus 2026); platform global investing untuk tokenized stocks diumumkan 12 Nov 2026 [15]. Situs: "Trusted by 100,000+ investors" [15]. | 100k adalah **cumulative platform users**, bukan stock-specific; AUM tidak diungkap. Tetap distribusi terkuat di showcase. |
| 2 | **Deri Protocol** | 45.589 follower X [17]; DefiLlama: Deri V4 TVL **$4,94 juta** lintas 12 chain termasuk Base [16]; protokol derivatif sejak 2021. | TVL/volume **stock-specific di Base belum dicek**; angka TVL adalah seluruh protokol. |
| 3 | **Zeus** | 21.775 follower X [18]; Base perps exchange yang menambahkan equity market backed by stock tokens [1]. | Traksi saham **belum dicek**; DefiLlama "ZEUS" di Base ~$2,9k — kemungkinan protokol berbeda, jangan dijadikan bukti. |

**Kenapa bukan ChipWorks?** ChipWorks adalah pendatang stock-native dengan bukti onchain paling konkret: CHIP pool **$28.819 likuiditas / $90,15 volume 24 jam** (DexScreener, 7 Des) [20], CHIPX index dengan 5 kontrak, immutable vault, cap $500k, multiple rounds of independent review (klaim whitepaper) [19]. Tapi volume $90/hari bukan "traction kuat" — ini produk nyata yang belum menemukan user. Glider/Deri/Zeus menang distribusi, bukan produk saham.

### 4.3 Bukti onchain proyek lain (yang bisa dicek)

| Proyek | Klaim showcase | Bukti yang ditemukan | Verdict |
|---|---|---|---|
| **ChipWorks** | NFT rewards + 8-stock index + lending | CHIP pool $28,8k liq / $90 24h; CHIPX vault + 4 helper contracts; cap $500k; review claim [19][20] | **Live, nyata, kecil** |
| **Pre-Bell** | Live gauge opening gap NVDA/AAPL/TSLA | 3 kontrak dengan **505 / 165 / 50 log** dalam 1,7 jam; pola updater, bukan user [26] | **Live, kemungkinan keeper** |
| **Gifted Stock** | Gift stocks via mystery boxes | 1 transfer dalam ~2,3 hari; 362 follower X [26][27] | **Live, hampir nol** |
| **Clanked** | NVDAc-paired memecoin, fees ke AI agents | Token `0xa2de...` **0 transfer/~2,3 hari**; tidak ada pair DexScreener [26] | **Live, tidak ada likuiditas** |
| **STAQ** | Agents save slice into Morpho | 12 address, **0 transfer/~2,3 hari** [26] | **Live, belum dipakai** |
| **PIPO.VC** | Pre-IPO + tokenized equities | 1 deal live (XCF/SAFX) + 4 in structuring; 2.428 follower X [21][27] | **Early** |
| **base-stocks** | Open-source B20 tooling + baskets | Repo GitHub 223 KB, 0 star, last push 5 Nov 2026 [25] | **Dev tooling, bukan produk** |
| **StockGuard** | Guarded AI agent | Repo **2 KB** — praktis stub [25] | **Demo** |
| **ShadeHook** | Time-bound liquidity mandates | Proof di Base Sepolia, bukan mainnet [26] | **Demo** |
| **Vita** | Options on 5 stocks | Base Sepolia, faucet di UI [26] | **Demo** |
| **StockPilot (#75)** | Momentum agent | UI berlabel "LIVE — Base Sepolia Chain 84532" [26] | **Demo** |
| **ClipFund** | Clipping agent invests surplus | Repo 1,3 MB, address Sepolia [25][26] | **Demo** |

**Pola demo yang berulang (55 proyek):** paper portfolio, mock USDC, "Base Sepolia" di UI, "planned/coming soon", repo 0 star/2 KB, video Loom/YouTube tanpa app. Ini bukan cacat — banyak yang memang submissions awal — tapi untuk 50% traction, mereka bukan pesaing utama.

### 4.4 Implikasi untuk strategi

- **Jangan lawan distribusi.** Glider punya 100k user; Deri/Zeus punya 20–45k follower. Produk baru tidak akan menang di "jumlah user" dalam 5 hari. Menangnya di **tx per user** dan **niche yang belum dilayani**.
- **Status "Live" bukan bukti.** 56 proyek mengklaim live; hanya segelintir yang menunjukkan kontrak dengan aktivitas. Judge yang teliti akan membedakan.
- **Builder Codes adalah low-hanging fruit.** **0 dari 111 deskripsi** menyebut Builder Codes [1]; padahal Base menyediakan ERC-8021 suffix untuk atribusi onchain dan dashboard traction [8]. Pasang Builder Code di semua tx sejak hari pertama — ini membuat "traction" lo bisa diverifikasi, bukan cuma diklaim.
- **x402 masih sepi.** Hanya 3 proyek menyebut x402 (FilingDelta, Pre-trade Exit Check, Research-to-Treasury) [1]. Untuk produk data/agent, x402 adalah cara cepat menghasilkan tx USDC tanpa billing.
- **Multiplier adalah blind spot.** Hanya 1 proyek menyebut "multiplier" (base-stocks) [1], padahal 14 dari 236 token live sudah punya multiplier ≠ 1 [24]. Siapa pun yang membangun order/portfolio/accounting tanpa multiplier akan salah harga.
- **Pasar induknya hidup.** NVDAc saja punya **17.900 Transfer log dalam ~2,3 hari** [26]. Jadi masalahnya bukan pasar sepi; masalahnya proyek baru tidak menangkap flow itu.