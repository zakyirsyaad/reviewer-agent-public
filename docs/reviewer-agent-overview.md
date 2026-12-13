# Reviewer Agent: Arsitektur, Riwayat Evaluasi, dan Opsi Penerapan

Versi: 1.0 — 14 Desember 2026
Lingkup: sistem review otomatis pada repositori `zakyirsyaad/reviewer-agent`, dengan rencana penerapan pada `example-org/private-repo`.

---

## 1. Ringkasan Eksekutif

Sistem review otomatis saat ini berjalan dengan **PR-Agent** sebagai komponen produksi untuk repositori `zakyirsyaad/*`. Komponen tersebut dijalankan pada host Oracle, dipicu melalui webhook GitHub, dan menggunakan penyedia model OpenCode Go.

**Deep-reviewer**, agen review yang dikembangkan secara internal untuk menggantikan Greptile, belum berada pada tahap produksi. Agen tersebut masih berada pada fase benchmark dan belum memenuhi gate kualitas G1 yang ditetapkan pada dokumen desainnya. Dengan demikian, deep-reviewer belum memiliki layanan (service) yang siap dipasang.

Penerapan pada `example-org/private-repo` dapat dilakukan menggunakan PR-Agent melalui dua pendekatan: pemasangan GitHub App (realtime, memerlukan persetujuan pemilik organisasi) atau penggunaan personal access token (PAT) dengan pemanggilan manual maupun penjadwalan. Deep-reviewer belum dapat diterapkan pada tahap ini.

---

## 2. Latar Belakang

Review otomatis diperlukan untuk mengurangi beban review mekanis pada setiap pull request, meliputi:

1. identifikasi bug kecil dan ketidakkonsistenan kontrak antar modul;
2. penelusuran dampak perubahan lintas berkas;
3. penyediaan komentar awal sebelum review manusia.

Greptile telah menjalankan fungsi tersebut pada repositori privat. Sistem yang dibangun memiliki tiga sasaran: kecepatan komentar awal, cakupan lintas berkas, dan tingkat false positive yang rendah. PR-Agent memenuhi sasaran pertama dan sebagian sasaran kedua. Deep-reviewer dirancang untuk memenuhi ketiga sasaran, namun hasil evaluasi belum membuktikannya.

---

## 3. Arsitektur Sistem yang Berjalan

```
GitHub (GitHub App 0xrevieweragent)
        │  webhook
        ▼
VPS vps-host — nginx /pr-agent/api/v1/github_webhooks
        │  SSH tunnel (systemd, port 52150)
        ▼
Host Oracle (oracle-host) — docker compose
        ▼
Kontainer pr-agent (PR-Agent v0.48.0, tanpa modifikasi kode)
        ├── secrets/.secrets.toml   (mode 400, UID kontainer)
        ├── hooks/sitecustomize.py  (check-run, latest-wins, verdict)
        └── Penyedia model: OpenCode Go (endpoint kompatibel OpenAI)
```

Ketentuan teknis utama:

- **PR-Agent tidak dimodifikasi.** Kustomisasi dilakukan melalui dua mount: berkas konfigurasi dan modul `sitecustomize.py`.
- **Modul `hooks/`** menyediakan tiga fungsi: check-run "PR Agent - Review" sebagai indikator progres, mekanisme **latest-wins** (commit baru membatalkan review yang sedang berjalan untuk PR tersebut), dan penulisan verdict pada komentar terakhir.
- **Konfigurasi model** menggunakan `reasoning_effort: none`. Penetapan ini merupakan hasil investigasi atas kegagalan review pada PR berukuran besar, di mana seluruh batas output (32.768 token) terpakai untuk reasoning sehingga konten jawaban kosong. Dengan konfigurasi tersebut, review selesai dalam waktu sekitar 46 detik dan menghasilkan konten.
- **Status check** dinyatakan gagal hanya apabila review benar-benar gagal; review yang menghasilkan temuan berakhir dengan status `neutral`.

---

## 4. Riwayat Keputusan Teknis

| Periode | Kejadian | Keputusan |
|---|---|---|
| November 2026 | Review PR besar gagal dengan konten kosong | `reasoning_effort: none`, `max_output_tokens: 32768` |
| Desember 2026 | Check-run tidak mencerminkan progres review | Wrapper `sitecustomize` dan mekanisme latest-wins |
| Desember 2026 | Evaluasi index v1 (TypeScript) | 1/5; berkas Rust tidak terbaca |
| Desember 2026 | v2: dukungan Rust dan ranking berbobot | 0/5 (regresi); bonus berkas uji membanjiri bundle |
| Desember 2026 | v3: demosi berkas uji dan admission | 2/5; gate 4/5 belum tercapai |
| Desember 2026 | v4: path cost berbasis simbol | dev 3/5, hold-out 2/5; model terbaik saat ini |
| Desember 2026 | v5: diskon callee dan depth tiga | 1/5; regresi, ditolak |
| Desember 2026 | v6: pembatasan depth dan multiplisitas import | dev 3/5, hold-out 1/5; ditolak |
| Desember 2026 | v7: berkas teks, sibling direktori, repair | proxy T1 turun ke 36% dan satu kegagalan keras; ditolak |

