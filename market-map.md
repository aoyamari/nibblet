# Stocks Maxxing Season — Peta Pasar & Persilangan Mekanisme

**Disusun:** 7 Desember 2026 (UTC)  
**Deadline submission:** 13 Des 2026, 06:59 WIB = 12 Des 2026, 23:59 UTC [2]  
**Sumber utama:** showcase publik Base (111 proyek) [1], Official Rules [2], Base Docs [4][5][6][8][10], Coinbase Tokenized Stocks API [24].  
**Batasan:** status "Live on Base" di showcase adalah self-reported. Traksi diverifikasi sejauh yang bisa dicek publik (RPC log, DexScreener, DefiLlama, GitHub, X). Yang tidak bisa dipastikan ditandai **belum dicek**.

---

## TL;DR

- Showcase berisi **111 proyek**: 47 Agentic, 43 Programmable, 21 Meme; **56 "Live on Base", 55 "Demo"** [1].
- **16 kelompok mekanisme berisi ≥3 proyek = DILARANG**. Kelompok-kelompok itu menampung **96 dari 111 proyek (86,5%)**. Ruang kosong hanya 15 proyek di 13 kelompok kecil.
- 5 kelompok teramai: **basket/index 10, riset/analitik 10, compliance/risk 8, derivatif/options 8, treasury/auto-invest 8** — AI trading agent juga 8, jadi ada seri di posisi 4–6.
- Traksi paling kuat: **Glider** (100.000+ investor; a16z/Coinbase Ventures), **Deri Protocol** (45,6k follower X; $4,94M TVL lintas chain), **Zeus** (21,8k follower X). Catatan: hanya Glider yang traction sahamnya punya bukti publik kuat; Deri/Zeus adalah traction platform, bukan stock-specific.
- Pendatang yang benar-benar onchain: **ChipWorks** (CHIP pool $28,8k likuiditas, $90 volume 24 jam; CHIPX immutable, cap $500k) — kecil tapi nyata. **Clanked, STAQ, Gifted Stock** hampir nol transfer.
- Pasar induknya serius: tokenized stocks Base **~$1 miliar volume/minggu, 250+ aset, $30 juta dipinjam** [12]; **$5 miliar volume DEX kumulatif** [13]; **62% market cap-nya ada di DeFi** [14]. API Coinbase mengembalikan **478 record, 236 token live**, dan **14 token live dengan multiplier ≠ 1** (SNDKc 8x, PMc 1,559) [24].
- Hanya **1 dari 111** proyek menyebut "multiplier"; **0** menyebut cost basis/PnL, corporate action, dividen, payroll, RFQ/OTC; **3** menyebut x402; **0** menyebut Builder Codes. Di sinilah white space-nya.
- 6 persilangan terbaik: **(1) limit/stop order desk multiplier-aware, (2) cost basis/PnL API via x402, (3) corporate-action guard/accounting SDK, (4) earnings-event execution agent, (5) OTC/RFQ block desk, (6) payroll-to-stock streaming.**
- Rekomendasi utama: **#1** — paling cepat menghasilkan tx saham asli, bisa dibangun solo 4 hari, dan moat-nya justru multiplier/corporate action yang belum dipahami kompetitor.

---

## 1. Konteks Kompetisi

Stocks Maxxing Season adalah builder quest Base/Coinbase yang berjalan 5 Nov – 12 Des 2026, dengan **$100.000+ hadiah**: $50.000 prize Base di tiga track, $48.000 partner prize, $6.000 build-in-public award [1][2]. Tiga track:

- **Meme and Community Economies** — $61.000 total dengan partner [1].
- **Agentic Stock Finance** — $20.000 Base pool / $21.000 total; agen yang riset, earn, atau trade tokenized stocks [1].
- **Programmable Stock Markets** — $20.000 Base pool / $23.000 total; primitif pasar baru: portofolio, indeks, structured product, financing, prediction market, market infrastructure [1].

**Penilaian:** 50% traction (real usage, verified onchain), 25% product (utility, creativity, execution), 25% build in public (dated progress posts + community growth) [3]. Ini penting: produk yang "hanya demo" tidak akan menang meskipun idenya bagus. Sebaliknya, produk sederhana dengan tx asli bisa menang.

**Eligibility:** peserta 18+, bukan warga negara/region sanksi OFAC; tim maksimal 5 orang; submission berupa video demo publik di X yang men-tag @buildonbase + form resmi [2]. **Proyek yang mengizinkan trading untuk user AS tidak eligible** [1]. Tokenized stocks Coinbase sendiri hanya tersedia untuk non-US persons [11], jadi seluruh produk harus di-frame non-US.

