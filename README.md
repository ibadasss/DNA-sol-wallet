# DNA Sol Wallet — Layer 1: Data Extraction & Notification

Bot riset on-chain (production-ready) untuk melacak **"Wallet DNA Smart Money"** di Solana secara **retroaktif**. Diberikan sebuah **mint address** token, bot ini menemukan **early buyers** dalam jendela waktu sejak Liquidity Pool dibuat, menyaring noise & bundling cabal/dev, lalu mengirim laporan rapi ke **Telegram**.

> **Layer 1** fokus pada *ekstraksi data* + *notifikasi*. Layer analitik lanjutan (skoring DNA, cross-token correlation, dsb.) dibangun di atas output ini.

---

## ✨ Fitur Inti

- **Deteksi t0 otomatis** — menemukan transaksi pembuatan LP / bonding curve (Raydium / Meteora / Pump.fun) sebagai titik nol.
- **Deteksi BUY** pada **Raydium** (AMM v4 / CLMM / CPMM), **Meteora** (DLMM / Dynamic AMM / DBC), dan **Pump.fun / PumpSwap**.
- **Filter anti-noise** — hanya wallet dengan pembelian **≥ 0.5 SOL** (dapat dikonfigurasi).
- **Deteksi Cabal/Dev** — wallet yang membeli di **blok yang sama (detik ~0)** dengan **jumlah SOL mirip** dan jumlah peserta **> 3** ditandai `[⚠️ POTENTIAL CABAL/DEV]`.
- **Klasifikasi waktu** — **Tier 1: Hardcore Snipers (0–10s)** & **Tier 2: High-Conviction Buyers (10s–15m)**.
- **Sorting & limit** — diurutkan berdasarkan SOL terbesar, dikirim **TOP 20** wallet.
- **Konversi USD** — harga SOL real-time via **Jupiter** (fallback **Coingecko**).
- **Tahan rate-limit** — batching aman + **exponential backoff + jitter**, dukungan RPC fallback.
- **Telegram HTML** — alamat wallet jadi **hyperlink Solscan** aktif, otomatis dipecah jika melebihi 4096 karakter.

---

## 🗂️ Struktur Folder

```
DNA-sol-wallet/
├── package.json
├── tsconfig.json
├── .env.example
├── .gitignore
├── README.md
└── src/
    ├── index.ts                 # Orchestrator + CLI + error handling
    ├── config/
    │   └── index.ts             # Loader & validasi environment (fail-fast)
    ├── constants/
    │   └── programs.ts          # Program ID DEX + helper resolveDex()
    ├── types/
    │   └── index.ts             # Tipe domain (BuyEvent, AggregatedBuyer, dst.)
    ├── services/
    │   ├── solanaService.ts     # Ekstraksi on-chain (t0, parsing BUY, cabal, tier)
    │   ├── priceService.ts      # SOL→USD (Jupiter → Coingecko)
    │   └── telegramService.ts   # Template laporan + pengiriman Bot API
    └── utils/
        ├── logger.ts            # Logger berlevel
        ├── async.ts             # sleep, backoff, batching
        └── format.ts            # Format SOL/USD/waktu, hyperlink, escape HTML
```

---

## 🚀 Quick Start

```bash
# 1. Install dependencies
npm install

# 2. Konfigurasi environment
cp .env.example .env
#    Isi SOLANA_RPC_URL, TELEGRAM_BOT_TOKEN, TELEGRAM_CHAT_ID

# 3a. Jalankan langsung (TypeScript, via tsx)
npm run dev -- <MINT_ADDRESS> --minutes 15

# 3b. Atau build lalu jalankan
npm run build
npm start -- <MINT_ADDRESS>
```

### Contoh

```bash
# Scan default 15 menit, kirim ke Telegram
npm run dev -- 7GCihgDB8fe6KNjn2MYtkzZcRjQy3t9GHdC8uHYmW2hr

# Cetak ke console saja (tanpa kirim Telegram), window 30 menit, min buy 1 SOL
npm run dev -- <MINT> --minutes 30 --min-buy 1 --dry-run

# Lewati deteksi t0 on-chain dengan t0 eksplisit (unix seconds)
npm run dev -- <MINT> --start 1716900000 --log debug
```

### Opsi CLI

| Opsi | Keterangan |
|------|------------|
| `--minutes <n>` | Panjang window sejak LP dibuat (default `WINDOW_MINUTES`, 15) |
| `--start <unix>` | t0 eksplisit (unix detik); melewati discovery on-chain |
| `--min-buy <sol>` | Override `MIN_BUY_SOL` untuk run ini |
| `--dry-run` | Cetak laporan ke console, **tidak** mengirim ke Telegram |
| `--log <level>` | `error` \| `warn` \| `info` \| `debug` |
| `-h, --help` | Tampilkan bantuan |

---

## 🔧 Konfigurasi (.env)

Lihat [`.env.example`](./.env.example) untuk daftar lengkap. Yang **wajib**:

