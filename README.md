# Encore

**Coba online: [encore-player.vercel.app](https://encore-player.vercel.app)** · [Tuner gitar & bass](https://encore-player.vercel.app/tuner-gitar-bass-online/) · [Metronome](https://encore-player.vercel.app/metronome-online/) · [Latihan perfect pitch](https://encore-player.vercel.app/latihan-perfect-pitch/) · [Player loop A–B](https://encore-player.vercel.app/loop-ab-youtube/)

Teman latihan musikmu. Encore punya empat bagian:

- **Playlist**: media player latihan dari link YouTube, Google Drive, dan file di perangkat, dengan loop A–B dan kecepatan. Jalan di mana saja, termasuk Vercel dan HP.
- **Breakdown**: memisahkan instrumen (drum, bass, vokal, gitar, piano, lainnya), menampilkan not bass, melodi vokal, dan chord-nya. Prosesnya berat, jadi Breakdown hanya jalan di **Encore App** (Mac, Windows, Linux) di komputer pengguna. Di versi web, menu Breakdown berisi halaman download app-nya. Kalau Encore App sudah terpasang dan dibuka, klik **Hubungkan** sekali: Breakdown langsung jalan di halaman web itu (browser meminta izin jaringan lokal), tanpa buka `localhost:8765`. Saat Encore App dibuka, ia memilih sendiri: halaman online kalau ada internet dan browser bawaannya Chromium, selain itu `localhost:8765` (jalan offline). Update app di Mac dipasang oleh app sendiri lewat tombol **Update sekarang** (unduh, ganti app, nyala lagi), jadi tidak ada peringatan *Open Anyway* lagi. Di browser yang menolak (misalnya Safari), halaman menunjukkan langkah izin atau arahan membuka `localhost:8765`, yang tetap jalan offline.
- **Perfect Pitch**: latihan mengenali nada tanpa acuan, level demi level.
- **Tuner**: stem gitar, bass, ukulele, atau biola lewat mikrofon atau audio interface, sekaligus cek nada apa yang sedang masuk dan frekuensi mana yang terlalu kencang saat slap.

Playlist, Perfect Pitch, dan Tuner jalan langsung di browser (web maupun Encore App).

## Teknologi

Encore terdiri dari dua bagian: **tampilan web** (sama persis di Vercel dan di Encore App) dan **server Python lokal** di Encore App untuk analisis berat.

### Tampilan (browser)

| Teknologi | Dipakai untuk | Kenapa |
|---|---|---|
| **HTML + CSS + JavaScript murni** (ES modules, tanpa framework dan bundler) | Semua tampilan di `index.html` dan `app/*.js` | File yang sama bisa disajikan Vercel, `dev.mjs`, maupun Encore App tanpa build. Ini juga yang memungkinkan update tampilan tanpa rilis app baru (`/api/ui`) |
| **PWA** (`sw.js`, `manifest.webmanifest`) | Bisa di-install di HP/desktop dan dibuka offline | Terasa seperti app tanpa harus lewat app store |
| **YouTube IFrame Player API** | Memutar lagu YouTube di Playlist | Cara resmi memutar YouTube dengan kontrol kecepatan dan posisi |
| **Web Audio API** + **AudioWorklet** (`pitch-worklet.js`) | Tuner, deteksi nada, cek frekuensi, metronome, playback stem | Proses audio real-time dengan latensi rendah langsung di browser, tanpa server |
| **getUserMedia** | Mikrofon/audio interface untuk Tuner, kamera untuk scan QR | API bawaan browser, tanpa plugin |
| **localStorage** + `/api/sync` | Playlist dan pengaturan, disinkronkan antara versi online dan Encore App lewat `http://localhost:8765` | Tanpa akun dan tanpa database online. Datanya tetap di komputer pengguna |

### Fungsi online (Vercel)

| Teknologi | Dipakai untuk | Kenapa |
|---|---|---|
| **Vercel Functions** (Node, `api/*.js`) | `drive.js` meneruskan audio Google Drive, `title.js` mengambil judul lagu, `ui.js` memberi sha1 file tampilan untuk update otomatis | Browser tidak bisa langsung mengambil file Drive (CORS), jadi butuh perantara kecil. Region `sin1` (Singapura) supaya dekat dengan pengguna |

### Encore App (server lokal + analisis)

| Teknologi | Dipakai untuk | Kenapa |
|---|---|---|
| **Python 3.12** + **FastAPI** + **uvicorn** | Server di `localhost:8765`: antrian, library lagu, file stem/MIDI, sync | Ekosistem audio/AI paling lengkap ada di Python. FastAPI ringan dan cepat untuk API lokal |
| **yt-dlp** + **imageio-ffmpeg** | Mengunduh audio YouTube dan mengubah format audio | yt-dlp paling andal untuk YouTube. ffmpeg ikut dibundel, jadi pengguna tidak perlu install sendiri |
| **Demucs v4** (Meta) di atas **PyTorch** | Memisahkan stem drum, bass, vokal, gitar, piano, lainnya | Model open source terbaik untuk source separation. Di Mac memakai GPU Apple (MPS) |
| **librosa** (pYIN, chroma CQT) | Transkripsi not bass/vokal dan deteksi chord | Algoritma klasik yang akurat dan tidak butuh GPU |
| **Basic Pitch** (Spotify) via **onnxruntime** | Not cepat seperti slap/pop yang sulit untuk pYIN | Model ONNX-nya saja yang dipakai, jadi tidak perlu TensorFlow |
| **beat_this** (CPJKU) | Tempo, beat, dan downbeat | Lebih akurat dari deteksi beat librosa. librosa tetap jadi fallback |
| **pretty_midi**, **mir_eval** | Menulis file MIDI dan utilitas evaluasi musik | Library standar untuk MIDI dan musik di Python |
| **PyInstaller** + **pyobjc** (Mac) | Membungkus jadi app Mac/Windows/Linux, ikon Dock | Pengguna tidak perlu install Python. Mesin AI (PyTorch, besar) dipisah jadi EncoreAI supaya download pertama kecil |
| **GitHub Actions** (`release.yml`) | Build ketiga OS, smoke test, lalu terbitkan GitHub Release | Satu tag langsung menghasilkan rilis untuk semua OS |
| **uv** | Membuat venv dan install dependency | Jauh lebih cepat dari pip |

Folder `models/` berisi ekspor ONNX dari Demucs, beat_this, dan Basic Pitch (bobot fp16 supaya ukurannya setengah). Detailnya ada di `models/README.md`.

### Alur Breakdown

```
link YouTube / Drive / file
   │  yt-dlp / Drive / upload          (backend/app.py)
   ▼
audio
   │  Demucs                           pisah stem
   │  pYIN + Basic Pitch               not bass & vokal
   │  beat_this                        tempo & beat
   │  chroma + Viterbi                 chord
   ▼  (backend/pipeline.py, dijalankan mesin AI per lagu)
stem .mp3 + MIDI + analysis.json
   │
   ▼
tampilan Breakdown (app/bass.js): not, tab, chord, mixer stem
```

## Playlist

- Playlist dari daftar link (YouTube & Google Drive bisa dicampur), auto next
- **File dari perangkat**: pilih (bisa banyak sekaligus) di jendela Tambah lagu, atau tarik file ke halaman Playlist. Audio (MP3, M4A, WAV, FLAC, OGG) dan video (MP4, MOV, WebM; yang diputar suaranya). Format yang tidak bisa diputar browser (sering MKV/AVI) ditolak dengan pesan. Filenya disimpan di browser itu (bukan diupload ke mana-mana) dan dibagi ke Encore App kalau tersambung; di perangkat lain lagu ini tampil "file tidak ada di perangkat ini": klik tulisan itu atau menu ⋯ → **Pilih file lagi** untuk memilih filenya lagi tanpa mengubah urutan, catatan, dan penanda lagu. Kalau penyimpanan browser penuh, file ditolak dengan pesan itu. Tombol Breakdown mengupload salinannya ke Encore App
- Bisa langsung tempel chat daftar lagu (mis. dari WhatsApp). Judul `1) Nama Lagu`, catatan seperti *Chorus saja*, dan nama ibadah ikut terbaca, dengan preview sebelum ditambahkan
- Geser lagu untuk mengubah urutan
- Prev / Play / Pause / Stop / Next, lompat ±5s dan ±10s
- Ulang: tanpa ulang, ulang 1 lagu, ulang semua · acak
- Kecepatan 0.25×–2×, loop A–B (penanda A/B bisa digeser di progress bar)
- Bagian lagu (Intro, Verse, Chorus, …) tampil di atas progress bar untuk lagu yang sudah pernah di-Breakdown di Encore App (`/api/sections`). Klik untuk lompat, klik dua kali untuk menjadikannya loop A–B
- Equalizer 5-band (80 Hz–12 kHz, ±12 dB) dengan preset Flat, Bass +, Tanpa bass, dan Vokal. Khusus lagu Google Drive; audio YouTube tidak bisa diolah browser
- Ratakan volume (opsional, mati secara default): lagu yang terlalu kencang diturunkan, yang terlalu pelan dinaikkan (maks −12/+9 dB, dengan limiter agar tidak pecah). Tiap lagu diukur sekali dari salinan offline-nya; sebelum itu level diperkirakan sambil diputar. Khusus lagu Google Drive
- Bisa dipasang di layar HP (Add to Home Screen), dengan kontrol di layar kunci untuk audio Drive
- Audio Drive otomatis disimpan di perangkat: hemat kuota saat diputar ulang dan bisa offline
- Playlist versi online dan Encore App bisa disamakan (di browser yang sama): klik **Sambungkan playlist** di halaman Breakdown versi online. App di komputer menyimpan salinan bersama (`/api/sync`), perubahan terbaru yang menang. Audio Drive yang sudah diunduh juga dibagi lewat app (`/api/audio`): lagu yang sudah ada di app tidak diunduh lagi dari Drive. Chrome/Edge meminta izin akses jaringan lokal sekali; Safari belum dites
- Di Encore App: tombol **Breakdown** di setiap lagu

File Google Drive harus dibagikan sebagai **"Siapa saja yang memiliki link"**.

## Breakdown

- Tarik file audio atau video (MP4, MOV, MKV, dll., suaranya diambil dengan ffmpeg di app) atau tempel link YouTube / Google Drive. Lagu masuk antrian dan dianalisis satu per satu oleh Encore App; tab browser boleh ditutup, asal app-nya tetap jalan
- Dua mode:
  - **Cepat** (default, bawaan app, tanpa AI): pemisahan dengan masker spektral. Drum dari HPSS; vokal dari bunyi harmonik yang di tengah stereo dan tidak berulang (REPET-SIM); bass dari sisa harmonik di bawah ±180 Hz; sisanya "lainnya". Sekitar 1 menit per lagu di CPU. Gitar dan piano belum dipisah, dan stem masih bocor
  - **Detail (AI)**: mesin AI terpisah yang diunduh dari dalam app saat pertama dipilih. Isinya Demucs `htdemucs` + spesialis bass `htdemucs_ft` + gitar/piano dari `htdemucs_6s`, beat_this, dan Basic Pitch (PyTorch, GPU Apple/NVIDIA kalau ada). Lagu hasil mode cepat bisa di-"upgrade" lewat tombol **Detail pakai AI**
- Transkripsi bass: pYIN + deteksi petikan ulang. Bagian slap/pop memakai Basic Pitch, dan not sangat rendah diisi pYIN
- Tempo, beat & downbeat (beat_this, dirapikan jadi grid bar yang stabil; mode cepat: librosa + tebakan awal bar 4/4), chord & kunci, slash chord dari bass
- **Kunci per bagian**: modulasi (misalnya G naik ke A di chorus terakhir) ikut terbaca. Chord sheet, transpose, not balok/angka, dan MusicXML ganti kunci di bar tempat modulasi
- **Bagian lagu**: Intro, Verse, Pre-Chorus, Chorus, Bridge, Interlude, Outro tampil sebagai strip di atas ringkasan lagu. Klik untuk lompat, klik dua kali (atau `S`) untuk loop bagian itu. Caranya: bagian yang berulang dicari dari chord dan melodi vokal per bar (Laplacian segmentation, chroma diukur relatif ke kunci lokal supaya chorus setelah modulasi tetap cocok), lalu diberi nama dari ada-tidaknya vokal, seberapa sering diulang, kerasnya, dan posisinya. Lagu lama dapat bagian lagunya otomatis saat dibuka. Tebakan, jadi verse dan chorus masih bisa tertukar
- **Mixer 6 stem**: Drum, Bass, Vokal, Gitar, Piano, Lainnya (pad/synth). Masing-masing bisa mute, solo, dan diatur volumenya; semuanya kalau dijumlah persis lagu aslinya
- Satu pilihan tampilan: **Multitrack · Drum · Bass · Vokal · Piano · Gitar · Chord · Not** (bagian yang tidak ada disembunyikan)
  - **Multitrack**: semua instrumen bertumpuk di satu timeline, dengan penanda **filler** (gitar/piano/pad mengisi saat vokal diam) dan **fill drum**. Klik nama lajur untuk mute
  - **Drum**: grid 16 langkah per bar (hi-hat, snare, tom, kick), bar fill ditandai otomatis. Deteksinya memakai ciri spektrum, jadi di rekaman live snare masih bisa tertukar dengan klik kick atau simbal
  - **Bass**: grafik atau tab (4/5 senar, otomatis)
  - **Vokal**: kontur nada (vibrato, slide) plus not-notnya
  - **Piano / Gitar**: piano roll dari not polifonik (Basic Pitch, nada harmonik disaring). Gitar juga punya **tab 6 senar** (tebakan terbaik: jangkauan tangan maks. 4 fret, perpindahan minimal)
  - **Chord**: lembar chord per bar (4 bar per baris) seperti chord sheet, tanpa lirik. Transpose ke kunci mana pun, ukuran huruf A−/A+, cetak atau simpan PDF. Bar yang sedang bunyi menyala dan halaman ikut bergulir; klik bar atau chord untuk lompat ke situ
  - **Not**: melodi vokal, bass, piano, atau string & synth (untuk piano dan string diambil satu garis yang paling menonjol, cocok untuk solo dan filler) sebagai **not balok**, **not angka**, atau **huruf** (C D E), dengan nama chord di atasnya. Not yang sedang bunyi menyala dan halaman ikut bergulir; klik not untuk lompat. Not dibulatkan ke grid 1/16 (1/8 untuk lagu ≥110 BPM) mengikuti beat yang terdeteksi, jadi tempo live yang naik turun tidak merusak birama. Bisa transpose, cetak/PDF, dan export **MusicXML** untuk dibuka di MuseScore, Sibelius, Finale, dll. Hasilnya draf dari transkripsi otomatis: vokal masih bisa penuh not hiasan
- **Chart angka**: di tampilan Chord, pilih **Angka** untuk chart gaya gereja (`Do = C (Am)`, `| 6m . . . | 4 . . . |`): chord ditulis relatif ke Do (minor ikut Do relatifnya, mayor di 2/3/6 ditulis `Maj`, nada di antaranya pakai `#`), titik untuk ketukan tanpa ganti chord, 4 bar per baris, dan nama bagian lagu di kiri. Modulasi menulis `Do = ...` baru. **Edit** membuka chartnya sebagai teks: tambah `break`, `(half)`, catatan drum, atau hit seperti `4 4 4..4 .5`, lalu Simpan (per lagu, di browser ini). Selama jumlah bar tidak berubah, bar tetap bisa diklik untuk lompat dan menyala saat diputar. Cetak / PDF ikut
- **Chord lengkap**: mayor/minor plus 7, maj7, m7, sus2, sus4, add9, dim, dan slash chord. Not bass ikut membantu (misalnya C dengan bass A dibaca Am7). Ambang batasnya sengaja konservatif
- **MIDI** per bagian: bass, vokal, piano, gitar, drum
- Loop dan speed tanpa ubah nada
- **Click** (tombol `K`): metronome yang mengikuti beat hasil deteksi, jadi ikut tempo lagu yang naik-turun, dengan aksen di ketukan pertama tiap bar. **Hitung** memberi hitungan 1 bar sebelum lagu mulai, waktunya diatur supaya beat pertama lagu jatuh tepat setelah hitungan terakhir. Ikut speed dan loop
- **Export audio**: centang satu atau beberapa versi sekaligus (sesuai mixer, minus one per instrumen, atau satu instrumen saja), tiap versi jadi satu MP3. Bisa ditambah click dan ikut nada yang sedang dipakai. Stem cukup didekode sekali untuk semua versi
- Library (hasil analisis, stem, MIDI, audio asli) disimpan di komputer: `~/Library/Application Support/Encore` (Mac), `%APPDATA%\Encore` (Windows), `~/.local/share/encore` (Linux)
- Lagu yang dianalisis dengan algoritma lama ditandai **versi lama**

**Batasan:**

- Mode cepat kadang membaca tempo setengah atau dua kali lipat, dan stem-nya tidak sebersih mode AI
- Mode AI: mesin AI ±300–450 MB, lalu model AI ±500 MB saat lagu pertama (sekali saja)
- Butuh laptop/PC, RAM 8 GB+. Di Mac chip Apple lagu 4 menit selesai dalam beberapa menit; di Windows/Linux tanpa GPU NVIDIA (build-nya CPU) bisa jauh lebih lama
- Link YouTube butuh `deno` atau `node` terpasang di komputer itu supaya selalu bisa diunduh; tanpa itu sebagian video bisa gagal. Upload file atau link Drive selalu bisa
- App belum ditandatangani Apple/Microsoft, jadi pertama kali dibuka muncul peringatan (lihat halaman Breakdown di web atau catatan rilis)

## Perfect Pitch

- 60 level dalam 5 tahap: **Pemula** (7 not natural) → **Dasar** (lengkap 12 not) → **Menengah** (2–3 oktaf, suara organ) → **Mahir** (semua warna suara, bunyi lebih singkat, akor mayor) → **Master** (4 oktaf, akor mayor & minor)
- Tiap level: pemanasan (putar not-notnya sesuka hati), lalu kuis. Lulus kalau benar minimal 80%; tiap tahap ditutup ujian
- Jawab lewat keyboard piano di layar atau tombol `C`–`B` (Shift untuk ♯)
- Tanpa akun: progres disimpan di browser, dan ikut tersinkron antara versi online dan Encore App di browser yang sama. Level mana pun bisa langsung dipilih

## Tuner

- Mendeteksi nada dari mikrofon (algoritma YIN): nama not + oktaf, solfa, frekuensi (Hz), dan selisihnya dalam sen. Jarum hijau kalau selisihnya ±5 sen
- Pilihan alat: **Kromatik**, **Gitar**, **Gitar Drop D**, **Bass 4 senar**, **Bass 5 senar** (sampai B rendah ±31 Hz), **Ukulele**, **Biola**
- Senar terdekat dipilih otomatis, dengan petunjuk kencangkan/kendorkan. Klik senar untuk mendengar nada acuannya dan mengunci tuner ke senar itu
- Nada acuan A4 bisa diubah (415–466 Hz, standar 440)
- **Pilih input**: mikrofon bawaan, Ampero / audio interface USB, dll. Pilihan diingat. Bar level di sebelahnya menunjukkan apakah suara benar-benar masuk
- **Cek frekuensi** (tombol `T`): spektrum live 30 Hz–16 kHz. Tiap slap / pop / petikan direkam otomatis, lalu tiap band (Low-mid, Mid, Slap/attack 2–5 kHz, Presence, Click/air 8–16 kHz) dibandingkan ke Body (30–300 Hz). Tabel per nada memberi tanda merah kalau satu nada 3 dB lebih kencang dari rata-rata nada lain di band itu
- Butuh izin mikrofon dan HTTPS (atau localhost). Mikrofon otomatis mati saat pindah halaman

## Metronome

- Tempo 30–300 BPM: slider, tombol ↑ ↓, atau **Tap tempo** (ketuk mengikuti lagu). Nama tempo (Largo, Andante, Allegro, ...) ditampilkan
- Birama 2/4, 3/4, 4/4, 5/4, 6/8, 7/8, atau tanpa birama. Klik titik ketukan untuk mengganti jadi aksen, biasa, atau diam (pola diingat per birama)
- Pecahan ketukan: ♩, ♫ seperdelapan, triol, ♬ seperenambelas, dengan hitungan "1 e & a" di layar
- Suara klik, kayu, atau beep, plus volume. Dijadwalkan lewat jam audio (Web Audio), jadi tetap presisi walau layar sibuk
- Otomatis berhenti saat pindah halaman atau saat audio lain diputar
- **Daftar lagu**: simpan setelan tiap lagu (tempo, birama, ketukan, aksen) dengan nama, klik untuk memakainya lagi. Pindah lagu dengan tombol ‹ › atau `[` `]` / Page Up / Page Down (pedal page turner bisa dipakai). Lagu yang diubah setelannya menampilkan **Simpan ubahan**; menu ⋯ untuk ganti nama, timpa, urutkan, dan hapus (bisa diurungkan). Daftarnya ikut tersambung antara versi online dan Encore App, dan saat sync, memilih lagu ikut ke semua perangkat
- **Kedip** (opsi, default mati): seluruh layar dibagi sesuai jumlah ketukan (4/4 jadi 4 kolom) dan kolom ketukan yang berbunyi menyala, aksen lebih terang, ketukan diam tetap gelap
- Selama metronome jalan, layar dijaga tetap menyala (Screen Wake Lock), dengan info singkat saat mulai
- **Sync** (tombol `S`): samakan ketukan di beberapa perangkat. Satu perangkat jadi **Diikuti** dan menampilkan QR + kode, perangkat lain jadi **Mengikuti** dengan **Scan QR** (kamera langsung terbuka di halaman ini; BarcodeDetector bawaan browser, atau jsQR untuk Safari), scan pakai aplikasi kamera HP, atau mengetik kodenya. Jam tiap perangkat diukur (ping) supaya klik jatuh di saat yang sama. Tempo, birama, ketukan, aksen, dan Mulai/Stop dari perangkat mana pun ikut ke semua. Daftar lagu perangkat patokan dipakai semua perangkat (pilih, tambah, ubah dari mana pun), perangkat yang mengikuti bisa menyalin daftarnya; suara dan volume tetap per perangkat. Ada geser suara ±300 ms untuk speaker Bluetooth yang telat. Koneksi lewat WebRTC (PeerJS cloud hanya untuk perkenalan), butuh internet; paling lancar di Wi-Fi yang sama

## Encore App

`backend/` berisi server Python (FastAPI) yang menyajikan tampilan yang sama plus pipeline analisisnya. `backend/main.py` menyalakan server di http://localhost:8765 lalu membuka browser.

App-nya dibangun dua bagian supaya download pertama kecil:

- **Encore** (`backend/encore.spec`): server + mode cepat, tanpa PyTorch
- **EncoreAI** (`backend/engine.spec`, `backend/engine.py`): mesin AI. App mengunduhnya dari GitHub Release versi yang sama (`backend/version.py`) ke folder data, lalu menjalankannya sebagai proses terpisah per lagu (`backend/ai.py`). Dari source, mesin AI langsung pakai Python yang sama kalau torch & demucs terpasang

Jalankan dari source (klik dua kali `start.command`, atau):

```bash
uv venv --python 3.12 .venv
uv pip install --python .venv/bin/python -r backend/requirements.txt
uv pip install --python .venv/bin/python --no-deps basic-pitch
.venv/bin/python backend/main.py
```

Build executable di komputer sendiri (hasilnya di `dist/`, hanya untuk OS yang sedang dipakai):

```bash
uv pip install --python .venv/bin/python pyinstaller pillow
.venv/bin/pyinstaller --noconfirm backend/encore.spec
.venv/bin/pyinstaller --noconfirm backend/engine.spec
# mode cepat, lalu mode AI dengan mesin hasil build (Windows/Linux: dist/Encore/Encore)
.venv/bin/python backend/smoke_test.py dist/Encore.app/Contents/MacOS/Encore dist/EncoreAI/EncoreAI
```

**Update tampilan tanpa rilis baru:** setiap halaman Encore App dibuka, app membandingkan file tampilannya (`index.html`, `sw.js`, `app/`) dengan versi online lewat `/api/ui` (`api/ui.js`, berisi sha1 tiap file). Kalau ada yang beda, muncul "Memperbarui tampilan…", file yang berubah diunduh ke folder data app (`ui/`), lalu halaman reload sendiri. Perubahan backend tetap butuh rilis. Kalau tampilan baru butuh endpoint yang belum ada di app lama, naikkan `API` di `api/ui.js` dan `UI_API` di `backend/version.py` bersamaan; app lama lalu tetap memakai tampilannya sendiri. Dari source fitur ini mati (file repo yang dipakai); untuk mengetes, set `ENCORE_UI_SOURCE=http://localhost:8780`.

**Rilis untuk Mac, Windows, dan Linux sekaligus:** naikkan `APP_VERSION` di `backend/version.py`, lalu push tag yang sama. GitHub Actions (`.github/workflows/release.yml`) membangun app dan mesin AI untuk ketiga OS, menjalankan smoke test (klip pendek di mode cepat lalu mode AI) di tiap OS, lalu menerbitkan GitHub Release. Halaman download di web selalu menunjuk ke rilis terbaru.

```bash
git tag app-v1.1.0 && git push origin app-v1.1.0
```

## Jalankan versi web

```bash
node dev.mjs
```

Lalu buka http://localhost:8780. `dev.mjs` menyajikan versi web plus fungsi `api/` (Drive & judul) sama seperti di Vercel. Breakdown di sini menampilkan halaman download app. Port 8765 sengaja dibiarkan untuk Encore App, karena versi online menyinkronkan playlist ke sana.

## Deploy ke Vercel

Import repo ini di Vercel, pilih Framework Preset **Other**, lalu Deploy. Yang ter-deploy hanya `index.html`, `app/`, dan `api/` (lihat `.vercelignore`). `api/drive.js` meneruskan audio Drive dan `api/title.js` mengambil judul lagu.

## Struktur

| Path | Isi |
|---|---|
| `index.html`, `app/` | Tampilan: `core.js`, `playlist.js`, `bass.js` (Breakdown), `ear.js` (Perfect Pitch), `tuner.js` (Tuner), `metronome.js` (Metronome), `metrosync.js` (Sync metronome), `qrscan.js` (scan QR pakai kamera), `spectrum.js` (Cek frekuensi), `aimode.js` (mode cepat/AI), `getapp.js` (halaman download), `sync.js`, `tour.js` (tur Cara pakai), `main.js`, `styles.css` |
| `app/config.js` | Alamat rilis Encore App |
| `api/` | Fungsi Vercel untuk Drive & judul |
| `backend/app.py` | Server Encore App: antrian, library, file stem/MIDI, Drive & judul |
| `backend/pipeline.py` | Analisis: Demucs, pYIN, Basic Pitch, beat_this, chord, drum, MIDI |
| `backend/main.py` | Pembuka app (server + browser, ikon Dock di Mac) |
| `backend/ai.py`, `backend/engine.py` | Mesin AI: unduh/pasang, dan program yang menjalankan analisis AI |
| `backend/version.py` | Versi app (= tag rilis) |
| `backend/encore.spec`, `backend/engine.spec`, `backend/smoke_test.py` | Build PyInstaller dan tes hasil build |
| `dev.mjs` | Server lokal untuk versi web |

## Shortcut keyboard

**Playlist:** `Space` play/pause · `N`/`P` next/prev · `S` stop · `R` mode ulang · `←`/`→` 5 detik · `J`/`L` 10 detik · `[`/`]` kecepatan · `A`/`B`/`C` loop A–B

**Breakdown:** `Space` play/pause · `←`/`→` 2 detik · `A`/`B` titik loop · `L` loop on/off · `Esc` hapus loop · `[`/`]` bagian lagu sebelumnya/berikutnya · `S` loop bagian ini · `M` multitrack · `V` bagian berikutnya · `T` grafik ↔ tab (bass, gitar) · `1`–`6` mute kanal mixer

**Perfect Pitch:** `Space` putar soal lagi · `C`–`B` jawab not (Shift untuk ♯) · `Enter` mulai / lihat jawaban / soal berikutnya · `←`/`→` level sebelumnya / berikutnya · `Esc` keluar dari latihan

**Tuner:** `Space` nyalakan/matikan mikrofon · `T` ganti Tuner / Cek frekuensi · `1`–`6` bunyikan & kunci senar
