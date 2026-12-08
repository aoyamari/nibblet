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