# Real-browser checks (headless Firefox, offline backend)

Each script runs the real app in headless Firefox (WebDriver BiDi over Node's built-in WebSocket;
no npm packages) against the real backend, which runs in a `--network none` container. Discogs is
faked (`server.py` seeds three releases and stubs search) and the config dir is a tmpfs, so no real
token is read and nothing reaches Discogs. Firefox runs with a throwaway profile; the app it loads
talks only to 127.0.0.1, but Firefox itself may contact Mozilla's services as it does in normal use.
Needs Docker, Node ≥ 22 and Firefox on the host (macOS path by default; elsewhere set
`FIREFOX=/path/to/firefox`).

The container has no network, so `proxy.mjs` listens on `127.0.0.1:8765` and bridges each
browser connection into it with `docker exec -i … python /b/pipe.py`.

```bash
cd <repo>
mkdir -p config                                  # mount point for the tmpfs below (not in git)
docker build -q -t vinylflow-browser-check .   # the app image; the working tree is mounted into it at /src
OUT=$(mktemp -d)                                 # screenshots + throwaway Firefox profile (vinylflow-firefox-profile/)
mkdir -p "$OUT/incoming/Album"
# A 126 s test recording: three tones (40 s each) with 3 s silences between them
docker run --rm --network none -v "$OUT/incoming/Album:/out" vinylflow-browser-check \
  ffmpeg -loglevel error -y -f lavfi -i "sine=frequency=440:duration=40" -f lavfi -i "anullsrc=r=44100:cl=mono:d=3" \
  -f lavfi -i "sine=frequency=660:duration=40" -f lavfi -i "anullsrc=r=44100:cl=mono:d=3" \
  -f lavfi -i "sine=frequency=880:duration=40" \
  -filter_complex "[0][1][2][3][4]concat=n=5:v=0:a=1[out]" -map "[out]" -ar 44100 -ac 2 \
  -c:a pcm_s16le "/out/Test Record - Side A.wav"
docker run --rm -d --name vinylflow-browser --network none -e PYTHONDONTWRITEBYTECODE=1 \
  -e DISCOGS_USER_TOKEN=offline-fake -v "$PWD:/src:ro" -v "$OUT/incoming:/import:ro" \
  -v "$PWD/tests/e2e/browser:/b:ro" --tmpfs /src/config --tmpfs /tmp \
  -e VINYLFLOW_UPLOAD_DIR=/tmp/uploads -e DEFAULT_OUTPUT_DIR=/tmp/output -e VINYLFLOW_IMPORT_DIR=/import \
  -e VINYLFLOW_CONFIG_DIR=/tmp/config -w /src vinylflow-browser-check python /b/server.py
node tests/e2e/browser/proxy.mjs & PROXY=$!                 # 127.0.0.1:8765
node tests/e2e/browser/change_release_snap.mjs "$OUT"; echo "exit $?"
node tests/e2e/browser/release_by_id.mjs "$OUT"; echo "exit $?"
kill $PROXY; docker rm -f vinylflow-browser
rm -rf "$OUT"                                    # when you no longer need the screenshots
```

A script imports the recording from the import folder (it waits until the server lists the file as
stable, a few seconds after it was written), drives the app, prints its state per step, writes
screenshots to `$OUT`, ends with `PASS` or `FAIL <reason>`, and exits 1 on failure.

- `change_release_snap.mjs`: pick a release → hand-edit a cut → Change release → pick another →
  Snap to Discogs. Expects the ask-first banner before Snap, then 3 track regions, 2 dashed markers
  where the second release's lengths put them, the "Placed 3 tracks" notice, no player notice and
  no console error.
- `release_by_id.mjs`: the exact-pressing field. A master link is explained and selects nothing; a
  release link selects that release and places 3 tracks.

- `click_density.mjs`: the click scan. Needs a recording with clicks (three 40 s `tests/click_synth.py`
  segments with 3 s silences, written with numpy in the app image; a plain tone recording has none).
  Clicks `Scan for clicks`, expects the density canvas drawn along the waveform's bottom edge,
  non-zero per-track counts, and a per-track strength chosen in the table to appear in the
  `/api/process` request (read from a stubbed `fetch`; nothing is exported). Use a fresh container per
  run to also see the empty state: a scan is cached in the session dir.

They call the app's own methods (`Alpine.$data(…)`) rather than clicking every control, so they
check the app's behaviour and rendering, not every click handler. Copy one for another flow:
`bidi.mjs` has `launch`, `goto`, `eval` (runs in the page), `shot` (full-page PNG), the console
`logs` and `expect`; `app.mjs` has `APP` (page prefix that defines `a`, the app state), `waitFor`
and `importAll`. Alpine updates the DOM asynchronously: wait for the state you need before a
screenshot. Settings: `FIREFOX`, `BIDI_PORT` (Firefox's debug port, default 9222; run one script at a
time per port), `PROXY_PORT` (default 8765, read by `proxy.mjs` and the scripts) and `CONTAINER` for
`proxy.mjs` (default `vinylflow-browser`). Nothing here runs in CI; the Node logic tests in
`tests/frontend/` do.