---

## 5. Metodologi dan Hasil Evaluasi

### 5.1 Metrik index

Untuk lima pull request, sistem mengambil berkas kunci yang dibutuhkan reviewer (dilabeli oleh model dengan dua proses dan diirisi), kemudian mengukur jumlah berkas kunci yang masuk ke context bundle berukuran 60.000 karakter. Gate yang ditetapkan pada dokumen desain adalah **4 dari 5**.

| Versi | Cakupan | Dev | Hold-out |
|---|---|---|---|
| v1 | TypeScript/TSX | 1/5 | — |
| v2 | Rust dan ranking berbobot | 0/5 | — |
| v3 | Demosi berkas uji dan admission | 1/5 | 2/5 |
| v4 | Path cost berbasis simbol | 3/5 | 2/5 |
| v5 | Callee dan depth tiga | — | 1/5 (regresi) |
| v6 | Pembatasan depth dan import | 3/5 | 1/5 |
| v7 | Berkas teks, sibling, repair | — | 36% proxy (T1c) |

### 5.2 Proxy T1

Proxy T1 merupakan pengukuran signal, bukan gate G1. Sebanyak lima titik benchmark dijalankan satu kali; sebuah komentar Greptile dihitung tercakup apabila terdapat temuan berstatus `CONFIRMED` pada berkas yang sama dengan selisih baris maksimal lima.

| Konfigurasi | Cakupan komentar Greptile | Kegagalan format | Biaya |
|---|---|---|---|
| T1 (effort medium) | 10/22 (45%) | 1 | $0,339 |
| T1b (effort high) | 7/20 (35%) | 0 | $0,266 |
| T1c (v7) | 8/22 (36%) | 1 | $0,441 |

### 5.3 Kesimpulan evaluasi

Ranking telah mencapai titik jenuh. Kegagalan yang tersisa bukan disebabkan oleh urutan kandidat, melainkan oleh dua hal: berkas yang tidak terhubung ke graf, dan perilaku model pada prompt panjang yang kadang mengembalikan konten kosong. Untuk tujuan menggantikan Greptile, deep-reviewer belum memenuhi syarat; PR-Agent tetap digunakan sebagai reviewer tahap pertama.

---

## 6. Status Komponen

| Komponen | Status |
|---|---|
| PR-Agent untuk `zakyirsyaad/*` | Produksi |
| Index v4 (TypeScript dan Rust, context ranking) | Tersedia di repositori, belum digunakan reviewer produksi |
| Deep-reviewer (agen dan benchmark) | Benchmark; belum lulus G1 dan belum memiliki service |
| Review otomatis untuk repositori privat | Belum diterapkan |

---

## 7. Opsi Penerapan pada Repositori Privat

### 7.1 Opsi A — GitHub App

Persyaratan dari pemilik organisasi example-org:

1. Membuka **Settings → GitHub Apps → 0xrevieweragent → Install App** dan memilih organisasi example-org.
2. Memilih **Only select repositories → private-repo**.
3. Memastikan izin aplikasi: **Contents: Read**, **Pull requests: Read & write**, **Issues: Read & write**, **Metadata: Read**. Tidak diperlukan izin tulis kode.
4. Menyimpan konfigurasi. Webhook terpasang otomatis pada URL aplikasi yang telah ada; tidak diperlukan konfigurasi webhook per repositori.
5. Pengujian dilakukan melalui pull request kecil, dengan komentar `/review` atau commit baru, kemudian memverifikasi komentar PR, check-run, dan log kontainer.

Kelebihan: realtime, mendukung review inkremental, latest-wins, check-run, dan pemicu melalui komentar. Kekurangan: memerlukan tindakan pemilik organisasi; satu aplikasi digunakan bersama beberapa repositori.

### 7.2 Opsi B — Personal Access Token dengan Pemanggilan Manual

Pemilik repositori membuat fine-grained PAT dengan izin **Contents: Read**, **Pull requests: Read & write**, dan **Issues: Read & write**. Perintah dijalankan dari host Oracle:

```bash
docker exec -e GITHUB__DEPLOYMENT_TYPE=user -e GITHUB__USER_TOKEN=<PAT> pr-agent \
  python -m pr_agent.cli \
  --pr_url=https://github.com/example-org/private-repo/pull/<N> review
```

