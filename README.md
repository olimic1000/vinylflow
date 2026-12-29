# 🎵 VinylFlow

**Digitize vinyl 10x faster. Open source.**

Turn your vinyl recordings into perfectly tagged, organized digital files in minutes — not hours. VinylFlow automates track splitting, Discogs metadata tagging, cover art embedding, and vinyl-style numbering (A1, A2, B1, B2).

![VinylFlow Demo](docs/demo.gif)

---

## Use VinylFlow

- 🖥️ **Desktop apps:** install builds from [vinylflow.app/install](https://vinylflow.app/install)
- 🐳 **Docker (self-hosted):** run locally via [Quick Start (Docker)](#quick-start-docker)
- ⚙️ **Python local mode:** see [Manual Setup (Non-Docker)](#manual-setup-non-docker)

---

## The Problem

Digitizing a vinyl record manually takes **20–30 minutes per album**: record in Audacity, manually find track boundaries, split, export, look up metadata, type it all in, find cover art, embed it. Multiply that by a collection of hundreds of records and it's a weekend project that never ends.

## The Solution

VinylFlow does it in **3 minutes**. Upload your recording, pick the album from the Discogs results it finds for you, check the detected tracks, and hit process. Done.

---

## Features

- **Automatic silence detection** — intelligently finds track boundaries in your recording
- **Guided detection** — the Discogs track lengths are aligned to the gaps between songs, so one wrong length no longer shifts later cuts; a side picker (full album, per disc, per side) sets how many tracks to place, and **Snap to Discogs** places them again on demand
- **Discogs first** — selecting a recording searches Discogs from its file name right away; result cards show artwork, track count, whether Discogs lists track lengths, and how well the lengths fit your recording
- **Borrow track lengths** — when the chosen sides of a release lack lengths, **Find lengths from other pressings** (Release card) looks at other releases of the same master and offers the ones whose track list matches; **Use these lengths** fills in only the missing lengths (marked "Lengths borrowed from …", with Undo) and places the tracks again; the tags still come from the release you picked
- **Split index tracks** — a Discogs index track (a suite or classical work listed over several positions) is exported as one track by default; **Split into parts** (Release card) exports each movement as its own track, titled "Work: Movement" (optionally without the work prefix) with a `WORK` tag, and **Keep as one track** (or Undo) puts it back
- **Multiple output formats** — FLAC (lossless), MP3 (320kbps), or AIFF (lossless); FLAC and AIFF keep a 16-bit recording at 16-bit (or choose 24-bit in Settings)
- **Audio processing** — optional rumble filter, hum removal (50 or 60 Hz mains hum, suggested when a recording has it) and click & pop removal (Light, Medium or Strong) in the Export card; your choices are remembered as the default and the original is never changed
- **Click scan and per-track click removal** — **Scan for clicks** (Tracks header) marks where click removal would act with red ticks along the waveform and lists a click count per track; each track can also have its own click removal strength (or Off) instead of the panel's
- **Multiple input formats** — WAV and AIFF recordings supported
- **Import from a folder** — large recordings are read in place from a read-only folder instead of being uploaded through the browser; see [Import from a folder](#import-from-a-folder-no-upload)
- **Vinyl-style numbering** — proper A1, A2, B1, B2 track notation
- **Rich tags** — multi-artist credits keep Discogs' join strings ("Simon & Garfunkel") without disambiguation suffixes ("Nirvana (2)" → "Nirvana", also in folder names), album artist is always set, compilations carry per-track artists and the compilation flag, and unknown values are left out instead of written empty
- **Classical credits** — for releases with the Discogs genre "Classical", composers (from composer credits, else a lone release artist with no performing credit, when the release credits no composer), conductor, ensembles and soloists (allowlisted performing roles only, honouring credit track ranges such as "A1 to A3", also on a suite's movements) are tagged, and ARTIST lists soloists, then ensembles, then the conductor when the credits cover every performer in the artist line (otherwise it stays as Discogs has it); production credits are never written
- **Cover art** — downloads and embeds album artwork automatically
- **Interactive waveform editor** — drag regions to fine-tune track boundaries
- **Batch queue** — process multiple records with real-time progress
- **Remote access** — control from any device on your network (phone, tablet, laptop)

---

## Quick Start (Docker)

**Recommended path:** Docker (stable). If you prefer local Python, see [Manual Setup (Non-Docker)](#manual-setup-non-docker).

### Prerequisites

You'll need:
- **Docker Desktop** (free) — [Download here](https://www.docker.com/products/docker-desktop/)

That's it! Git is optional (see Step 1 below). No need to mess with configuration files — VinylFlow will guide you through setup in your browser.

## 1. Get VinylFlow

### Option A: Download ZIP (easiest — no Git required)

1. Go to [github.com/olimic1000/vinylflow](https://github.com/olimic1000/vinylflow)
2. Click the green **Code** button, then **Download ZIP**
3. Unzip the folder to a location you can find (like your Downloads or Desktop)
4. Open the unzipped `vinylflow` folder

### Option B: Clone with Git (for terminal users)

```bash
git clone https://github.com/olimic1000/vinylflow.git
cd vinylflow
```

## 2. Start VinylFlow

1. **Open your terminal:**
   - **Mac:** Open "Terminal" app (or iTerm)
   - **Windows:** Open "Command Prompt" or "PowerShell"
   - **Linux:** Open your terminal application

2. **Navigate to the VinylFlow folder:**
   - If you downloaded the ZIP, type `cd ` (with a space after) and drag the `vinylflow` folder into the terminal window, then press Enter
   - Or type the full path, like: `cd ~/Downloads/vinylflow` or `cd C:\Users\YourName\Downloads\vinylflow`
   - **Windows shortcut:** In File Explorer, open the vinylflow folder, click the address bar, type `cmd` and press Enter

3. **Start VinylFlow:**
   ```bash
   docker compose up -d
   ```

4. **Open your browser** and go to **http://localhost:8000**

### Accessing from other devices (LAN)

By default the port is published on `127.0.0.1` only, so VinylFlow is reachable just from the computer running it. To open it from a phone or another computer, add `BIND_ADDRESS=0.0.0.0` to your `.env` and run `docker compose up -d` again, then browse to `http://<your-computer's-IP>:8000`. To reach it by a hostname instead of an IP, also add `VINYLFLOW_ALLOWED_HOSTS=<name>` (e.g. `nas.local`) to your `.env`.

**Risk:** VinylFlow has no authentication, and the API can change the output folder and write files there. Anyone who can reach the port can use it, so only enable this on a trusted network.

### Import from a folder (no upload)

A full album recorded at 24-bit/96 kHz is about 1.5 GB, and uploading it through the browser copies it into the container. Instead, put your recordings in the `incoming/` folder next to `docker-compose.yml` (created on first start) and use the **Import from folder** tab: VinylFlow reads them where they are.

- To use a folder you already have, set `IMPORT_FOLDER=/path/to/your/recordings` in `.env` and run `docker compose up -d` again.
- The folder is mounted **read-only**: VinylFlow never modifies, moves or deletes your recordings. Removing a file from the queue (or the automatic temp clean-up) only deletes VinylFlow's own preview and analysis files.
- Subfolders are listed (up to 3 levels). A file that was changed in the last few seconds shows as "Still copying…" until the copy finishes. A file already in the queue can be imported again; it reuses the existing entry. The list marks files "In queue" or "Complete".
- Desktop app: the import folder is `~/Music/VinylFlow/Incoming`, and **Choose files…** opens any WAV/AIFF on your computer in place.
- Running without Docker or the desktop app: set `VINYLFLOW_IMPORT_DIR` to the folder (for example in `.env`). The import folder can't be changed from the web UI.

## 3. First-Run Setup

When you open VinylFlow for the first time, you'll see a welcome screen that guides you through setup in seconds:

![VinylFlow Setup Screen](docs/modal.jpg)

1. **Get your free Discogs API token** — Click the link in the setup screen or visit [discogs.com/settings/developers](https://www.discogs.com/settings/developers)
2. **Generate a new token** — Click "Generate new token" on the Discogs settings page
3. **Copy and paste** — Paste your token into VinylFlow's setup screen
4. **Click Continue** — Done! VinylFlow validates the token and you're ready to digitize

**That's it!** 🎵 No hidden files, no terminal commands, no restart needed. Your token is saved securely and persists across Docker restarts.

**Tip:** You can update your token anytime from the Settings (⚙️) menu in VinylFlow.

## Desktop Apps (Beta)

VinylFlow desktop apps are available for macOS and Windows (beta track).

- Installer downloads: [vinylflow.app/install](https://vinylflow.app/install)

- Desktop beta work is published from `desktop-beta`
- `main` remains the stable Docker-first channel
- For local desktop mode, run: `python desktop_launcher.py`
- Packaging/release scripts are in `scripts/`

### Developer Branch Note

To avoid accidental promotion of beta app work:

- Open desktop feature PRs into `desktop-beta`
- Keep `main` for stable/docs/release-safe changes
- Promote desktop work to `main` only when explicitly ready

For full branching and release details, see [docs/BRANCHING_STRATEGY.md](docs/BRANCHING_STRATEGY.md).

---

## Manual Setup (Non-Docker)

For tech-savvy users who prefer managing their own Python environment.

### Prerequisites

You'll need to install these system dependencies first:

- **Python 3.11 or later**
- **FFmpeg** (handles all audio processing and format conversion: MP3, FLAC, AIFF)
- **FLAC encoder** (optional, provides dedicated FLAC encoding tools)
- **libsndfile1** (optional, audio I/O library)

**Installation by OS:**

**macOS** (using Homebrew):
```bash
brew install python@3.11 ffmpeg flac libsndfile
```

**Ubuntu/Debian**:
```bash
sudo apt-get update
sudo apt-get install python3.11 python3.11-venv ffmpeg flac libsndfile1-dev
```

**Windows**:
- Install [Python 3.11+](https://www.python.org/downloads/) (check "Add to PATH" during installation)
- Download [FFmpeg](https://ffmpeg.org/download.html) and add it to your PATH
- FLAC and libsndfile are bundled with FFmpeg on Windows

### Installation Steps

```bash
# 1. Clone the repository
git clone https://github.com/olimic1000/vinylflow.git
cd vinylflow

# 2. Create and activate a Python virtual environment
python3 -m venv venv
source venv/bin/activate  # On Windows: venv\Scripts\activate

# 3. Install Python dependencies
pip install -r requirements.txt

# 4. Start the server
python -m uvicorn backend.api:app --host 0.0.0.0 --port 8000
```

Open **http://localhost:8000** in your browser.

### First-Run Setup (Non-Docker)

Just like with Docker, VinylFlow will show you a welcome screen on first run:

1. Visit [discogs.com/settings/developers](https://www.discogs.com/settings/developers) and generate a free API token
2. Paste it into the VinylFlow setup screen
3. Click Continue — done!

Your token is saved to `config/settings.json` and works immediately without restart.

**Alternative (for advanced users):** You can still use a `.env` file if you prefer:

```bash
cp .env.example .env
```

Edit `.env` and add your token:

```ini
DISCOGS_USER_TOKEN=your_token_here
DEFAULT_OUTPUT_DIR=~/Music/VinylFlow
```

**Notes:**
- The `output/` and `temp_uploads/` directories are created automatically
- To import recordings in place instead of uploading them, add `VINYLFLOW_IMPORT_DIR=~/Music/VinylFlow/Incoming` (or any folder) to `.env`
- You can adjust silence detection and other settings in `.env` (see [Configuration](#configuration) below)
- To stop the server, press `Ctrl+C` in the terminal

---

## How It Works

1. **Add** — import a WAV or AIFF recording from the import folder, or drag and drop it to upload
2. **Pick the release** — VinylFlow searches Discogs from the file name as soon as you select the recording. Result cards fill in their track lists as they load; releases with complete track lengths are marked, and the one whose lengths best fit your recording is flagged "Best fit". Edit the search box to look again; **Load more results** adds the next 12 (up to three pages per search). Know the exact pressing? Paste its Discogs release link or number (`discogs.com/release/2874426`, `r2874426`, `2874426`) under **Know the exact pressing?** to skip the search. The chosen release stays in a card above the waveform (cover art, a link to Discogs, **Change release**)
3. **Choose the sides, detect** — if the release has several sides, VinylFlow suggests which one(s) your recording holds by comparing the Discogs lengths with the length of the music (side chips plus Full album / per-disc presets; change them any time). Picking a release then places exactly that many tracks, using the Discogs lengths and the silences between songs, and marks where the lengths expect each break with dashed lines on the waveform. After you have moved boundaries by hand, changing the release or sides asks before placing them again. **Snap to Discogs** places them again on demand (Undo brings your boundaries back). No Discogs token, or no good match? Use **Skip Discogs — detect tracks by silence only**; **Try Discogs again** takes you back to the search once tracks exist
   If the release lacks lengths for the chosen sides, **Find lengths from other pressings** (Release card) checks other versions of the same master. A pressing is offered only when its track titles match exactly (no guessing); one whose lengths differ from the ones you already have is listed last, with a note. **Use these lengths** fills only the missing ones, re-detects, and can be undone.
4. **Check the track table** — one table lists every detected track: its Discogs track (already mapped for the chosen sides; change any row by hand), start and end, a **Length** you can type (`3:45`, `3:45.5`, `1:02:03` or seconds; the end moves, and a track that began exactly where this one ended follows), the Discogs length and the difference (`+4s`, with its sign, not only a colour). Each row has ⇤ and ⇥ to hear 3 seconds either side of its cuts, ▶️ to play that track in the waveform (press again to pause), Adjust for exact start and end times, Ignore and Delete. **Scan for clicks** adds a **Clicks** count per track and red ticks under the waveform (it scans at Medium while click removal is off; hard drum hits can be counted as clicks too), and the **Declick** column sets click removal for one track (Default follows the panel, or choose Off/Light/Medium/Strong). **Reverse** flips the mapping. On a narrow window the table scrolls sideways
5. **Play** — the waveform has one **Play / Pause** button (the Space bar does the same unless you are typing or a button has focus); click the waveform to jump there. Zoom with the 🔍 buttons, or with ⌘ + scroll wheel (Ctrl on Windows and Linux) or a trackpad pinch around the pointer; a scrollbar under the waveform appears when zoomed in. The played part is dark blue and the current track's region is highlighted
6. **Export** — choose FLAC, MP3, or AIFF, optionally turn on the **Rumble filter**, **Hum removal** (VinylFlow listens to the quiet stretches of your recording and offers it, with the 50 or 60 Hz it found, when it hears mains hum; use it only if you hear hum, because it can quiet bass notes close to the hum frequencies) and pick a **Click & pop removal** strength in the **Audio processing** panel (each choice is saved as your default straight away; stronger click removal catches fainter clicks but takes longer; above 48 kHz, Medium and Strong run as Light), optionally turn on **Album gain** and **ReplayGain tags** (see Loudness below), then **Process & Save**: tracks are split, converted, tagged, and saved with cover art. Settings (⚙️) holds the same options plus **FLAC/AIFF bit depth** (**Match source** keeps a 16-bit recording at 16-bit; **24-bit** always writes 24-bit)

Your files appear in the `output/` folder, organized as `Artist - Album/A1-Track Name.flac`.

---

## Output Example

```
output/
└── Aril Brikha - Departure/
    ├── A1-Groove La Chord.flac
    ├── A2-Art Of Vengeance.flac
    ├── B1-Ambiogenesis.flac
    ├── B2-Deeparture In Mars.flac
    └── folder.jpg
```

Each file includes embedded metadata: artist, album, title, track number, year, label, Discogs ID, and cover art.

---

## Who Is This For?

- **DJs** digitizing crate finds for digital sets
- **Vinyl collectors** preserving and cataloguing collections
- **Record labels** archiving back catalogs
- **Music lovers** who want their vinyl in lossless digital

---

## Configuration

**Discogs Token**: Managed via the web UI (Settings ⚙️ menu)

**Audio Processing Settings**: Adjust in the app via Settings (⚙️), or for advanced users, edit `config/settings.json` or `.env`:

```ini
# Silence detection (adjust if tracks aren't splitting correctly)
DEFAULT_SILENCE_THRESHOLD=-40      # dB — increase to -35 if tracks are merging
DEFAULT_MIN_SILENCE_DURATION=1.5   # seconds — decrease to 1.0 for short gaps
DEFAULT_MIN_TRACK_LENGTH=30        # seconds — ignore segments shorter than this

# FLAC compression (0-8, higher = smaller files)
DEFAULT_FLAC_COMPRESSION=8
```

**Audio processing defaults**: `RUMBLE_FILTER` (true/false), `HUM_FILTER` (true/false), `HUM_FREQ` (`50` or `60`), `DECLICK` (`off`, `light`, `medium`, `strong`) and `BIT_DEPTH` (`source` or `24`) in `config/settings.json` (or `.env`); they default to off / off / 60 / off / source.

**Loudness**: **Album gain** (off by default) applies one volume change to every exported track so the album reaches about -14 LUFS while keeping peaks at about -1 dBTP or below (no limiter, and the measurement is rounded to 0.1 dB, so a peak can land a fraction of a dB over; tracks keep their loudness relative to each other, and a 16-bit export gets dither). **ReplayGain tags** (off by default, because players that support them change their playback volume) add track and album ReplayGain 2.0 tags (-18 LUFS reference) measured on the finished files; the audio itself is not changed. Keys `ALBUM_GAIN` and `REPLAYGAIN` in `config/settings.json` (or `.env`). If measuring fails, that step is skipped with a warning and the export still succeeds.

**Config Priority**: `config/settings.json` (UI-editable) → `.env` (manual) → environment variables (Docker)

**Track Numbering**: Configurable via Settings (⚙️) or by setting `TRACK_NUMBERING` in `config/settings.json`:
- `vinyl` — writes the vinyl position (e.g. `A1`, `B2`) directly as `TRACKNUMBER`. Preserves vinyl notation but some players (Jellyfin, Roon) may mis-sort tracks.
- `sequential_disc_per_lp` *(default)* — writes integer `DISCNUMBER` (A+B = disc 1, C+D = disc 2) and sequential `TRACKNUMBER` across both sides of each LP, with track/disc totals (`TRACKTOTAL`/`DISCTOTAL`, or `n/total` in ID3) and the original vinyl position preserved in a `VINYLPOSITION` tag. Numbering follows the release's tracklist, so a side exported on its own continues after side A and a skipped track leaves a gap. Single LPs appear as one disc; 2-LP sets appear as two. Recommended for correct playback order in media servers. The disc comes from the side letter, so a release whose sides skip letters on Discogs (A, B, E, F) counts as 3 discs, and tracks on other media (`CD1`, `DVD1`) keep their position as `TRACKNUMBER` with no disc or totals.

*Upgrading:* an existing `config/settings.json` without a saved scheme is set to `vinyl` on the first start, so your library keeps sorting one way; only new installs get the sequential default. An install configured only through `.env` or environment variables has no such file, so set `TRACK_NUMBERING=vinyl` there to keep the old numbering.

**Album description (off by default)**: Settings (⚙️) → "Add album description from Wikipedia", or `ALBUM_DESCRIPTION=true`. When on, the Comment tag holds the album's English Wikipedia opening paragraph followed by "Digitized from vinyl" on a new line; the Release card previews it before you export. Only the VinylFlow backend makes the requests, to Wikidata and Wikipedia, and the only thing sent about your record is the Discogs master (or release) number of the selected release, used to find the article. If no single article is found, or Wikipedia can't be reached, the comment stays "Digitized from vinyl" and the export still succeeds. With the setting off, nothing is requested. Saving Settings writes every setting to `config/settings.json`, which takes precedence over environment variables, so an `ALBUM_DESCRIPTION` set in the environment is frozen at its current value once you save any setting.

### Silence Detection Tips

| Problem | Fix |
|---|---|
| Tracks merging together | Increase threshold (e.g. `-35` instead of `-40`) |
| Too many splits | Decrease threshold (e.g. `-45` instead of `-40`) |
| Splitting on brief silence | Increase min silence duration (e.g. `2.0`) |

---

## Updating

VinylFlow tells you when a new version is out: a banner at the top of the page links to the download and to what's new. It asks GitHub for the latest release once when the app starts. Nothing about you or your music is sent. Turn it off in Settings (⚙️) → "Tell me when a new version is out", or set `CHECK_UPDATES=false`. "Dismiss" hides the banner until the next version after that one.

Your settings, Discogs token and exported files are kept when you update.

- **Desktop app:** download the new version from [vinylflow.app/install](https://vinylflow.app/install), quit VinylFlow, and replace the old app with the new one (on a Mac, drag it to Applications and choose Replace). Settings live outside the app, so nothing is lost.
- **Docker, cloned with Git:** in the `vinylflow` folder run
  ```bash
  git pull
  docker compose up -d --build
  ```
- **Docker, downloaded as a ZIP:** download and unzip the new ZIP, copy your `.env` file and the `config` and `output` folders from the old folder into the new one, then run `docker compose up -d --build` in the new folder.
- **Python (no Docker):** `git pull`, then `pip install -r requirements.txt` and start VinylFlow again.

---

## Managing Docker

```bash
# View logs
docker compose logs -f

# Stop VinylFlow
docker compose stop

# Restart
docker compose restart

# Remove containers (keeps your files in ./output)
docker compose down
```

---

## Troubleshooting

**See the setup screen on first run?**
This is normal! VinylFlow guides you through adding your Discogs token via the web interface. Just follow the on-screen instructions — it takes 30 seconds.

**"command not found: git"?**
You don't need Git! Use the **Download ZIP** option in [Step 1](#1-get-vinylflow) instead.

**"command not found: docker"?**
Make sure Docker Desktop is installed and **running**. You should see the Docker icon in your system tray (Mac menu bar or Windows taskbar).

**Can't navigate to the VinylFlow folder in terminal?**
- **Mac/Linux:** Type `cd ` (with a space) and drag the vinylflow folder into the terminal window, then press Enter
- **Windows:** Open the vinylflow folder in File Explorer, click the address bar, type `cmd` and press Enter — this opens a terminal already in the right folder

**Container won't start?**
Check if port 8000 is in use: `lsof -i :8000` (Mac/Linux) or `netstat -ano | findstr :8000` (Windows). Change the port in `.env` with `PORT=8080`.

**Files not appearing in output/?**
Make sure the `output/` directory exists and has write permissions: `chmod -R 755 ./output`

**Discogs search returns no results?**
Edit the search box (the file name is only a starting point) and press Enter. If it keeps failing, your API token might be invalid or revoked. Click the Settings (⚙️) button and update your token, or generate a new one at [discogs.com/settings/developers](https://www.discogs.com/settings/developers)

**Tracks not splitting correctly?**
Try adjusting silence detection in Settings (⚙️), or pick a Discogs release and use **Snap to Discogs** to place the tracks from its lengths.

---

## Technology Stack

| Component | Technology |
|---|---|
| Backend | Python, FastAPI, uvicorn |
| Audio processing | FFmpeg |
| Metadata tagging | Mutagen (FLAC, MP3, AIFF) |
| Music database | Discogs API |
| Frontend | Alpine.js, Tailwind CSS |
| Waveform display | WaveSurfer.js |
| Deployment | Docker |

---

## Roadmap

### Shipped (v1.0)
- Core digitization workflow
- Discogs integration with visual search
- Interactive waveform editor with draggable track boundaries
- Manual track splitting and deletion
- Vinyl-style track numbering (A1, A2, B1, B2)
- FLAC, MP3, and AIFF output
- WAV and AIFF input
- Guided detection from Discogs lengths, with a side picker and Snap to Discogs
- WebSocket real-time progress
- Docker one-command setup
- **Web-based first-run setup** — no more hidden `.env` files!

### Planned
- BPM and key detection
- Rekordbox / Traktor export
- Click and pop removal
- MusicBrainz integration
- Cloud-hosted option

---

## Contributing

Found a bug? Have a feature idea? [Open an issue](https://github.com/olimic1000/vinylflow/issues) — contributions welcome.

---

## Support VinylFlow

VinylFlow is free and open source, built in spare time. If it saves you time, you can [buy us a coffee](https://buymeacoffee.com/olimic1000) — it helps keep the project going.

---

## License

[MIT](LICENSE) — free to use, modify, and distribute.

---

**VinylFlow** — Built with ❤️ by DJs, for DJs.