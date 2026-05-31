# DNA Sol Wallet — Smart Money DNA Research Bot

Bot riset on-chain (production-ready) untuk melacak **"Wallet DNA Smart Money"** di Solana secara **retroaktif**. Dua layer:

- **Layer 1 — Data Extraction & Notification** (`dna-sol-wallet`): diberikan satu **mint address**, menemukan **early buyers** dalam jendela waktu sejak Liquidity Pool dibuat, menyaring noise & bundling cabal/dev, lalu mengirim laporan rapi ke **Telegram**.
- **Layer 2 — Smart Money DNA** (`dna-scan`): menjalankan Layer 1 atas **banyak token** lalu mengkorelasikan hasilnya untuk menemukan wallet yang **berulang kali** jadi early buyer — sidik jari "smart money".

---

## ✨ Fitur Inti

- **Deteksi t0 otomatis** — menemukan transaksi pembuatan LP / bonding curve (Raydium / Meteora / Pump.fun) sebagai titik nol. Aggregator (Jupiter) tidak dianggap sebagai titik pembuatan pool.
- **Deteksi BUY *venue-agnostic*** — berbasis **mutasi saldo** (token target naik + SOL/WSOL keluar), sehingga buy lewat **Jupiter/aggregator atau AMM tak dikenal pun tertangkap**. Program ID hanya dipakai untuk **label venue** (Raydium / Meteora / Pump.fun / Orca / Jupiter / Other DEX).
- **Filter anti-noise** — hanya wallet dengan pembelian total **≥ 0.5 SOL** (dapat dikonfigurasi).
- **Deteksi Cabal/Dev (2 metode):**
  1. **Same-block bundle** — >3 wallet di slot yang sama dengan jumlah SOL mirip.
  2. **Common funding source** *(opt-in)* — wallet "fresh" yang didanai dari **satu induk** tepat sebelum launch (sidik jari cabal sesungguhnya, tahan terhadap variasi jumlah/slot).
  Label menampilkan **alasan**: `[⚠️ POTENTIAL CABAL/DEV] (same-block bundle, shared funder)`.
- **Klasifikasi waktu** — **Tier 1: Hardcore Snipers (0–10s)** & **Tier 2: High-Conviction Buyers (10s–15m)**.
- **Laporan jelas (anti-salah-tafsir)** — tiap baris memisahkan **First buy** (`size @ time`) dari **Total** wallet (`SOL, jumlah buys, venue`). Tidak ada lagi ambiguitas "25 SOL @ +2s".
- **Nama/simbol token** — laporan menampilkan `$TICKER (Nama)` via Jupiter token API (fallback anggun ke mint singkat).
- **DNA scoring (Layer 2)** — skor mengutamakan **rekurensi antar-token**, memberi penalti cabal, dengan rincian per-token (`$WIF +2s · $BONK +6s ...`).
- **Konversi USD** — harga SOL real-time via **Jupiter** (fallback **Coingecko**).
- **Tahan rate-limit** — batching aman + **exponential backoff + jitter**, dukungan RPC fallback.
- **Telegram HTML** — hyperlink **Solscan** aktif, auto-pecah pesan >4096 karakter, hormati `retry_after`.

---

## 🗂️ Struktur Folder

```
DNA-sol-wallet/
├── package.json · tsconfig.json · .env.example · .gitignore · README.md
└── src/
    ├── index.ts                    # Layer 1 CLI (dna-sol-wallet)
    ├── dna.ts                      # Layer 2 CLI (dna-scan, multi-token)
    ├── config/index.ts            # Loader & validasi environment (fail-fast)
    ├── constants/programs.ts       # Program ID DEX/aggregator + resolveDex()
    ├── types/index.ts             # Tipe domain
    ├── services/
    │   ├── solanaService.ts        # Ekstraksi on-chain (t0, BUY, cabal, tier, funder)
    │   ├── correlationService.ts   # DNA cross-token scoring (Layer 2)
    │   ├── priceService.ts         # SOL→USD (Jupiter → Coingecko)
    │   ├── tokenMetadataService.ts # Symbol/name token (Jupiter, graceful)
    │   └── telegramService.ts      # Template laporan + pengiriman Bot API
    └── utils/                      # logger · async (backoff/batching) · format
```

---

## 🚀 Quick Start