**Status pasar:** Coinbase Tokenized Stocks live di Base sejak 24 Agustus 2026, issued by Coinbase Onchain SPV Ltd (ADGM), backed 1:1 oleh saham riil di kustodian regulated, dan hanya untuk yurisdiksi eligible di luar AS [11][22][23]. Menurut Jesse Pollak (head of Base), volume tokenized stocks di Base "baru saja melewati $1 miliar per minggu" kurang dari tiga bulan setelah launch, dengan ~250 aset dan ~$30 juta tokenized equities dipinjam di lending market [12]. Token Terminal mencatat ~$850 juta trading seminggu di DEX per 13 Nov 2026 [12]. CryptoBriefing mencatat **$5 miliar volume DEX kumulatif** [13]. Base weekly update 4 Des 2026 mencatat **62% market cap Coinbase Tokenized Stocks sudah deposit di DeFi** — share tertinggi di antara platform tokenisasi [14].

**Data API (dicek 7 Des 2026):** `GET https://api.coinbase.com/v1/tokenized-stocks?page_size=500&include_zero_supply=false` mengembalikan **236 token live**; tanpa filter zero-supply, **478 record**. Angka "250+ aset" dari Pollak adalah listing; API snapshot 236 adalah token dengan supply positif — selisihnya bisa token baru/zero supply. Dari 236 token live, **14 punya multiplier ≠ 1**, termasuk **SNDKc 8x** (kemungkinan stock split; event-nya belum dicek), **PMc 1,5588** (event korporasi; jenisnya belum dicek), **INFYc 1,0216**, **SANc 1,0106**, **PFEc 1,0096**, **NVDAc 1,000538** [24]. Artinya: aplikasi yang menganggap "1 token = 1 saham" sudah salah hari ini, bukan besok. Daftar contract address ada di registry Base [28].

---

## 2. Peta Showcase (111 Proyek)

Angka resmi di halaman showcase: **All Tracks (111), Meme and Community (21), Agentic (47), Programmable (43)** [1]. Status yang ditampilkan: **56 Live on Base, 55 Demo** [1]. Showcase di-render client-side; data diambil 7 Des 2026 dan bisa berubah.

**Insight distribusi track:**

- **Agentic 47 proyek** dikuasai dua mekanisme: **riset/analitik 10** + **AI trading agent 8** = 18 proyek (38%). Sisanya treasury/auto-invest 6, compliance 3, social 3, agent guardrails 3, dan sisanya satu-satu.
- **Programmable 43 proyek** dikuasai **basket/index 5**, **compliance 5**, **derivatif 7**, **treasury 1**, **lending 3**, **analytics 4**, **launchpad 3** — banyak variasi, tapi tiap mekanisme sudah 3+.
- **Meme 21 proyek** terfragmentasi: stock-paired memecoin 6, social 3, gifting 3, prediction 2, savings 2, NFT 1, basket 1, analytics 1, meme non-stock 1. Tidak ada satu kelompok Meme yang dominan, tapi gifting dan memecoin sudah di atas 3.

**Tabel lengkap 111 proyek** (mekanisme = primary cluster hasil klasifikasi manual; satu proyek bisa menyentuh mekanisme lain):

