# P2: Sensus multiplier B20 (Coinbase tokenized stocks, Base mainnet)

Diambil 2026-12-08 sekitar 05:00 UTC. Read-only (eth_call dan eth_getLogs via base-rpc.publicnode.com, plus API publik Coinbase).
Script: `lab/multiplier_state.mjs`, `lab/multiplier_events.mjs`, `lab/nav_units.mjs`, `lab/feed_jump.mjs`.
Data mentah: `evidence/multiplier_state.json`, `evidence/multiplier_events.json`.

## Cakupan
- **State:** 478 token dari `GET /v1/tokenized-stocks?page_size=500`. Semuanya terbaca di blok 67.577.146 (2026-12-08 04:56 UTC).
- **Log event:** 14 token yang multiplier-nya ≠ 1. Blok 54.000.000 (2026-11-06 18:39 UTC) sampai 67.580.278.
- **Celah:** blok 50.000.000–53.999.999 nggak bisa dibaca, karena publicnode minta token untuk data arsip. Event sebelum 6 Nov 18:39 UTC nggak kehitung.

## Angka
| Ukuran | Nilai |
|---|---|
| Token dengan multiplier ≠ 1 | 14 dari 478 |
| Jadwal pending sekarang (`effectiveAt() > now`) | **0** |
| Token yang pernah dijadwalkan via `updateUIMultiplier` | 1 (SNDKc) |
| `UIMultiplierUpdated` dalam cakupan (6 Nov–8 Des) | 6 = 1 split terjadwal + 5 dividen instan |
| `MultiplierUpdated` (instan) dalam cakupan | 5 (berpasangan di tx yang sama dengan `UIMultiplierUpdated`) |
| `UIMultiplierUpdateCancelled` | 0 |
| `Announcement` dalam cakupan | 11 (10 dividen tunai, 1 split); setiap `Announcement` diikuti `EndAnnouncement` di tx yang sama |
| Perubahan sebelum 6 Nov (multiplier ≠ 1, tanpa event di cakupan) | ≥ 8 token: SANc, GOOGLc, ORCLc, NVDAc, METAc, PMc, MRVLc, MUc |

## Event multiplier dalam cakupan
| Waktu (UTC) | Token | Jenis | Multiplier baru | Rasio dicatat → efektif | Pengumuman pertama → efektif |
|---|---|---|---|---|---|
| 2026-11-10 14:58 | NOKc | dividen, instan | 1,001960 | 0 detik | 18,5 hari |
| 2026-11-16 15:58 | AAPLc | dividen, instan | 1,000500 | 0 detik | 4,6 hari |
| 2026-11-16 16:31 | INFYc | dividen, instan | 1,021643 | 0 detik | 0 (tanpa pre) |
| 2026-11-19 21:53 | SNDKc | split 8:1, terjadwal | 8 (efektif 2026-11-20 05:00) | **7 jam 6 menit** | 20,4 hari (pre tanpa rasio) |
| 2026-11-24 17:39 | CAKEc | dividen, instan | 1,001716 | 0 detik | 26,7 hari |
| 2026-12-07 15:49 | PFEc | dividen, instan | 1,009617 | 0 detik | 30,6 hari |

Pola update instan: `MultiplierUpdated` + `UIMultiplierUpdated` dengan `effectiveAtTimestamp` = waktu blok. Setelah itu `effectiveAt()` dibaca 0 (sesuai spec: setter instan menghapus jadwal).

## Sinyal ke depan yang beneran ada
Event `Announcement` dengan id berakhiran `:pre`, dicocokkan dengan corporate action API (`status = CORPORATE_ACTION_STATUS_ANNOUNCED`). Field rasio dan waktu masih kosong sampai diterapkan. Yang terbuka sekarang:
- GOOGLc dividen tunai, dipre-announce 2026-11-10 01:32 UTC
- NVDAc dividen tunai, dipre-announce 2026-11-19 01:36 UTC
- METAc dividen tunai, dipre-announce 2026-12-07 23:29 UTC

API Coinbase nggak punya endpoint daftar corporate action. UUID-nya cuma bisa ditemukan dari `uri` di event `Announcement` onchain.

## Satuan NAV feed
- Jawaban feed adalah **nilai per token mentah**, sudah termasuk multiplier.
  - SNDKc: feed $742,26, multiplier 8, jadi $92,78 per lembar.
  - AAPLc: setelah dividen, feed 353,72691262 = 353,55 × 1,0005004.
- Nilai holding = raw × feed. Harga per lembar = feed ÷ multiplier.
- Split nggak bikin lompatan di feed per token mentah. Feed SNDK kontinu waktu flip 1→8.
- Dividen bikin nilai per token naik sebesar rasio reinvestasi. Feed baru ikut setelah ronde berikutnya: AAPLc belum update ≥30 menit setelah multiplier berubah. Selisihnya: AAPL 0,05%. Token dengan lompatan besar (INFYc 2,16%, PFEc 0,96%) nggak punya feed.
