# Panduan Pemasangan

Dokumen ini memuat langkah pemasangan reviewer otomatis pada dua skenario: repositori yang sudah
dilayani oleh instalasi yang ada, dan deployment baru dari nol. Seluruh nilai rahasia tidak ditulis di
dokumen ini; gunakan berkas lingkungan yang sesuai.

---

## 1. Prasyarat

| Kebutuhan | Jalur A (repo tambahan) | Jalur B (deployment baru) |
|---|---|---|
| Hak pemilik organisasi GitHub | Ya | Ya |
| Host Linux dengan Docker dan Compose | Tidak | Ya |
| Alamat HTTPS publik | Tidak | Ya |
| Kredensial penyedia model | Tidak | Ya |
| Akses ke repositori ini | Tidak | Ya |

---

## 2. Jalur A — Menambahkan repositori pada layanan yang sudah berjalan

Langkah ini tidak memerlukan deployment maupun konfigurasi webhook tambahan.

1. Buka **Settings → GitHub Apps → `0xrevieweragent` → Install App**.
2. Pilih organisasi pemilik repositori.
3. Pilih **Only select repositories**, lalu pilih repositori yang dituju.
4. Verifikasi izin aplikasi:

| Izin | Tingkat |
|---|---|
| Contents | Read |
| Pull requests | Read & write |
| Issues | Read & write |
| Checks | Read & write |
| Metadata | Read |

5. Simpan konfigurasi.
6. Uji pada satu pull request:
   - buka PR kecil, lalu kirim komentar `/review` atau push satu commit;
   - pastikan komentar review muncul dari akun aplikasi;
   - pastikan check "PR Agent - Review" muncul.

Tidak diperlukan izin tulis kode: aplikasi hanya membaca kode dan menulis komentar serta check.

---

## 3. Jalur B — Deployment baru

### 3.1 Registrasi GitHub App

Daftarkan aplikasi dengan webhook yang menunjuk ke alamat publik layanan, misalnya
`https://<host-anda>/pr-agent/api/v1/github_webhooks`.

- Event: **Pull request**, **Issue comment**, **Push**.
- Izin: seperti tabel pada bagian 2 langkah 4.

### 3.2 Berkas pengaturan

Dua pilihan:

```bash
# Melalui manifest
PROVIDER_KEY=<kunci-penyedia> python3 scripts/register_app.py <kode-manifest>
```

```bash
# Manual
cp config/secrets.example.toml secrets/.secrets.toml
# isi nilai di dalamnya, lalu:
sudo chown 10001:10001 secrets/.secrets.toml
sudo chmod 400 secrets/.secrets.toml
```

Mode 400 dan pemilik UID 10001 diperlukan karena kontainer berjalan sebagai pengguna tersebut dan
membaca berkas melalui mount read-only.

### 3.3 Menjalankan layanan

```bash
docker compose config        # validasi konfigurasi
docker compose up -d --build # bangun tag yang dipin dan jalankan
curl -s http://127.0.0.1:52150/
```

### 3.4 Ingress webhook

nginx meneruskan path webhook ke layanan:

```nginx
location /pr-agent/ {
    proxy_pass http://127.0.0.1:52150/;
    proxy_set_header Host $host;
    proxy_set_header X-Real-IP $remote_addr;
    proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
    proxy_set_header X-Forwarded-Proto $scheme;
    proxy_read_timeout 900s;
}
```

Jika kontainer berada di host lain, gunakan SSH tunnel melalui `deploy/pr-agent-tunnel.service` dan
sesuaikan `ExecStart` pada unit tersebut. Pastikan port layanan hanya terikat pada loopback.

### 3.5 Verifikasi

1. `curl -s http://127.0.0.1:52150/` menjawab.
2. PR uji menampilkan check "PR Agent - Review" dan komentar review.
3. Push kedua pada PR yang sama memperbarui review, bukan membuat review ganda.
4. Log kontainer menampilkan perintah `review` dan nama model tanpa error penyedia:

```bash
docker logs -f pr-agent
```

### 3.6 Pengujian offline

```bash
python3 hooks/test_review_check.py
python3 scripts/test_register_app.py
```

### 3.7 Pemeliharaan versi

Ubah tag pada `image:` dan `build.context` secara bersamaan, jalankan ulang `docker compose up -d --build`,
lalu awasi satu review nyata. Detail ketergantungan pada internal PR-Agent ada di `docs/deployment.md`.

---

## 4. Konfigurasi model

Layanan menggunakan `reasoning_effort: none` dan batas output 32.768 token. Penetapan ini diperlukan
karena pada PR berukuran besar, effort `minimal` menghabiskan seluruh batas output untuk reasoning dan
mengembalikan konten kosong.

Perubahan model dilakukan pada `secrets/.secrets.toml`:

- `model`, `fallback_models`, `additional_reasoning_effort_models`;
- `api_base` dan `force_streaming_api_base_substrings` bila penyedia berubah.

Setelah perubahan: `docker compose restart`, lalu cerminkan nilai baru pada `config/secrets.example.toml`.
`scripts/probe_model.py` dapat membuktikan sebuah model id sebelum pergantian; skrip ini memakai kuota.

---

## 5. Daftar verifikasi akhir

- [ ] Aplikasi terpasang pada organisasi dan repositori yang benar.
- [ ] Izin sesuai tabel (tanpa izin tulis kode).
- [ ] Webhook menjawab dan log menerima event.
- [ ] PR uji menghasilkan komentar dan check.
- [ ] Push kedua tidak membuat review ganda.
- [ ] Dua pengujian offline lulus.
- [ ] Biaya satu review tercatat dan batas bulanan ditetapkan.

---

## 6. Penanganan masalah

| Gejala | Penyebab umum | Tindakan |
|---|---|---|
| Komentar kosong atau "tidak ada review" | Reasoning menghabiskan batas output | Pastikan effort `none` dan batas output 32.768 |
| Check tidak muncul | Wrapper gagal memuat | Periksa log; review tetap berjalan meski check mati |
| Webhook 404 | Path atau proxy salah | Cocokkan `/pr-agent/api/v1/github_webhooks` dengan `location` |
| Layanan gagal membaca pengaturan | Mode/pemilik berkas salah | `chown 10001:10001`, `chmod 400` |
| Review ganda pada satu PR | Event ganda atau tunnel ganda | Periksa log; satu worker (`GUNICORN_WORKERS=1`) |

---

## 7. Keamanan

- Direktori `secrets/` tidak boleh masuk repositori; nilai kunci hanya berada di host.
- Repositori yang direview bersifat read-only: aplikasi tidak menulis kode.
- Bila memakai personal access token (tanpa GitHub App), gunakan token fine-grained dengan masa berlaku
  terbatas dan simpan pada berkas mode 600.
- Kode repositori diproses oleh penyedia model; persetujuan pemilik organisasi diperlukan sebelum
  mengaktifkan review pada repositori privat.

---

## 8. Referensi

- Arsitektur dan riwayat keputusan: `docs/reviewer-agent-overview.md`
- Jaringan, tunnel, dan upgrade: `docs/deployment.md`
- Pengaturan contoh: `config/secrets.example.toml`
