# TODOS

## Deploy (sebelum gerbang Rabu 9 Des 12:00 WIB)

### Cek umur feed AAPLc dan GOOGLc pas jam pasar malam ini

**What:** Malam ini (Selasa 8 Des) antara 21:30 dan 22:00 WIB, setelah pasar AS buka, jalanin `npm run deploy:check` (cuma baca + simulasi, nggak ngirim apa pun) dan lihat baris `AAPLc feed` dan `GOOGLc feed`. Kalau ada yang umurnya tetap > 4 jam pas pasar udah buka, usulin token itu dikeluarin dari `tokens` di `config/vault.base.json` sebelum deploy. Kalau feed-nya segar, baris `simulasi buy $0.5 lewat pool` buat token itu harus PASS; itu bukti rutenya jalan.

**Why:** Waktu `check` 8 Des sore, feed AAPLc umurnya 809 menit dan GOOGLc 343 menit (dicek ulang 18:10 WIB: 835 dan 369 menit) (NVDAc 41 menit, TSLAc 97 menit), jadi beli simulasinya kena `StalePrice` dan rutenya belum kebukti. Allowlist itu immutable di konstruktor vault: token yang feed-nya sering basi di jam pasar bakal selalu revert `StalePrice` dan nggak bisa dihapus setelah deploy.

**Context:** Batas umur feed 4 jam (Eng Review R9, `MAX_FEED_AGE`). Pool keempat token udah dicek cocok dengan `getPool` dari factory Aerodrome yang di-pin (dan `router.factory()` sama), policy B20 nerima alamat vault. Ngubah allowlist = ngubah `config/vault.base.json` doang, kontraknya nggak berubah. Builder yang mutusin. Perhatiin juga: cap belanja per token 40%, jadi ngabisin seluruh budget invest butuh minimal 3 token. Kalau allowlist tinggal 2 token, maksimal 80% budget yang bisa dibelanjain dan 20% sisanya nganggur selamanya (nggak ada withdraw). Opsi kalau AAPLc atau GOOGLc basi: ganti dengan token lain yang feed-nya segar dan punya pool Aerodrome, bukan cuma dibuang.

**Effort:** S
**Priority:** P1
**Depends on:** Pasar AS buka 21:30 WIB, 8 Des 2026

### Pindahin service preflight ke mainnet setelah vault mainnet di-deploy

**What:** Setelah `deploy.mjs deploy config/vault.base.json --send --mainnet` (izin builder, setelah gerbang Rabu) nulis `deployments/base.json`: ganti argumen config di `deploy/stocksmaxxing-preflight.service` dari `config/server.base-sepolia.json` ke `config/server.base.json`, salin ke `/etc/systemd/system/`, `systemctl daemon-reload`, `systemctl restart stocksmaxxing-preflight`. Habis itu cek `https://preflight.147-135-78-16.sslip.io/preflight?token=NVDAc&usd=0.5` → 402 dengan `payTo` = vault mainnet, asset USDC native `0x8335…2913`, `eip155:8453`, `eip3009`. Caddy nggak perlu diubah. Baris start di journal harus ada `agent 0x66e2311EB58a1C12189DF9fD2EFb5b3452F80AEd (= vault.agent(), key loaded)`. Config mainnet punya blok `agent`, dan server nolak start kalau key-nya bukan `vault.agent()`.

**Why:** T7 (8 Des malam) jalan di Base Sepolia karena vault mainnet belum ada, dan `payTo` cuma boleh dari record deploy. Vault Sepolia yang dipakai: `0xb9aB01bAcEd42E7f03233cCf2279Bff8b6350d52` (redeploy 8 Des, bytecode setelah audit; yang lama `0xC277…` dicatat di `deployments/base-sepolia.pre-audit.json`).

**Context:** Begitu jalan di mainnet, siapa pun yang nemu URL-nya bisa bayar $0,01 dan CDP bakal settle beneran ke vault. Itu memang jalur R2, tapi gerbang R2 (pembayaran pertama yang dilabelin) tetap keputusan builder. Unit pakai `DynamicUser`, `EnvironmentFile=/etc/stocksmaxxing/server.env` (isinya cuma 2 key CDP, root 600), `NODE_OPTIONS=--dns-result-order=ipv4first`. Caddy di VPS ini `admin off`, jadi tiap perubahan Caddyfile harus restart Caddy (nggak bisa reload).

