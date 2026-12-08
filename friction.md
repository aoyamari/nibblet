# Friction log: Stocks Maxxing Season (Base), primitif sponsor

Dites: 2026-12-07, 19:21–19:35 UTC (Senin, **pasar AS lagi buka**).
Bukti mentah ada di `~/stocksmaxxing/evidence/`, script ada di `~/stocksmaxxing/lab/`.
Wallet testnet: `0xfb2594F5B5514b862aBCE8E5FbCdC3774150584b`. Key-nya ada di `~/stocksmaxxing/.env` (chmod 600, nggak pernah di-print).

**Batasan penting:** semua faucet Base Sepolia butuh login, form, atau API key (lihat F15), jadi wallet ini **belum ada dananya** dan **belum ada tx hash testnet**.
Penggantinya:
- Transaksi testnet dibuktikan pakai `eth_simulateV1` di `https://sepolia.base.org`. Ini eksekusi beneran di state Sepolia, tapi nggak di-broadcast.
- Data mainnet cuma dibaca lewat `eth_call`/`getLogs`. Nol transaksi mainnet.
- Tx hash mainnet yang dikutip di bawah itu tx milik Coinbase sendiri, cuma dibaca.

Skala dampak: **TINGGI**: diam-diam ngerusak hasil atau traction. **SEDANG**: bikin salah desain atau buang waktu berjam-jam. **RENDAH**: ngeselin.

---

## Sumber resmi + primitif (langkah 1)

| Primitif | Sumber | Status setelah dicoba |
|---|---|---|
| Halaman quest + versi markdown | https://www.base.org/stocksmaxxing , https://www.base.org/stocksmaxxing.md | dibaca |
| Rules | https://www.base.org/stocksmaxxing/rules | dibaca |
| Tokenized Stocks API (read-only, tanpa key) | https://docs.base.org/sdks/tokenized-stocks/overview , base `https://api.coinbase.com/v1/tokenized-stocks` | **JALAN**: 9/9 endpoint dipanggil |
| Integrasi saham tokenisasi, price feed, multiplier | https://docs.base.org/build-on-base/integrate-defi/list-tokenized-stocks | **JALAN**: dicek onchain di mainnet |
| Standar token B20 | https://docs.base.org/specifications/b20/index , https://github.com/base/base-std | **JALAN (simulasi Sepolia)**: create, mint, transfer, approve, multiplier, pause |
| Multiplier (ERC-8056) | https://docs.base.org/specifications/b20/concepts/multipliers | **JALAN**: split 8:1 SNDKc diverifikasi |
| Builder Codes (ERC-8021) | https://docs.base.org/build-on-base/assign-user-attributes , https://docs.base.org/specifications/builder-codes/overview | **Sebagian**: suffix jalan (ox 0.14.67), dapetin kode butuh login |
| x402 | https://docs.base.org/build-on-base/accept-payments/charge-for-an-api , `.../call-a-paid-service` | **Sebagian**: 402 handshake jalan di port 4021, bayar butuh USDC testnet |
| Builder Stack | https://docs.base.org/get-started/builder-stack | cuma dibaca |
| OnchainKit | https://docs.base.org/sdks/migrated-products | **RETIRED**: npm deprecated (F12) |
| Base Verify | https://docs.base.org/sdks/base-verify/overview | butuh API key lewat Google Form, jadi STOP |

---

## F1 — TINGGI — Alamat USDC Base Sepolia di docs x402 salah, jadi buyer hasil copy-paste nggak pernah bisa bayar
- **Langkah:** salin spend policy dari "Call a Paid Service" (docs.base.org/build-on-base/accept-payments/call-a-paid-service), terus panggil seller x402 di Base Sepolia.
- **Diharapkan:** buyer bayar $0.001 USDC (atau gagal karena saldo kosong).
- **Yang terjadi:** docs pakai `baseSepoliaUsdc = "0x036CbD53842c5426634e7929541eC2318f3dCF7c"`. USDC Sepolia yang asli (dan yang diiklanin seller di header 402) adalah `…dCF7e`. Alamat `…7c` nggak punya code dan checksum-nya invalid. Akibatnya semua pembayaran di-abort sebagai "Wrong asset" sebelum sempat ditandatangani.
- **Bukti:**
  ```
  $ node x402_buyer_docs_policy.mjs                 # policy persis dari docs
  CLIENT THREW: Failed to create payment payload: Payment creation aborted: Wrong asset
  $ USDC=0x036CbD53842c5426634e7929541eC2318f3dCF7e node x402_buyer_docs_policy.mjs
  status 402 {"error":"invalid_exact_evm_insufficient_balance"}   # path yang bener, tinggal butuh dana
  # isi header 402 seller: "asset":"0x036CbD53842c5426634e7929541eC2318f3dCF7e"
  # sepolia: 0x…dCF7e codeLen 1798 USDC/USDC | 0x…dCF7c codeLen 0, viem: Address is invalid
  ```
  Bukti ada di `evidence/x402_docs_policy.txt`, `evidence/x402_payment_required.json`, `evidence/sepolia_usdc_check.txt`.
