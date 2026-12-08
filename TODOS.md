# TODOS

## Deploy (sebelum gerbang Rabu 9 Des 12:00 WIB)

### Cek umur feed AAPLc dan GOOGLc pas jam pasar malam ini

**What:** Malam ini (Selasa 8 Des) antara 21:30 dan 22:00 WIB, setelah pasar AS buka, jalanin `npm run deploy:check` (cuma baca + simulasi, nggak ngirim apa pun) dan lihat baris `AAPLc feed` dan `GOOGLc feed`. Kalau ada yang umurnya tetap > 4 jam pas pasar udah buka, usulin token itu dikeluarin dari `tokens` di `config/vault.base.json` sebelum deploy. Kalau feed-nya segar, baris `simulasi buy $0.5 lewat pool` buat token itu harus PASS; itu bukti rutenya jalan.

**Why:** Waktu `check` 8 Des sore, feed AAPLc umurnya 809 menit dan GOOGLc 343 menit (dicek ulang 18:10 WIB: 835 dan 369 menit) (NVDAc 41 menit, TSLAc 97 menit), jadi beli simulasinya kena `StalePrice` dan rutenya belum kebukti. Allowlist itu immutable di konstruktor vault: token yang feed-nya sering basi di jam pasar bakal selalu revert `StalePrice` dan nggak bisa dihapus setelah deploy.

**Context:** Batas umur feed 4 jam (Eng Review R9, `MAX_FEED_AGE`). Pool keempat token udah dicek cocok dengan `getPool` dari factory Aerodrome yang di-pin (dan `router.factory()` sama), policy B20 nerima alamat vault. Ngubah allowlist = ngubah `config/vault.base.json` doang, kontraknya nggak berubah. Builder yang mutusin. Perhatiin juga: cap belanja per token 40%, jadi ngabisin seluruh budget invest butuh minimal 3 token. Kalau allowlist tinggal 2 token, maksimal 80% budget yang bisa dibelanjain dan 20% sisanya nganggur selamanya (nggak ada withdraw). Opsi kalau AAPLc atau GOOGLc basi: ganti dengan token lain yang feed-nya segar dan punya pool Aerodrome, bukan cuma dibuang.

**Effort:** S
**Priority:** P1
**Depends on:** Pasar AS buka 21:30 WIB, 8 Des 2026

### Key CDP ditolak facilitator (401) sebelum gerbang R2

**What:** `npm run server:check` (8 Des 18:50 WIB) dapet `Facilitator getSupported failed (401): Unauthorized` dari `https://api.cdp.coinbase.com/platform/v2/x402/supported`. Cek di portal CDP: key `CDP_API_KEY_ID` masih aktif, jenisnya Secret API Key, izin/scope-nya nyakup x402, dan kalau ada IP allowlist, IP VPS ini masuk. Setelah dibenerin, `npm run server:check` harus PASS di baris `facilitator (cdp) /supported` dan nyantumin `v2 exact` buat eip155:8453.

**Why:** Tanpa auth CDP yang jalan, `server.mjs` nolak start (dia cek `/supported` waktu start), dan gerbang $0,01 mainnet (R2) nggak bisa jalan.

**Context:** Yang udah dicek dan bukan penyebab: bentuk key-nya bener (ID bentuk UUID, secret Ed25519 base64 64 byte, tanpa kutip), jam VPS sama dengan header `date` CDP, header auth dibikin `@coinbase/x402` 2.1.0 (`createFacilitatorConfig`) dan bentuk JWT-nya lolos tes offline (`test/server.sim.mjs`). Nilai key nggak pernah dicetak.

**Effort:** S
**Priority:** P1
**Depends on:** akses portal CDP (builder)

## Infrastructure

### Bersihin key dan wallet setelah penjurian

**What:** Hapus key API CDP di portal, pindahin sisa ETH/USDC dari wallet P4 (`0xE6FeDE5E6f126029086aa1C040b281AE91Ac66cE`) dan wallet agent, hapus `/root/stocksmaxxing/.env` dan `/root/stocksmaxxing/.env.p4` dari VPS, terus matiin unit systemd `server.mjs` dan Caddy.

**Why:** Setelah build, VPS nyimpen key testnet, key wallet P4, key agent yang boleh manggil `buy`, dan secret API CDP yang dipakai buat settle pembayaran atas nama akun builder. Kalau nggak dibersihin, semua itu nongkrong di VPS tanpa batas waktu.

**Context:** Diputuskan di /plan-eng-review 8 Des 2026 (R19, D19). Vault-nya sendiri nggak punya jalur withdraw (D1), jadi cadangan dan saham tetap terkunci di kontrak; yang dibersihin cuma key dan wallet di luar vault. Mulai dari portal CDP (hapus key), lalu kirim sisa dana wallet, lalu `shred`/hapus file `.env*`, lalu `systemctl disable --now` kedua unit.

**Effort:** S
**Priority:** P3
**Depends on:** Pengumuman pemenang hackathon (setelah 13 Des 2026)