```bash
npm install
cp .env.example .env          # isi SOLANA_RPC_URL, TELEGRAM_BOT_TOKEN, TELEGRAM_CHAT_ID

# Layer 1 — satu token
npm run dev -- <MINT_ADDRESS> --minutes 15            # kirim ke Telegram
npm run dev -- <MINT> --min-buy 1 --dry-run           # cetak ke console saja

# Layer 2 — banyak token (DNA leaderboard)
npm run dna -- <MINT_A> <MINT_B> <MINT_C> --dry-run
npm run dna -- --file tokens.txt
```

### Opsi CLI (sama untuk `dev`/`dna`)

| Opsi | Keterangan |
|------|------------|
| `--minutes <n>` | Panjang window sejak LP dibuat (default `WINDOW_MINUTES`, 15) |
| `--start <unix>` | *(Layer 1)* t0 eksplisit (unix detik); melewati discovery on-chain |
| `--file <path>` | *(Layer 2)* baca daftar mint dari file |
| `--min-buy <sol>` | Override `MIN_BUY_SOL` untuk run ini |
| `--funder-detection` | Aktifkan deteksi cabal via **common funding source** (biaya RPC ekstra) |
| `--dry-run` | Cetak laporan ke console, **tidak** mengirim ke Telegram |
| `--log <level>` | `error` \| `warn` \| `info` \| `debug` |
| `-h, --help` | Tampilkan bantuan |

**Format `tokens.txt`:** satu mint per baris; `MINT,startUnix` untuk pin t0; baris kosong & `#` komentar diabaikan.

---

## 🔧 Konfigurasi (.env)

Lihat [`.env.example`](./.env.example) untuk daftar lengkap. Yang **wajib**: `SOLANA_RPC_URL`, `TELEGRAM_BOT_TOKEN`, `TELEGRAM_CHAT_ID`.

| Variabel | Default | Keterangan |
|----------|---------|------------|
| `MIN_BUY_SOL` | `0.5` | Ukuran pembelian minimum |
| `WINDOW_MINUTES` | `15` | Jendela waktu sejak LP dibuat |
| `TIER1_MAX_SECONDS` | `10` | Batas Tier 1 vs Tier 2 |
| `TOP_LIMIT` | `20` | Jumlah wallet teratas dikirim (Layer 1) |
| `CABAL_MIN_WALLETS` | `3` | Ambang jumlah wallet untuk flag cabal |
| `CABAL_SIMILARITY_TOLERANCE` | `0.15` | Toleransi kemiripan jumlah SOL (15%) |
| `CABAL_MAX_SECONDS` | `2` | Zona "detik ~0" untuk deteksi same-block |
| `CABAL_FUNDER_DETECTION` | `false` | Aktifkan deteksi common-funder (opt-in) |
| `CABAL_FUNDER_MAX_SECONDS` | `60` | Hanya cek buyer dalam N detik dari t0 |
| `CABAL_FUNDER_MAX_WALLETS` | `40` | Batas jumlah lookup funder (kontrol biaya RPC) |
| `CABAL_FUNDER_LOOKBACK` | `10` | Berapa tx sebelumnya tiap wallet di-scan untuk funder |
| `DNA_MIN_APPEARANCES` | `2` | Min token agar wallet masuk leaderboard (Layer 2) |
| `DNA_TOP_LIMIT` | `25` | Jumlah wallet di leaderboard DNA |
| `DNA_WEIGHT_*` / `DNA_CABAL_PENALTY` | lihat `.env.example` | Bobot skor DNA |
| `RPC_BATCH_SIZE` / `RPC_BATCH_DELAY_MS` | `8` / `250` | Throughput batching |
| `RPC_MAX_RETRIES` / `RPC_BACKOFF_*` | `6` / `500`–`15000` | Exponential backoff |
| `MAX_SIGNATURE_PAGES` | `60` | Batas aman paginasi signature |

---

## 📤 Contoh Output Telegram

**Layer 1 — Early Buyers (perhatikan First vs Total + alasan cabal):**

```
🚀 HISTORICAL EARLY BUYERS REPORT 🚀
Token: $WIF (dogwifhat)
Mint: <mint>
Filter: Min Buy 0.5 SOL | SOL Price: $148.20 (jupiter)
Window: first 15m since Raydium LP creation | Qualifying wallets: 37
Each row shows the FIRST buy (size @ time) and the wallet TOTAL across the window.

⚡ TIER 1: HARDCORE SNIPERS (0-10s)
1. 🔗 7xKX...39aB | First: 5.0 SOL @ +2s | Total: 25.0 SOL (~$3,705, 3 buys) | Raydium [⚠️ POTENTIAL CABAL/DEV] (same-block bundle)
2. 🔗 3mQz...99xY | First: 12.4 SOL @ +6s | Total: 12.4 SOL (~$1,838, 1 buy) | Jupiter

🧠 TIER 2: HIGH-CONVICTION BUYERS (10s-15m)
1. 🔗 9oPz...11zX | First: 8.5 SOL @ +3m 12s | Total: 8.5 SOL (~$1,260, 1 buy) | Raydium
```