- **Paling kerepotan:** peserta track **Agentic**. Agennya diam di 402 selamanya, dan pesan "Wrong asset" bikin mereka nyalahin seller-nya.

## F2 — TINGGI — Contoh `dataSuffix` Builder Code di docs nggak bisa di-parse, padahal lolos cek verifikasi versi docs
- **Langkah:** salin contoh `wallet.sendCalls({capabilities:{dataSuffix:{value:"0x0762617365617070008021…"}}})` dari Builder Codes overview, terus decode pakai `ox/erc8021`.
- **Diharapkan:** ke-decode jadi `codes:["baseapp"]`.
- **Yang terjadi:** byte panjangnya (`07`) ditaruh di depan kode. ERC-8021 schema 0 maunya urutan `codes ‖ length ‖ schemaId ‖ marker`. `Attribution.fromData` ngembaliin `undefined`. Masalahnya, cek verifikasi di docs sendiri ("last 16 bytes are the 8021 repeating") tetap lolos, jadi tx-nya kelihatan teratribusi padahal nggak.
- **Bukti** (`evidence/bc_suffix.txt`):
  ```
  toDataSuffix(baseapp)           = 0x62617365617070 07 00 80218021802180218021802180218021   (benar)
  contoh di docs                  = 0x07 62617365617070 00 80218021802180218021802180218021
  fromData(contoh di docs)        = undefined
  fromData(suffix yang benar)     = {"codes":["baseapp"],"id":0}
  ```
- **Paling kerepotan:** semua peserta, karena **50% nilai = traction onchain**. Kalau atribusinya dari contoh ini, traction-nya bisa nol tanpa ada error apa pun.

## F3 — TINGGI — `nav_price` udah termasuk multiplier, jadi rumus "harga × multiplier" ngitung dobel (SNDKc kelebihan 8×)
- **Langkah:** hitung nilai holding SNDKc (multiplier = 8 setelah split 8:1) pakai data API dan `balanceOfUI` seperti yang disaranin overview API.
- **Diharapkan:** jelas `nav_price` itu harga per token atau per saham.
- **Yang terjadi:** feed Chainlink-nya total-return, artinya underlying × multiplier. Di sekitar flip multiplier (2026-11-20T05:00Z) NAV **nggak** loncat 8×:
  ```
  T-60s  uiMultiplier=1  nav=759.841  (round …419, 2026-11-19T20:47:43Z)
  T+60s  uiMultiplier=8  nav=759.841  (feed freeze)
  resume 2026-11-20T14:33:06Z nav=709.22 → sekarang 729.6188
  ```
  Jadi nilai yang benar = **raw** `balanceOf`/1e8 × nav. Overview docs justru nyuruh pakai `balanceOfUI` buat "posisi" dan nyebut `nav_price` sebagai "reference value for the token". Dua-duanya gampang dikaliin bareng. Di level supply: `total_supply` API 2605.79 (raw) × 729.62 ≈ **$1.90M**, sedangkan `totalSupplyUI` 20 846 × 729.62 ≈ **$15.2M** (8×).
- **Bukti:** `evidence/sndk_split_check.txt`, `evidence/sndk_rounds.txt`, `evidence/onchain_read1.txt` (SNDKc `totalSupply=260578853669`, `totalSupplyUI=2084630829352`, `multiplier=8e18`).
- **Paling kerepotan:** track **Programmable** (index, vault, lending, collateral) dan dashboard. Ini salah valuasi diam-diam, dan terburuk pas ada split.