Kelebihan: tanpa instalasi dan sesuai untuk uji awal pada beberapa PR. Kekurangan: manual, tanpa check-run, dan komentar tercatat atas nama pemilik token.

### 7.3 Opsi C — Poller Terjadwal

Skrip pada host Oracle dijalankan setiap sepuluh menit untuk: mengambil daftar PR terbuka, melewati PR yang head SHA-nya telah direview, menjalankan PR-Agent melalui CLI, dan menyimpan state. Kelebihan: otomatis tanpa GitHub App dan tanpa webhook masuk. Kekurangan: tanpa check-run dan tanpa pemicu `/review`; jeda maksimum sepuluh menit; memerlukan pengelolaan state dan rotasi token.

### 7.4 Opsi D — GitHub Actions pada Repositori Privat

Workflow PR-Agent ditambahkan ke repositori dengan secret token. Kelebihan: tidak memerlukan host tambahan dan pemicu bersifat native. Kekurangan: memerlukan izin tulis pada repositori privat, yang bertentangan dengan ketentuan read-only yang berlaku saat ini.

### 7.5 Perbandingan

| Kriteria | GitHub App | CLI manual | Poller | Actions |
|---|---|---|---|---|
| Instalasi | Pemilik organisasi | Token | Token dan skrip | Izin tulis repositori |
| Realtime | Ya | Tidak | Sekitar 10 menit | Ya |
| Check-run | Ya | Tidak | Tidak | Ya |
| Pemicu `/review` | Ya | Tidak | Tidak | Ya |
| Kesesuaian | Produksi | Uji awal | Otomatis ringan | Jika organisasi mengizinkan |

Rekomendasi: Opsi A untuk produksi; Opsi B untuk uji awal apabila Opsi A belum dapat dilakukan; Opsi C apabila otomatisasi diperlukan tanpa GitHub App.

---

## 8. Prosedur Instalasi GitHub App

1. Konfirmasi persetujuan pemrosesan kode repositori privat oleh penyedia model.
2. Tetapkan akun pemilik instalasi aplikasi.
3. Pasang aplikasi `0xrevieweragent` pada organisasi example-org dan pilih repositori `private-repo`.
4. Verifikasi izin: Contents Read, Pull requests Read & write, Issues Read & write, Metadata Read.
5. Tambahkan `AGENTS.md` atau `CLAUDE.md` pada repositori privat sebagai aturan review (opsional).
6. Buka pull request uji, kirim komentar `/review`, dan verifikasi komentar serta check-run.
7. Catat biaya satu review pada log ledger dan tetapkan batas biaya bulanan.
8. Tetapkan penanggung jawab pemantauan false positive dan prosedur penonaktifan.

---

## 9. Biaya Operasional

- Biaya model diperkirakan **$0,02–$0,10 per review** untuk PR berukuran sedang. Pengukuran T1 menunjukkan **$0,23 untuk empat review** (sekitar $0,06 per review).
- Beban utama bukan biaya, melainkan **waktu proses**: 4–9 menit per PR berukuran besar.
- Tidak ada biaya lisensi; PR-Agent bersifat open source dan host telah tersedia.

---

## 10. Risiko dan Pengendalian

| Risiko | Pengendalian |
|---|---|
| Kode repositori privat diproses penyedia model eksternal | Persetujuan organisasi; penyedia dapat diganti; log tidak menyimpan isi kode |
| False positive | Triase manusia; effort rendah; aturan repositori melalui `AGENTS.md` |
| Review kosong pada PR besar | `reasoning_effort: none` dan batas output |
| Kebocoran atau kedaluwarsa token | Penyimpanan pada berkas environment mode 600 dan rotasi berkala |
| Ketentuan read-only private-repo | Reviewer hanya membaca kode dan menulis komentar PR, tidak menulis kode |
| Deep-reviewer belum memenuhi gate | Tidak dijanjikan sebagai pengganti Greptile; tetap pada tahap benchmark |

---

## 11. Keputusan yang Diperlukan

1. Persetujuan pemrosesan kode repositori privat oleh penyedia model untuk keperluan review otomatis.
2. Pemilihan metode penerapan: GitHub App (realtime) atau PAT (uji awal/poller).
3. Penetapan pemilik aplikasi atau token beserta penanggung jawab pemantauan.
4. Penetapan cakupan: seluruh pull request atau hanya pull request dengan label tertentu.
5. Penetapan ekspektasi: PR-Agent berperan sebagai reviewer tahap pertama yang ditriase manusia, bukan pengganti Greptile.

---

## 12. Referensi

- Ringkasan ini: `docs/reviewer-agent-overview.md`
- Konfigurasi deployment: `compose.yaml`, `hooks/sitecustomize.py`, `config/secrets.example.toml`
- Panduan operator: `README.md`
- Aturan agen: `AGENTS.md`