**Layer 2 — DNA Leaderboard (rekurensi + rincian per-token):**

```
🧬 SMART MONEY DNA LEADERBOARD 🧬
Tokens analyzed: 6 | Min appearances: 2 | Min buy: 0.5 SOL
SOL Price: $148.20 (jupiter) | Recurring wallets: 14

1. 🧬 7xKX...39aB | Score: 40.5 | 4 tokens | T1:3 T2:1 | 62.0 SOL (~$9,188)
   ↳ $WIF +2s · $BONK +6s · $POPCAT +3m · $MEW +1m
```

(Semua alamat adalah hyperlink HTML aktif ke Solscan.)

---

## 🧠 Cara Kerja (Ringkas)

1. **Signature history** — paginasi `getSignaturesForAddress(mint)` (dibatasi `MAX_SIGNATURE_PAGES`), diurutkan tertua→terbaru.
2. **t0 (LP creation)** — tx tertua pertama yang menyentuh program **AMM/launchpad** (bukan aggregator). Bisa di-bypass dengan `--start`.
3. **Window** — ambil signature di `[t0, t0 + window]`.
4. **Parsing BUY (venue-agnostic)** — batched + backoff. Wallet = *buyer* bila: tx sukses, **wallet signer**, **saldo token target naik**, dan **ada SOL/WSOL keluar**. Venue dilabeli dari program ID (fallback `Other DEX`).
   - SOL terpakai ≈ `max(native_out − fee, wsol_out)` — menangani *wrap-then-swap* maupun *swap WSOL* tanpa double-count.
5. **Agregasi** per wallet → total SOL, **buy pertama** (untuk timing), jumlah buys, venue.
6. **Cabal/Dev** — (a) cluster slot sama + jumlah mirip; (b) *opsional* common funding source.
7. **Tier + ranking** — global TOP `TOP_LIMIT`, lalu pisah Tier 1 / Tier 2.
8. **Layer 2 (DNA)** — gabung buyer lintas token → skor: `appearances*W + tier1*W + tier2*W + log10(1+SOL)*W − cabal*penalty`, filter `DNA_MIN_APPEARANCES`, ranking TOP `DNA_TOP_LIMIT`.
9. **Notifikasi** — render HTML + kirim ke Telegram (auto-chunk).

---

## ⚠️ Batasan & Catatan Produksi

- **Kedalaman history RPC**: `getSignaturesForAddress` hanya berjalan terbaru→tertua. Untuk token **lama / sangat aktif**, **disarankan** pakai RPC ber-history dalam (Helius/Triton/QuickNode) **dan/atau** `--start`. Ini workflow utama untuk mode retroaktif, bukan sekadar catatan. Jika `MAX_SIGNATURE_PAGES` tercapai → ada peringatan di log.
- **Estimasi SOL**: pendekatan delta saldo. Untuk **pair non-SOL (mis. USDC)** nilai SOL bisa 0 → buyer tidak terhitung (rencana Layer 3: konversi quote-mint). Rent ATA bisa menambah sedikit over-estimasi (jauh di bawah 0.5 SOL).
- **Common-funder detection** menambah panggilan RPC; dibatasi `CABAL_FUNDER_MAX_WALLETS` & `CABAL_FUNDER_LOOKBACK`. Aktifkan saat butuh akurasi anti-cabal maksimal.
- **Cakupan venue**: program ID di [`src/constants/programs.ts`](./src/constants/programs.ts) — mudah ditambah. Buy lewat venue tak dikenal tetap tertangkap (label `Other DEX`).
- **Bukan saran finansial.** Alat riset untuk tujuan edukasi/analitik.

---

## 🛠️ Script

| Script | Aksi |
|--------|------|
| `npm run dev` | Layer 1 via `tsx` (tanpa build) |
| `npm run dna` | Layer 2 via `tsx` (tanpa build) |
| `npm run build` | Compile TypeScript ke `dist/` |
| `npm start` | Jalankan hasil build (Layer 1) |
| `npm run typecheck` | Type-check tanpa emit |
| `npm run clean` | Hapus `dist/` |

## Lisensi

MIT