## F4 — SEDANG/TINGGI — Cuma 13 dari 478 saham yang punya harga, plus ada feed "yatim" (COINc)
- **Langkah:** paginasi `GET /v1/tokenized-stocks?page_size=500`, terus bandingin sama `GET /nav-feeds`.
- **Yang terjadi:**
  - 478 token, tapi cuma **13** yang punya `nav_price`. 465 sisanya nggak punya harga onchain, jadi harus pakai agregator offchain (CoinGecko/CMC, yang butuh key).
  - `/nav-feeds` isinya 14 feed. Satu di antaranya buat `0xb200…c85a31389D71F3ecfb` = **COINc**. Onchain token ini `isB20Initialized`, contractURI-nya nunjuk ke API, feed-nya live (98.04, umur 17 menit). Tapi COINc **nggak ada di list**, dan `/total-supply` ngembaliin 404 `"is not a supported tokenized equity token"`.
- **Bukti:** `evidence/all_tokens.json`, `evidence/navfeeds.txt`, `evidence/onchain_read1.txt`.
- **Paling kerepotan:** semua yang butuh harga (Agentic dan Programmable). Data harga buat 97% saham nggak bisa didapat dari primitif sponsor.

## F5 — SEDANG — Jam operasi feed kontradiktif di satu halaman yang sama, dan nggak ada primitif market-hours buat bikin staleness bound
- **Langkah:** baca docs feed, terus analisis 300 round terakhir feed NVDA dan GOOGL.
- **Diharapkan:** aturan jelas kapan harga boleh basi.
- **Yang terjadi:** docs bilang "Each configured feed runs **24/5**", tapi warning di bawahnya bilang "Off-hours (**nights**, weekends…) it stops updating". Data onchain:
  - NVDA: 162 dari 300 update terjadi di luar jam reguler (contoh 2026-12-07T01:34Z), jadi bagian "nights" itu salah.
  - Gap akhir pekan 50–55 jam, gap Thanksgiving 25,3 jam.
  - GOOGL: 4,7 jam **tanpa update selagi pasar buka** hari ini (deviasi 0,5% belum kena).
  - Staleness bound yang angkanya tetap pasti salah ke salah satu arah: nolak harga akhir pekan yang normal, atau nerima harga basi 2 hari di tengah minggu. Nggak ada endpoint kalender atau status pasar.
- **Bukti:** `evidence/feed_hours.txt`.
- **Paling kerepotan:** agen atau protokol yang settle/likuidasi (docs sendiri bilang "never settle against a frozen feed", tapi nggak ngasih cara buat ngedeteksinya).

## F6 — SEDANG — Corporate action nggak bisa ditemuin lewat API, dan RPC publik kena limit
- **Langkah:** cari corporate action SNDKc (split) dan GOOGLc (dividen).
- **Yang terjadi:**
  - Nggak ada endpoint list. UUID-nya harus diambil dari log `Announcement` onchain. `mainnet.base.org` udah `request limit reached` bahkan buat range 100 blok, drpc free maksimal 100 blok, Blockscout 403. Akhirnya butuh **80 panggilan getLogs × 50k blok** (publicnode). Dengan blok 200ms, satu hari = 432k blok.
  - Notifikasi onchain: announcement `:pre` tanggal 2026-10-30 isinya cuma "Stock Split" tanpa rasio. Rasio 8:1 dan `UIMultiplierUpdated` baru muncul 2026-11-19T21:53:25Z, alias **±7 jam** sebelum efektif.
  - Field API `execution_tx_hash` (0x3f1dbf96…) itu tx **penjadwalan**, bukan tx yang ngejalanin. `applied_at` lewat tanpa event apa pun.
  - `announcement_id` numerik ("2097") dan yang ber-suffix `:pre`, padahal dua-duanya ada di respons API sendiri, ditolak dengan 400 kalau dipakai sebagai id.
- **Bukti:** `evidence/sndk_ca_logs.txt`, `evidence/ca_sndk_split.json`. Tx mainnet (milik Coinbase): pre 0xa7bf39d215adc43ca33f56922f8a81f90b43ec8161e207a283e3df26ba9c1446, schedule 0x3f1dbf9658e3fc8f6d38d57793c7d864fe58647c9aae2fbf6c88eb25b67bdf65, dividen GOOGLc 0xb5aa54fb…1444 / 0xcd45e69e…eb00.
- **Paling kerepotan:** app yang mau ngingetin holder soal split/dividen. Data "corporate action yang akan datang" praktis nggak bisa didapat.