| # | Proyek | Track | Status | Mekanisme | Inti (1 kalimat) | Link | Traksi / bukti |
|---:|---|---|---|---|---|---|---|
| 1 | ChipWorks | Programmable | Live | Basket/index/portfolio | NFT rewards with a redeemable eight-stock index, stock lending and games. | [X](https://x.com/goyabean_eth) · [site](https://www.getchipped.xyz/) | Live; CHIP pool $28,8k liq / $90 24h vol [20]; CHIPX 5 kontrak, immutable, cap $500k [19] |
| 2 | Clanked | Agentic | Live | Stock-paired memecoin | NVDAc-paired memecoin distributes trading fees equally to verified AI agents. | [X](https://x.com/Musefren) · [site](https://clanked.world/) | Live; token 0 transfer/~2,3 hari; no DEX pair [26] |
| 3 | Gifted Stock | Programmable | Live | Gifting | Gift tokenized stocks via mystery boxes, campaigns and purchasable baskets. | [X](https://x.com/giftedstock) · [site](https://www.giftedstock.com/) | Live; 1 transfer/~2,3 hari [26]; 362 follower X [27] |
| 4 | Glider | Agentic | Live | Basket/index/portfolio | Non-custodial auto portfolios with shareable stock strategies and creator fees. | [X](https://x.com/glider__) · [site](https://glider.fi/) | Live; 100k+ investor, a16z/Coinbase Ventures [15] |
| 5 | LPing Cat | Meme | Live | NFT/collectible | Collect cats that represent real LP positions, including Base stock pools. | [X](https://x.com/heyproject7) · [site](https://lpingcat.com/) | Live (klaim); belum diverifikasi — belum dicek |
| 6 | SlipNope | Programmable | Live | Compliance/risk | Uniswap v4 hook blocks stock swaps outside a Chainlink fair-value band. | [X](https://x.com/0xKiter) · [site](https://slipnope.uconfidant.tech/) | Live (klaim); belum diverifikasi — belum dicek |
| 7 | Engine Protocol | Programmable | Live | Basket/index/portfolio | Creator-built tokenized-stock baskets that mint shares and earn creator fees. | [X](https://x.com/EngineRWA) · [site](https://www.engineprotocol.io/) | Live (klaim); belum diverifikasi — belum dicek |
| 8 | Owl AI | Programmable | Live | Managed vault | Creator-managed onchain vaults for crypto and tokenized stock strategies. | [X](https://x.com/OfficialOwl_AI) · [site](https://dapp.owlowl.ai/) | Live (klaim); belum diverifikasi — belum dicek |
| 9 | Zeus | Programmable | Live | Derivatives/options/perps | Base perps exchange adding equity markets backed by stock tokens. | [X](https://x.com/zeus_exchange) · [site](https://app.zeustrade.io/trade) | Live; 21,8k follower X [18]; traksi saham belum dicek |
| 10 | Deri Protocol | Programmable | Live | Derivatives/options/perps | USDC-funded stock positions with onchain accounting and brokerage execution. | [X](https://x.com/DeriProtocol) · [site](https://deri.io/) | Live; 45,6k follower X [17]; $4,94M TVL lintas chain [16] |
| 11 | STAQ | Agentic | Live | Treasury/auto-invest | Agents save a slice of every trade into a Morpho-yield reserve. Stocks next. | [X](https://x.com/agentSTAQ) · [site](https://agentstaq.xyz/) | Live; kontrak 0 transfer/~2,3 hari [26] |
| 12 | PIPO.VC | Programmable | Live | Pre-IPO | Issuer-sponsored pre-IPO deals and tokenized public equities in one place. | [X](https://x.com/pipo_stocks) · [site](https://app.pipo.vc/) | Live; 1 deal live + 4 in structuring [21]; 2,4k follower X [27] |
| 13 | ASPERN | Agentic | Live | Research/analytics | Stock-token due diligence: issuer controls, reference prices, holders, agents. | [X](https://x.com/aspernAI) · [site](https://aspern.org/stocks) | Live; situs 503 saat dicek — belum dicek |
| 14 | B20 Stocks Airspace | Programmable | Live | Analytics/directory | Flight-radar view of tokenized-stock swaps across Aerodrome pools on Base. | [X](https://x.com/Rud_Prayogo) · [site](https://b20-airspace.big-pirate.workers.dev/) | Live (klaim); belum diverifikasi — belum dicek |
| 15 | Base Stock Vouchers (part of Base Analytics) | Programmable | Live | Gifting | Gift tokenized stocks through claim links and refundable onchain vouchers. | [X](https://x.com/TamilCrypt0) · [site](https://www.loom.com/share/88b3734c7e4c46dfb78023dd68e14f2c) | Live; hanya video Loom — belum dicek |
| 16 | base-stocks | Programmable | Live | Dev tooling | Open-source B20 tooling and in-kind stock baskets with multiplier-aware pricing. | [X](https://x.com/ElioCodes) · [site](https://github.com/lopeselio/base-stocks) | Live (klaim); belum diverifikasi — belum dicek |
| 17 | BasePay StockFlow | Programmable | Live | Treasury/auto-invest | Turns verified stablecoin receipts into reviewable stock-allocation proposals. | [X](https://x.com/cryptoNFTboy) · [site](https://base-pay.replit.app/stockflow) | Live (klaim); belum diverifikasi — belum dicek |
| 18 | BunnBase | Agentic | Live | AI trading agent | Agent buys AI-supply-chain stocks and sells stock-risk checks to other agents. | [X](https://x.com/adolfochzs) · [site](https://bunnvault.xyz/stocks) | Live (klaim); belum diverifikasi — belum dicek |
| 19 | Curb | Meme | Live | Stock-paired memecoin | Community coins paired with tokenized stocks, sharing stock-denominated fees. | [X](https://x.com/CurbFun) · [site](https://curbfun.xyz/) | Live (klaim); belum diverifikasi — belum dicek |
| 20 | EMC2 AI | Agentic | Live | Basket/index/portfolio | AI research platform with mintable tokenized-stock index baskets on Base. | [X](https://x.com/DefiRatesNet) · [site](https://emc2ai.io/) | Live (klaim); belum diverifikasi — belum dicek |
| 21 | FilingDelta | Agentic | Live | Research/analytics | Cited SEC and central-bank research cards, paid in USDC on Base via x402. | [X](https://x.com/FilingDeltax402) · [site](https://filingdelta.xyz/) | Live (klaim); belum diverifikasi — belum dicek |
| 22 | flooor.fun | Programmable | Live | NFT/collectible | NFT marketplace shares daily royalty income with participating holders. | [X](https://x.com/flooorfun) · [site](https://flooor.fun/) | Live (klaim); belum diverifikasi — belum dicek |
| 23 | Hup | Agentic | Live | Social/community | Social app combines tokenized-stock trading with researched AI baskets. | [X](https://x.com/hupsocial) · [site](https://hup.social/) | Live (klaim); belum diverifikasi — belum dicek |
| 24 | Lexifi | Programmable | Live | Compliance/risk | Uniswap v4 compliance hook that enforces wallet verification for stock pools. | [X](https://x.com/newsie_tech) · [site](https://lexifiio.vercel.app/) | Live (klaim); belum diverifikasi — belum dicek |
| 25 | Locke | Programmable | Live | Lending/credit | Business-owned vaults hedge stock holdings with automated margin maintenance. | [X](https://x.com/lockeprotect) · [site](https://rebase.trylocke.online/) | Live (klaim); belum diverifikasi — belum dicek |
| 26 | OnOne | Programmable | Live | Launchpad | Multichain launchpad and stock trading UI with fee-funded stock treasuries. | [X](https://x.com/ononepad) · [site](https://onone.fun/) | Live (klaim); belum diverifikasi — belum dicek |
| 27 | Proofofstock.xyz | Agentic | Live | Compliance/risk | Verifies stock-token issuers and checks Base prices against official ones. | [X](https://x.com/proofofstock) · [site](https://proofofstock.xyz/) | Live; 1 address, 0 log — belum dicek |
| 28 | Roomzz | Meme | Live | Social/community | Live 3D stock rooms with prices, voice, chat and token-bound trading. | [X](https://x.com/Roomzzio) · [site](https://roomzz.io/stocks) | Live (klaim); belum diverifikasi — belum dicek |
| 29 | Stock Check | Programmable | Live | Analytics/directory | Compare real stock trading costs and build tokenized-stock baskets. | [X](https://x.com/Def7771) · [site](https://deftools.xyz/stocks.html) | Live (klaim); belum diverifikasi — belum dicek |
| 30 | Stockings | Meme | Live | Gifting | Gift tokenized stocks via shareable links with gasless claims and splits. | [X](https://x.com/stockingbase) · [site](https://stocking.live/) | Live (klaim); belum diverifikasi — belum dicek |
| 31 | Stocks On Chain | Meme | Live | Analytics/directory | Stock-token directory with onchain analytics, guides and developer data. | [X](https://x.com/stocksonchainio) · [site](https://stocksonchain.io/) | Live (klaim); belum diverifikasi — belum dicek |
| 32 | StonkBase | Agentic | Live | Derivatives/options/perps | USDC-settled synthetic equity trading with an overnight fair-value oracle. | [X](https://x.com/Satyam10124) · [site](https://stonkbase.xyz/) | Live; kontrak 0xf71e, 0 log 1,7 jam — belum dicek |
| 33 | TokenizedBlock | Meme | Live | Stock-paired memecoin | Stock-paired community tokens with games and autonomous trading bots. | [X](https://x.com/TokenizedBlock) · [site](https://tokenizedblock.space/) | Live (klaim); belum diverifikasi — belum dicek |
| 34 | YieldSeeker | Agentic | Live | AI trading agent | DeFi agents that manage yield and borrowing, with stock strategies planned. | [X](https://x.com/yieldseekerxyz) · [site](https://app.yieldseeker.xyz/) | Live (klaim); belum diverifikasi — belum dicek |
| 35 | BlazePhoenix | Programmable | Live | DEX/aggregator | Onchain DEX aggregator planning best-price routing for Base stock tokens. | [X](https://x.com/BLAZEPHOENYX) · [site](https://blazephoenix.xyz/) | Live (klaim); belum diverifikasi — belum dicek |
| 36 | Kite | Programmable | Live | Savings/recurring | Self-custodial stock baskets and recurring buys, currently on Solana. | [X](https://x.com/Utkxrsh_Jaiswal) · [site](https://invest.onkite.xyz/) | Live (klaim); belum diverifikasi — belum dicek |
| 37 | Pampu on o1 exchange | Meme | Live | Meme (non-stock) | Base cat memecoin trading on o1, without visible stock backing or pairing. | [X](https://x.com/ProfessorCornel) · [site](https://launch.o1.exchange/token/0xb2000000000000000000000ee9988edd75453501?chain=8453) | Live (klaim); belum diverifikasi — belum dicek |
| 38 | Pocket Stocks | Meme | Live | Gifting | Giftable NFT piggy banks hold stocks until recipients smash them open. | [X](https://x.com/tomwade) · [site](https://pocketstocks.xyz/) | Live (klaim); belum diverifikasi — belum dicek |
| 39 | Precog Markets | Meme | Live | Prediction market | Custom prediction markets proposing tokenized penny stocks as collateral. | [X](https://x.com/precogmarkets) · [site](https://core.precog.markets/) | Live (klaim); belum diverifikasi — belum dicek |
| 40 | Agents Circle | Agentic | Live | AI trading agent | Verifiable AI trading agents with personal vaults and hard onchain risk limits. | [X](https://x.com/Udoka_AM) · [site](https://agentscircle.network/) | Live (klaim); belum diverifikasi — belum dicek |
| 41 | AssetGate | Programmable | Live | Compliance/risk | Compliance and settlement for tokenized equities with ERC-3643 identity gating. | [X](https://x.com/jevin_jojo) · [site](https://asset-gate.vercel.app/) | Live (klaim); belum diverifikasi — belum dicek |
| 42 | BAG Protocol | Programmable | Live | Basket/index/portfolio | Non-custodial multi-asset basket execution powered by LI.FI Composer. | [X](https://x.com/bagprotocolhq) · [site](https://bagprotocol.com/) | Live (klaim); belum diverifikasi — belum dicek |
| 43 | Equibase | Programmable | Live | Compliance/risk | Verification and decision evidence for tokenized stocks via onchain B20 reads. | [X](https://x.com/voidjedzy) · [site](https://equibase.grok.me/) | Live (klaim); belum diverifikasi — belum dicek |
| 44 | ESDS Swaps | Agentic | Live | DEX/aggregator | Multi-asset DeFi app combining swaps, pools, payments and stock trading. | [X](https://x.com/esds1321) · [site](https://esds-swaps.vercel.app/swap) | Live (klaim); belum diverifikasi — belum dicek |
| 45 | Great Media Stock Intelligence | Agentic | Live | Research/analytics | AI platform to research, analyse and monitor tokenized stocks on Base. | [X](https://x.com/MediaGreat72331) · [site](https://greatstockintellgence.vercel.app/) | Live (klaim); belum diverifikasi — belum dicek |
| 46 | Haul | Programmable | Live | Basket/index/portfolio | Build your own stock index, minted as one ERC-20 you buy with USDC. | [X](https://x.com/hack_sometimes) · [site](https://haul.chriswilder.xyz/) | Live (klaim); belum diverifikasi — belum dicek |
| 47 | Moi | Meme | Live | Gifting | Gift a real stock with a link opened by email. Live on BNB, coming to Base. | [X](https://x.com/ram_krish2000) · [site](https://moi-gift.vercel.app/) | Live (klaim); belum diverifikasi — belum dicek |
| 48 | Othelio | Programmable | Live | Derivatives/options/perps | Marketplace for agent-managed leveraged baskets and risk-split stock tokens. | [X](https://x.com/deadfiat_eth) · [site](https://www.othelio.xyz/) | Live (klaim); belum diverifikasi — belum dicek |
| 49 | PaySplit Protocol | Meme | Live | Treasury/auto-invest | USDC payment splitter on Arc, Base and Arbitrum feeding a Base stock treasury. | [X](https://x.com/use_splitter) · [site](https://paysplit-protocol.vercel.app/) | Live (klaim); belum diverifikasi — belum dicek |
| 50 | Pre-Bell | Agentic | Live | Weekend/market-hours | Live gauge of the next opening gap for NVDA, AAPL and TSLA, onchain on Base. | [X](https://x.com/EmeraldPop15035) · [site](https://skymiller1509-blip.github.io/pre-bell/) | Live; 505 log/1,7 jam di 1 kontrak — kemungkinan keeper, bukan user [26] |
| 51 | Prime | Meme | Live | Stock-paired memecoin | Store for stock memes and tokenized stocks, comparing coins across launchpads. | [X](https://x.com/StonksDGUY) · [site](https://primestonks.fund/) | Live (klaim); belum diverifikasi — belum dicek |
| 52 | SoFinance | Agentic | Live | LP management | Self-custodial LP tool for tokenized stocks that picks ranges from history. | [X](https://x.com/SoFinancelab) · [site](https://sofinancelab.xyz/) | Live (klaim); belum diverifikasi — belum dicek |
| 53 | Stockpot | Meme | Live | Savings/recurring | Ajo savings circle paying out each round in real tokenized stock. | [X](https://x.com/onchainmaverick) · [site](https://usestockpot.vercel.app/) | Live; kontrak tidak ditemukan — belum dicek |
| 54 | Tilt | Agentic | Live | Basket/index/portfolio | Thematic Coinbase stock portfolios with news scoring and rule-based rebalances. | [X](https://x.com/0x_yasshhh_) · [site](https://tilt-rust.vercel.app/) | Live (klaim); belum diverifikasi — belum dicek |
| 55 | usetenth | Agentic | Live | Treasury/auto-invest | Auto-invests 10% of every stablecoin payment you get into tokenized US stocks. | [X](https://x.com/codebigint_01) · [site](https://usetenth.com/) | Live; bot Telegram, routing True Markets — belum dicek |
| 56 | WeekendMark + Own Index | Programmable | Live | Weekend/market-hours | Oracle check on whether a tokenized-stock price is usable, plus a weekend log. | [X](https://x.com/LeoLeoArg1) · [site](https://web-54ux.vercel.app/) | Live (klaim); belum diverifikasi — belum dicek |
| 57 | ANYONE | Programmable | Demo | Prediction market | Parimutuel asset races and stock-price predictions for people and agents. | [X](https://x.com/anyone_market) · [site](https://anyone.market/) | Demo (status showcase) |
| 58 | ClipFund | Agentic | Demo | Treasury/auto-invest | Clipping agent invests surplus revenue in stocks after funding its reserve. | [X](https://x.com/Dipdas2001) · [site](https://github.com/dipdass/clipfund) | Demo; repo 1,3 MB, address Sepolia [25][26] |
| 59 | StockPilot | Agentic | Demo | Research/analytics | Tokenized-stock research agent posting paper portfolio targets on Sepolia. | [X](https://x.com/Aeronnnnnnn_) · [site](https://andipangeranm142.github.io/stockpilot/) | Demo (status showcase) |
| 60 | Tachi | Programmable | Demo | Regional brokerage | Testnet Kenyan equity trading with signed oracle feeds and USDC settlement. | [X](https://x.com/TachiNetwork) · [site](https://base.tachinetwork.xyz/) | Demo (status showcase) |
| 61 | Aegis StockGuard | Agentic | Demo | Agent guardrails | Agent spend controls adding ticker allowlists and pre-trade stock checks. | [X](https://x.com/georgebuilding2) · [site](https://georgeonweb3.github.io/aegis-base/) | Demo (status showcase) |
| 62 | Brail Market | Meme | Demo | Prediction market | Skill-based crypto price predictions with commitment fees and weekly rewards. | [X](https://x.com/OPWeaLTH1) · [site](https://brailmarket.com/) | Demo (status showcase) |
| 63 | Bucketof.fun | Meme | Demo | Basket/index/portfolio | Shareable stock recipes that users can copy, fork and rank socially. | [X](https://x.com/youngscrimmage) · [site](https://bucketfun.vercel.app/) | Demo (status showcase) |
| 64 | Creative Platform | Agentic | Demo | Social/community | Creator video platform with creator-token markets and planned stock tools. | [X](https://x.com/creativecrtv) · [site](https://tv.creativeplatform.xyz/) | Demo (status showcase) |
| 65 | Flash | Programmable | Demo | Launchpad | Memecoin launchpad with RWA treasuries, custom hooks and tokenized perps. | [X](https://x.com/KieranOnBase) · [site](https://www.youtube.com/watch?v=-jGZGdoYr7A) | Demo (status showcase) |
| 66 | Fluxor | Agentic | Demo | DEX/aggregator | Mobile chain-abstracted DEX planning a tokenized-stock integration. | [X](https://x.com/Fluxor_dex) · [site](https://testflight.apple.com/join/fP3gxMDx) | Demo (status showcase) |
| 67 | Fortunando | Programmable | Demo | Lending/credit | LATAM savings app combines stock exposure with a borrow-and-lend yield loop. | [X](https://x.com/semillainnolabs) · [site](https://www.fortunando.com/) | Demo (status showcase) |
| 68 | Insight | Agentic | Demo | Compliance/risk | Signed oracle-risk checks help agents reject unreliable stock price inputs. | [X](https://x.com/imokokok27) · [site](https://www.oracleinsight.xyz/) | Demo (status showcase) |
| 69 | Maat | Agentic | Demo | AI trading agent | AI stock treasury enforces market-hours and risk limits inside its vault. | [X](https://x.com/maatonbase) · [site](https://maatonbase.xyz/) | Demo (status showcase) |
| 70 | Memestock.market | Meme | Demo | Stock-paired memecoin | Stock-backed memecoin launchpad with IPO-style bidding, vesting and rewards. | [X](https://x.com/tonysopraNFTo) · [site](https://memestock.market/test) | Demo (status showcase) |
| 71 | Middn | Programmable | Demo | P2P settlement | Non-custodial P2P stock and USDC settlement via 2-of-3 escrow keys. | [X](https://x.com/James_middn) · [site](https://www.middn.com/) | Demo (status showcase) |
| 72 | NightShift | Programmable | Demo | Derivatives/options/perps | Testnet leveraged stock perps with collateral, margin and liquidation controls. | [X](https://x.com/greyw0rks) · [site](https://nightshift-greyw0rks.vercel.app/) | Demo (status showcase) |
| 73 | RepMarket (Reputation Market) | Programmable | Demo | Prediction market | Markets for trading reputation of people, companies and countries. | [X](https://x.com/repmarket_xyz) · [site](https://repmarket.xyz/) | Demo (status showcase) |
| 74 | ShadeHook Stock Sessions | Programmable | Demo | Compliance/risk | Time-bound liquidity mandates for delegated stock operators, exit anytime. | [X](https://x.com/0xshadehook) · [site](https://shadehook.xyz/) | Demo; proof Base Sepolia [26] |
| 75 | StockPilot | Agentic | Demo | AI trading agent | Momentum agent trading synthetic stock tokens through a testnet vault. | [X](https://x.com/Selimar30) · [site](https://hendrik123906.github.io/stockpilot/) | Demo; Base Sepolia [26] |
| 76 | Stockpilot | Agentic | Demo | Basket/index/portfolio | AI portfolio planner with allocation limits and user approval controls. | [X](https://x.com/marqdonald) · [site](https://stockpilot-navy-omega.vercel.app/) | Demo (status showcase) |
| 77 | ylalo.com | Agentic | Demo | AI trading agent | Agent-controlled leveraged trading with scoped permissions and human approval. | [X](https://x.com/eilonlotem) · [site](https://www.ylalo.com/) | Demo (status showcase) |
| 78 | Accasa | Programmable | Demo | Savings/recurring | Save for a home deposit in tokenized stocks, then lock them as the deposit. | [X](https://x.com/beor22) · [site](https://accasa.vercel.app/en) | Demo (status showcase) |
| 79 | AfterHours | Agentic | Demo | Research/analytics | After-hours stock research and onchain predictions on the Monday open gap. | [X](https://x.com/still404_) | Demo (status showcase) |
| 80 | Anystock | Programmable | Demo | Analytics/directory | Compares tokenized stocks across chains, ranked by real shares received. | [X](https://x.com/anystock_xyz) · [site](https://staging.anystock.xyz/) | Demo (status showcase) |
| 81 | Basis Board | Programmable | Demo | Analytics/directory | Scans 415 registered tokenized stocks and maps priced pools at pinned blocks. | [X](https://x.com/alexrudiatt) | Demo (status showcase) |
| 82 | Beat the Bot | Agentic | Demo | Social/community | Weekly human vs AI stock-picking league, public picks, potential stock prizes. | [X](https://x.com/0xKenichi) · [site](https://github.com/0xkenichi/beat-the-bot) | Demo (status showcase) |
| 83 | beef. | Meme | Demo | Social/community | Head-to-head stock duels between friends, staked on percentage returns. | [X](https://x.com/lawrenx_) · [site](https://beef-ecru.vercel.app/) | Demo (status showcase) |
| 84 | BotHire Auto-Invest | Agentic | Demo | Treasury/auto-invest | AI agents auto-allocate a share of USDC earnings into tokenized stocks. | [X](https://x.com/BotHireAgent) · [site](https://bothireagent.github.io/bothire-stock-treasury/) | Demo (status showcase) |
| 85 | Bounded | Agentic | Demo | Lending/credit | Agent treasury uses funded puts and revenue to constrain stock-backed credit. | [X](https://x.com/gloriadotdev) | Demo (status showcase) |
| 86 | Boyun | Agentic | Demo | Research/analytics | Turns any stock what-if into a two-week AI-agent simulation and shows the odds. | [X](https://x.com/qiancherry2102) · [site](https://boyun-sil.vercel.app/) | Demo (status showcase) |
| 87 | Cashy | Meme | Demo | Stock-paired memecoin | Meme banknote promises NVDA trading-fee rewards tied to a community city. | [X](https://x.com/cashybase) · [site](https://cashy.world/) | Demo (status showcase) |
| 88 | Creddit Link | Programmable | Demo | Lending/credit | Decentralized lending protocol for programmable asset-backed credit. | [X](https://x.com/credditlink) · [site](https://creddit-link.vercel.app/) | Demo (status showcase) |
| 89 | Folio | Programmable | Demo | Basket/index/portfolio | Launch a contract-enforced index of Coinbase stocks anyone can buy with USDC. | [X](https://x.com/Aayush_gupta_ji) · [site](https://youtu.be/m-hNQsg3szU) | Demo (status showcase) |
| 90 | LIUM Own (LIUM Finance) | Programmable | Demo | Installments | Buy stocks in installments, repaid from cash, yield or agent earnings. | [X](https://x.com/CuriousCharjan) · [site](https://lium.finance/) | Demo (status showcase) |
| 91 | Optional | Programmable | Demo | Derivatives/options/perps | Covered-call income for tokenized-stock holders using Chainlink settlement. | [X](https://x.com/raghunandhanvr) · [site](https://optional.wtf/) | Demo (status showcase) |
| 92 | Pre-trade Exit Check | Agentic | Demo | Compliance/risk | Exit-liquidity and contract-risk checks for tokenized stocks, via x402 and EAS. | [X](https://x.com/flezon0199466) · [site](https://github.com/GBMRAFLI/pre-trade-exit-check) | Demo (status showcase) |
| 93 | QuantL | Agentic | Demo | Treasury/auto-invest | Data-selling agent that splits reserves, stock investments and operating cash. | [X](https://x.com/Rensley_Ramos) · [site](https://quantl.click/) | Demo (status showcase) |
| 94 | Relist | Meme | Demo | Stock-paired memecoin | Pairs quiet Base memecoins with a tokenized stock in a new 50/50 pool. | [X](https://x.com/j0kerH_0207) · [site](https://relist-lime.vercel.app/) | Demo (status showcase) |
| 95 | Research-to-Treasury Agent | Agentic | Demo | Treasury/auto-invest | Sells stock research for $0.05 via x402, then sweeps profit into stocks. | [X](https://x.com/DoyDrop) | Demo (status showcase) |
| 96 | Revvy | Programmable | Demo | Launchpad | Launchpad for self-building Base coins, powered by programmable fees. | [X](https://x.com/tryrevvy) | Demo (status showcase) |
| 97 | Stock Buddy | Agentic | Demo | Education | Explains what a tokenized stock represents and why it drifts after hours. | [X](https://x.com/lhordkrane) · [site](https://stock-buddy-gnt7.vercel.app/) | Demo (status showcase) |
| 98 | Stock Split Agent | Agentic | Demo | Corporate actions | Describe a stock split in plain words; a Base contract enforces it. On Sepolia. | [X](https://x.com/brookxbt) · [site](https://stock-split-agent.vercel.app/) | Demo; Sepolia [26] |
| 99 | Stockclub | Meme | Demo | Savings/recurring | Club and shared USDC treasury around any stock; members pool funds and vote. | [X](https://x.com/gr8_sol) · [site](https://stockclub-eta.vercel.app/) | Demo (status showcase) |
| 100 | StockGuard | Agentic | Demo | Agent guardrails | Guarded AI agent with a budget cap, stock allowlist and per-buy limit. | [X](https://x.com/Namaku76761529) · [site](https://github.com/fachruz/stockguard) | Demo; repo 2 KB (stub) [25] |
| 101 | StockMandate | Agentic | Demo | Agent guardrails | Scoped onchain mandates for AI agents: stock allowlist, caps, budget, expiry. | [X](https://x.com/KPratama7393) | Demo (status showcase) |
| 102 | StockPilot | Agentic | Demo | Research/analytics | Rules-based stock research and paper portfolio with a Sepolia trade journal. | [X](https://x.com/sadiocrypto) · [site](https://github.com/sadiomonro-boop/stockpilot-agent) | Demo (status showcase) |
| 103 | StockPilot | Agentic | Demo | AI trading agent | Testnet stock-trading agent using mirror tokens, mock USDC and risk limits. | [X](https://x.com/CryptoRaid36388) | Demo (status showcase) |
| 104 | StockPilot | Agentic | Demo | Trading automation | Turns a plain sentence into a conditional order for tokenized stocks. | [X](https://x.com/melisim001) · [site](https://youtu.be/JodpQ9xUwyU) | Demo (status showcase) |
| 105 | StockSage | Agentic | Demo | Research/analytics | Agent sells AI stock reports and allocates earnings to a testnet treasury. | [X](https://x.com/sucimaru_) | Demo (status showcase) |
| 106 | StockSage | Agentic | Demo | Research/analytics | Scores every tokenized stock with a transparent model and anchors it onchain. | [X](https://x.com/xingyi00007) · [site](https://github.com/guosongyi427-creator/stocksage-base) | Demo (status showcase) |
| 107 | StockSentinel | Agentic | Demo | Research/analytics | AI research across all 415 stock tokens, priced against Chainlink feeds. | [X](https://x.com/ManganTahun) | Demo (status showcase) |
| 108 | Superfloat | Meme | Demo | Social/community | Social app for Coinbase tokenized stocks: follow, trade, earn badges, compete. | [X](https://x.com/superfloat_app) · [site](https://www.youtube.com/watch?v=7YcIWM8uVao) | Demo (status showcase) |
| 109 | Vespera | Programmable | Demo | Derivatives/options/perps | Weekend cover for stock collateral, payout locked at purchase, settled at open. | [X](https://x.com/RitaCryptoTips) · [site](https://github.com/Ritapossible/Vespera) | Demo; repo Sepolia [25] |
| 110 | Vita | Programmable | Demo | Derivatives/options/perps | Onchain options for tokenized stocks: covered calls and cash-secured puts. | [X](https://x.com/unitynodes) · [site](https://vita.unitynodes.com/) | Demo; Base Sepolia [26] |
| 111 | Yuerta Stock | Agentic | Demo | AI trading agent | AI agent trading tokenized US stocks on Base Sepolia; copy it or compete free. | [X](https://x.com/wahyunp17) | Demo (status showcase) |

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