| Variabel | Wajib | Default | Keterangan |
|----------|:-----:|---------|------------|
| `SOLANA_RPC_URL` | ✅ | — | RPC Solana (gunakan Helius/QuickNode/Triton untuk history dalam) |
| `TELEGRAM_BOT_TOKEN` | ✅ | — | Token dari @BotFather |
| `TELEGRAM_CHAT_ID` | ✅ | — | ID chat/channel tujuan |
| `MIN_BUY_SOL` | | `0.5` | Ukuran pembelian minimum |
| `WINDOW_MINUTES` | | `15` | Jendela waktu sejak LP dibuat |
| `TIER1_MAX_SECONDS` | | `10` | Batas Tier 1 vs Tier 2 |
| `TOP_LIMIT` | | `20` | Jumlah wallet teratas dikirim |
| `CABAL_MIN_WALLETS` | | `3` | Ambang jumlah wallet untuk flag cabal |
| `CABAL_SIMILARITY_TOLERANCE` | | `0.15` | Toleransi kemiripan jumlah SOL (15%) |
| `CABAL_MAX_SECONDS` | | `2` | Zona "detik ~0" untuk deteksi cabal |
| `RPC_BATCH_SIZE` / `RPC_BATCH_DELAY_MS` | | `8` / `250` | Throughput batching |
| `RPC_MAX_RETRIES` / `RPC_BACKOFF_*` | | `6` / `500`–`15000` | Exponential backoff |
| `MAX_SIGNATURE_PAGES` | | `60` | Batas aman paginasi signature |

---

## 📤 Contoh Output Telegram

```
🚀 HISTORICAL EARLY BUYERS REPORT 🚀
Token: <mint>
Filter: Min Buy 0.5 SOL | SOL Price: $148.20 (jupiter)
Window: first 15m since LP creation | Qualifying wallets: 37

⚡ TIER 1: HARDCORE SNIPERS (0-10s)
1. 🔗 7xKX...39aB | Buy: 25.0 SOL (~$3,705) | Waktu: +2s [⚠️ POTENTIAL CABAL/DEV]
2. 🔗 3mQz...99xY | Buy: 12.4 SOL (~$1,838) | Waktu: +6s

🧠 TIER 2: HIGH-CONVICTION BUYERS (10s-15m)
1. 🔗 9oPz...11zX | Buy: 8.5 SOL (~$1,260) | Waktu: +3m 12s
2. 🔗 4pRt...55aK | Buy: 5.0 SOL (~$741)   | Waktu: +7m 45s
```

(Alamat wallet adalah hyperlink HTML aktif ke Solscan.)

---

## 🧠 Cara Kerja (Ringkas)

1. **Signature history** — paginasi `getSignaturesForAddress(mint)` (dibatasi `MAX_SIGNATURE_PAGES`), diurutkan tertua→terbaru.
2. **t0 (LP creation)** — transaksi tertua pertama yang menyentuh program DEX dikenal. Bisa di-bypass dengan `--start`.
3. **Window** — ambil signature di `[t0, t0 + window]`.
4. **Parsing BUY** — batched + backoff. Sebuah wallet dihitung *buyer* bila: tx sukses, menyentuh program DEX, **wallet adalah signer**, **saldo token target naik**, dan **ada SOL/WSOL keluar**.
   - SOL terpakai ≈ `max(native_out − fee, wsol_out)` — menangani *wrap-then-swap* maupun *swap WSOL* tanpa double-count.
5. **Agregasi** per wallet → total SOL, buy pertama (untuk timing).
6. **Cabal/Dev** — cluster slot yang sama, jumlah SOL mirip (`±tolerance`), peserta `> CABAL_MIN_WALLETS` → ditandai.
7. **Tier + ranking** — ambil global TOP `TOP_LIMIT`, lalu pisah Tier 1 / Tier 2.
8. **Notifikasi** — render HTML + kirim ke Telegram (auto-chunk).

---

## ⚠️ Batasan & Catatan Produksi

- **Kedalaman history RPC**: `getSignaturesForAddress` hanya berjalan dari terbaru→tertua. Untuk token **lama / sangat aktif**, gunakan RPC ber-history dalam (Helius/Triton/QuickNode) dan/atau berikan `--start`. Jika `MAX_SIGNATURE_PAGES` tercapai, deteksi t0 bisa kurang akurat (ada peringatan di log).
- **Estimasi SOL**: pendekatan delta saldo. Rent untuk pembuatan ATA bisa menambah sedikit over-estimasi bila buyer bukan fee payer (jauh di bawah ambang 0.5 SOL).
- **Cakupan DEX**: program ID ada di [`src/constants/programs.ts`](./src/constants/programs.ts) — mudah ditambah saat DEX merilis versi baru.
- **Bukan saran finansial.** Alat riset untuk tujuan edukasi/analitik.

---

## 🛠️ Script

| Script | Aksi |
|--------|------|
| `npm run dev` | Jalankan via `tsx` (tanpa build) |
| `npm run build` | Compile TypeScript ke `dist/` |
| `npm start` | Jalankan hasil build |
| `npm run typecheck` | Type-check tanpa emit |
| `npm run clean` | Hapus `dist/` |

## Lisensi

MIT