## F7 — SEDANG — Nggak ada saham tokenisasi di testnet, dan `isB20()` bilang true buat alamat palsu
- **Langkah:** baca NVDAc di Base Sepolia, dan cek `isB20` di factory `0xB20f…0000`.
- **Yang terjadi:**
  - `/chains` cuma ngembaliin chain 8453.
  - Di Sepolia, alamat NVDAc dapet `isB20=true` tapi `symbol()` revert.
  - `isB20(0xb200000000000000000000000000000000001234)` = **true** juga di mainnet, karena cuma ngecek prefix. NatSpec base-std (`IB20Factory.sol`) bilang "Returns whether `token` was created by this factory". Halaman docs-nya memang ngasih warning, tapi IDE nampilin NatSpec.
  - `/chains` `token_factory_address` = `0x4bA3…534D`, beda dari precompile `0xB20f…0000`.
  - Docs bilang token B20 "holds no bytecode", padahal `eth_getCode` ngembaliin `0xef`.
- **Bukti:** `evidence/probe_isb20.txt`, `evidence/onchain_read1.txt`.
- **Paling kerepotan:** dev testnet. Mereka harus bikin mock B20 sendiri, dan cek "apakah ini token beneran" bisa diakalin alamat palsu.

## F8 — SEDANG — Footgun multiplier B20 yang diterima tanpa error (simulasi Sepolia)
- **Langkah:** `eth_simulateV1`, 50 call, token `FTSc` 8 desimal (`node sim_b20.mjs`).
- **Yang terjadi:**
  - `updateUIMultiplier(2, …)` (bukan WAD) → **OK**, `newUIMultiplier=2`. Begitu flip, semua UI balance jadi ~0. Docs ngasih warning, tapi kontraknya nggak nge-guard.
  - `effectiveAt = now + 2^40 detik` (~34.800 tahun) → **OK**, padahal ada error `EffectiveAtTooFar`. Jadwal hasil salah ketik ini ngeblok jadwal berikutnya (`UIMultiplierUpdateExists`) sampai di-cancel.
  - `updateMultiplier` instan (deprecated) diam-diam ngehapus jadwal yang pending.
  - `fromUIAmount(1)` = 0 kalau multiplier 2×.
  - Yang jalan sesuai docs: transfer/approve/transferFrom, `InsufficientAllowance`, `InvalidReceiver` (ke diri sendiri / 0x0), `InvalidSpender(0x0)`, `ContractPaused(0)`, approve tetap jalan waktu pause, flip 2:1 (UI 16→32, raw tetap).
  - Panduan desimal saling bertabrakan: guide pakai 6, konsep bilang "prefer 18 for equities", saham Coinbase 8.