**Effort:** S
**Priority:** P1
**Depends on:** deploy vault mainnet

### Isi ETH gas wallet agent sebelum pembelian vault pertama

**What:** Kirim ETH Base mainnet ke agent `0x66e2311EB58a1C12189DF9fD2EFb5b3452F80AEd`. Jumlahnya ikutin baris `gas agent buat 10x` di `node deploy.mjs check config/vault.base.json`. Waktu dicek 9 Des ±10:20 WIB: 10× (allocate + buy) = 0,000038 ETH (±$0,05 di ETH $1.414), saran isi ±0,00019 ETH (×5 buat lonjakan base fee).

**Why:** Agent yang manggil `allocate` dan `buy`. Saldonya sekarang 0, jadi pembelian vault pertama bakal gagal di mempool.

**Context:** Builder yang ngisi. Jangan pakai wallet opex (`0x1E96…6FEc`, receive-only). Gas per tx dari simulasi `eth_simulateV1` di vault baru: allocate 1 ref 265.192 gas, buy NVDAc 366.884 gas, base fee 0,005 gwei. L1 data fee ±0,0000000014 ETH per pasang, jadi bisa diabaikan.

**Effort:** S
**Priority:** P1
**Depends on:** deploy vault mainnet

### Jalanin agent di mainnet (izin builder)

**What:** Setelah vault mainnet ada (`deployments/base.json`) dan agent udah punya ETH: jalanin `npm run agent:dry-run` dulu (cuma plan + simulasi). Cek baris ringkasannya dan file evidence di `evidence/agent/`: allocate harus `planned` dengan ref yang cocok sama pembayaran x402, tiap buy `planned` atau `skip` dengan alasan. Kalau rencananya bener, builder sendiri yang jalanin `node agent.mjs config/agent.base.json --send --mainnet` (sekali, atau `--every 300` buat tiap 5 menit). Siklus yang berhenti (exit 1) juga ngakhirin loop-nya; baca `stopped.why` di evidence sebelum jalanin lagi.

**Why:** agent.mjs (T10, loop agent) baru dites di simulasi `eth_simulateV1` dan dry-run read-only di Base Sepolia. `--send` belum pernah jalan di chain beneran, dan nggak ada jalur `--send` di testnet (ditolak by design).

**Context:**
- Journal tx ada di `state/agent-8453.json` (lokal, nggak masuk git). Jangan dihapus pas ada entri `pending`: isinya hash yang harus dicek dulu sebelum agent boleh kirim lagi.
- Alasan revert di chain beneran diambil dengan replay `eth_call` di blok sebelumnya (best effort). Kalau penyebabnya muncul di blok yang sama, alasannya bisa `REVERT_NO_DATA`.
- `maxFeeGwei` 0,05 (±10× base fee Base sekarang). Kalau base fee naik di atas itu, siklusnya berhenti `GAS_PRICE_OVER_CAP` tanpa ngirim apa pun.

**Effort:** S
**Priority:** P1
**Depends on:** deploy vault mainnet, isi ETH agent

## Infrastructure

### Bersihin key dan wallet setelah penjurian

**What:** Hapus key API CDP di portal, pindahin sisa ETH/USDC dari wallet P4 (`0xE6FeDE5E6f126029086aa1C040b281AE91Ac66cE`) dan wallet agent, hapus `/root/stocksmaxxing/.env` dan `/root/stocksmaxxing/.env.p4` dari VPS, terus matiin unit systemd `server.mjs` dan Caddy.

**Why:** Setelah build, VPS nyimpen key testnet, key wallet P4, key agent yang boleh manggil `buy`, dan secret API CDP yang dipakai buat settle pembayaran atas nama akun builder. Kalau nggak dibersihin, semua itu nongkrong di VPS tanpa batas waktu.

**Context:** Diputuskan di /plan-eng-review 8 Des 2026 (R19, D19). Vault-nya sendiri nggak punya jalur withdraw (D1), jadi cadangan dan saham tetap terkunci di kontrak; yang dibersihin cuma key dan wallet di luar vault. Mulai dari portal CDP (hapus key), lalu kirim sisa dana wallet, lalu `shred`/hapus file `.env*`, lalu `systemctl disable --now` kedua unit.

**Effort:** S
**Priority:** P3
**Depends on:** Pengumuman pemenang hackathon (setelah 13 Des 2026)
