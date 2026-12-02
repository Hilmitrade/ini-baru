# AI Trader Office 🏢

Dashboard web bergaya "kantor trader" untuk memantau tim AI trading secara real-time di **Binance USDT-M Futures** (TF M5).

## Tim Agent

| Agent | Peran | Tugas |
|---|---|---|
| **Ablay** | Analyzer | Analisa presisi BTCUSDT, ETHUSDT + 50 pair teratas, TF M5 (EMA 9/21, RSI 14, ATR, momentum, volume) |
| **Wahid** | Executor | Mengukur probabilitas sinyal Ablay, memutuskan long/short, aturan **1-entry aktif** (tidak ada entry baru sampai posisi sebelumnya hit SL/TP) |
| **Jesly** | Risk Manager | Menyesuaikan leverage agar SL tercapai sebelum likuidasi; margin/SL/TP sesuai SOP di menu pengaturan |
| **Rido** | Jurnalis | Jurnal setiap transaksi, winrate, P&L, laporan milestone |

## Fitur

- 🏢 Ruangan 2.5D apartemen terang: 4 meja komputer, karakter blok ala Roblox dengan animasi kerja (mengetik, berpikir, memantau, melapor) dan indikator status yang menyala saat bekerja
- 📊 Data market real-time dari endpoint publik Binance USDT-M Futures (tanpa API key untuk data market)
- ⚙️ **Pengaturan 1**: tambah API Key + API Secret (disimpan lokal di server, `.data/config.json`, tidak pernah dikirim keluar)
- 🌐 **Pengaturan 2**: tampilkan **IP publik aplikasi** untuk di-whitelist di Binance API Management
- 🛡 **Pengaturan 3**: SOP risiko Jesly (margin %, SL %, RR, leverage maks, ambang probabilitas, jumlah pair)
- 🏆 Milestone: target profit dari saldo awal Binance, dengan peningkatan ×2 per milestone
- 🔒 **Gate live trading**: eksekusi order live default **MATI**. Menyalakannya membutuhkan konfirmasi eksplisit (`AKTIFKAN LIVE TRADING`) langsung dari dashboard.

## Menjalankan

```bash
node server.js
# buka http://localhost:3000
```

Tanpa dependency npm — cukup Node.js ≥ 18.

> Agar trading berfungsi, kunci API harus punya izin **Futures** dan IP aplikasi harus didaftarkan di **Binance → API Management → IP Restriction** (fitur "Unrestricted" lebih mudah, tapi kurang aman).

## ⚠️ Peringatan Risiko

Tidak ada sistem trading yang bisa menjamin profit. SOP margin 100% + SL 15% sangat agresif: satu posisi loss dapat menghapus porsi besar saldo. Jesly membatasi leverage (`lev ≤ 98/SL%`) hanya untuk memastikan SL menyentuh sebelum likuidasi — bukan untuk menjamin profit. Gunakan hanya dana yang siap Anda kehilangan.