- **Bukti:** `evidence/sim_b20_sepolia_run2.txt`, tabel 50 baris (#16, #27, #42, #45).
- **Paling kerepotan:** peserta track **Meme/Programmable** yang nerbitin token B20 sendiri.

## F9 — SEDANG — Aturan "nggak boleh trading buat user AS" nggak didukung primitif apa pun
- **Langkah:** cari mekanisme geo-gating di API, onchain, dan docs.
- **Yang terjadi:**
  - Halaman **Rules sama sekali nggak nyebut US**, cuma OFAC. Larangannya cuma ada di FAQ halaman quest.
  - API ngelayanin data lengkap ke IP AS (`cf-ray …-IAD`) tanpa gating.
  - Onchain, NVDAc pakai policy 5 di semua scope, dan `isAuthorized(5, wallet baru)=true`, jadi siapa pun bisa nerima token lewat DEX.
  - `isAuthorized(999999 /*nggak ada*/, x)` = **true** (fail-open).
  - Base Verify butuh API key lewat Google Form. "Verified Country" (Coinbase Verifications/EAS) cuma ada di mainnet dan cuma buat user Coinbase.
  - Akhirnya builder harus bikin geo-IP sendiri, yang gampang dibobol pakai VPN.
- **Bukti:** `evidence/nvdac_policies.txt`, `evidence/list.hdr`, `evidence/stocksmaxxing_rules.html.txt`.
- **Paling kerepotan:** semua peserta. Ini risiko diskualifikasi tanpa ada alat buat ngebuktiin kepatuhan.

## F10 — SEDANG — Penilaian dan "traction" nggak didefinisikan, dan aturan saling bertabrakan
- **Yang terjadi:**
  - Bobot 50/25/25 **nggak ada** di halaman resmi. Rules: "weighted equally unless the Quest Page sets different weights". Halaman quest nggak punya kriteria, malah bilang kriteria "may change".
  - "Traction" nggak didefinisikan. Analitik Builder Code di Dashboard **cuma mainnet**, sementara Rules bilang build testnet "will not be judged less favorably". Registry Builder Code juga nggak ada di Sepolia (`0x000000BC…8E80` codeLen 0).
  - Kelayakan: "Launched a token between Aug 5 and Nov 4? … eligible" vs FAQ "Any teams that have previously launched tokens are not eligible by default".
  - Hadiah: kartu track $61k/$21k/$23k (= $105k) vs FAQ $50k + $48k + $6k. Hadiah partner yang dicantumin totalnya $51k, bukan $48k.
  - Deadline: FAQ "11:59 PM UTC Dec 12, 2026" (= 06:59 WIB 13 Des, sesuai). Rules nggak nyebut jam akhir.
- **Bukti:** `evidence/stocksmaxxing.html.txt`, `evidence/stocksmaxxing.md`, `evidence/stocksmaxxing_rules.html.txt`, `evidence/bc_registry.txt`.
- **Paling kerepotan:** peserta yang nentuin mau deploy di testnet atau mainnet.

## F11 — RENDAH/SEDANG — Dapetin Builder Code butuh login, dan encoder suffix nerima input aneh tanpa protes
- **Yang terjadi:**
  - Kode cuma bisa didapat lewat Base Dashboard (login) atau `POST api.base.dev/v1/agents/builder-codes` (pendaftaran). **Dua-duanya di-skip sesuai aturan.**
  - `ox`: kode kosong ngehasilin suffix yang kelihatan valid (`0x0000 8021…`). `bc_with,comma` ke-decode jadi 2 kode. Kode lebih dari 255 byte bikin throw.
  - Kabar baiknya: transfer/approve B20 **dengan** suffix tetap sukses, karena precompile ngabaiin calldata ekstra (simulasi #5, #8).
- **Bukti:** `evidence/bc_suffix.txt`, `evidence/sim_b20_sepolia_run2.txt`.

## F12 — RENDAH — OnchainKit udah retired
- `npm view @coinbase/onchainkit deprecated` → "Package no longer supported". Repo-nya diarsip dan "there is no replacement library" (docs migrated-products). Halaman hackathon juga nggak nyebut OnchainKit. Kalau brief-nya bilang "SDK/OnchainKit", itu bakal nyesatin dev baru.

## F13 — RENDAH — Join data antar-endpoint gagal
- Ticker di `/prospectuses` huruf besar semua (`AAPLC`), sedangkan symbol-nya `AAPLc`. Join persis cocok **0/478**, case-insensitive cocok 477.
- Ada 491 prospektus vs 478 token, 35 token tanpa `icon_url`, dan 242 token dengan supply nol ikut masuk secara default.
- **Bukti:** `evidence/prospectuses.json`.

## F14 — RENDAH — Quickstart nggak bisa langsung dijalankan
- Snippet x402 "Charge for an API" nggak punya import, `resourceServer`, `network`, `payTo`, dan nggak nyebut nama paket. `@x402/express` 2.33.0 dan `x402-express` 1.2.0 (lama) dua-duanya masih ada di npm. Akhirnya harus nebak dari README paket.
- "Create an Asset Token" nge-import `../../shared/clients.js`, `../abi.js`, `../write.js` yang nggak disediain, dan target-nya "Base Foundry v1.1.1".
- **Bukti:** `lab/x402_seller.mjs` (versi yang akhirnya jalan), `evidence/docs_create_asset.md`.

## F15 — BLOCKER — Nggak ada faucet tanpa login/form, jadi nggak ada tx hash testnet
- Semua faucet resmi (CDP, thirdweb, Alchemy, QuickNode, Chainstack, ethfaucet, Circle) butuh akun, form/captcha, atau API key.
- **Sesuai aturan: STOP.** Isi saldo wallet `0xfb2594F5B5514b862aBCE8E5FbCdC3774150584b` secara manual (ETH + USDC Sepolia) kalau mau tx hash beneran.
