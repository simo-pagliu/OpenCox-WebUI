# OpenCox UI

Web page and analysis tools for OpenCox rowing telemetry. Reads the CSV logs
recorded on the boat and turns them into distance, speed, pace and stroke-rate
analysis.

Part of [OpenCox](https://github.com/simo-pagliu/OpenCox):

| Repo | Contents |
|------|----------|
| **OpenCoxUI** (this one) | Web page and analysis tools |
| [OpenCox-RP2350](https://github.com/simo-pagliu/OpenCox-RP2350) | Pico 2 W firmware that records the logs |

## Layout

```
.
├── index.html              # The web page: everything runs in the browser
├── Dockerfile, nginx.conf  # Serve index.html (tools.pagliuca.net)
└── analysis_pipeline/
    ├── gps_analysis.py           # Distance, speed, pace and pauses from GPS points
    ├── process_csv.py            # CLI: load a log, exclude regions, write CSVs, print stats
    └── accelerometer_analysis.py # Interactive accelerometer magnitude viewer
```

## Web page (`index.html`)

A self-contained page: open a log and it shows the track on a map, pace and
stroke rate along the session, and stats for the whole session or a selected
stretch. Everything runs client-side (no upload, no backend), with Leaflet
and Chart.js inlined. Open the file in a browser, or serve it:

```bash
docker build -t open-cox .
docker run --rm -p 8080:80 open-cox
```

Then open `http://localhost:8080`. It is what `tools.pagliuca.net/open-cox/`
serves; the compose service block for that deployment repo:

```yaml
open-cox:
  build: ./open-cox
  container_name: tools-pagliuca-net-open-cox
  restart: unless-stopped
  networks:
    - proxy
  labels:
    - "traefik.enable=true"
    - "traefik.http.routers.open-cox.rule=Host(`tools.pagliuca.net`) && PathPrefix(`/open-cox`)"
    - "traefik.http.routers.open-cox.entrypoints=websecure"
    - "traefik.http.routers.open-cox.tls.certresolver=cloudflare"
    - "traefik.http.routers.open-cox.priority=10"
    - "traefik.http.services.open-cox.loadbalancer.server.port=80"
```

How it reads a log:

- **Pace per stroke.** At 5 Hz the GPS speed shows the boat surging within
  every stroke, and pace from 0.2 s position steps was mostly position
  jitter. The pace is the mean of the GPS speed field from one catch to the
  next (`stroke_flag` on the `A` rows), over every fix: one value per stroke
  on the charts, the map colors, the distribution and the pace/speed stats.
  The average pace is moving distance / moving time. Strokes are limited
  like the firmware's SPM detector (1.2–4.3 s); a longer gap is a pause or a
  missed catch, and leaves a gap in the charts.
- **Distance from ~1 s steps.** The firmware logs every GPS fix, 5 per
  second. Distance comes from consecutive points, and over 0.2 s steps the
  position jitter of every fix adds up, so only points at least ~1 s apart
  are kept (`MIN_GPS_POINT_SPACING_MS`), the same steps the firmware uses for
  its own distance. `process_csv.py` uses the same rule.

## Analysis tools (`analysis_pipeline/`)

`gps_analysis.py` and `process_csv.py` use the Python standard library
only; `accelerometer_analysis.py` needs numpy, scipy and matplotlib.

```python
from analysis_pipeline.gps_analysis import analyze_gps

result = analyze_gps(lats, lons, times_ms)  # pauses: speed < 1.5 m/s
print(result['total_distance'], result['avg_pace'])
```

```bash
# Write output/gps_data.csv and output/accel_data.csv and print distance,
# time, pace and pause stats; --exclude drops index ranges
python -m analysis_pipeline.process_csv --csv rowing_log006.csv --exclude "0-1000,5000-10000"

# Plot the accelerometer magnitude and drag to analyse a range
python -m analysis_pipeline.accelerometer_analysis --csv rowing_log006.csv
```

Known limits of `process_csv.py`: it prints pace from the ~1 s position
steps, not per stroke like the web page; and `--exclude` applies the same
index ranges to the G points (1 per second) and to the A rows (100 per
second) separately, so they don't mark the same stretch in the two files.

## Logs

The log format is described in the firmware README ("Log format"). The
software is in beta and keeps no backward compatibility: logs recorded
before the October 2026 firmware fixes were converted to the current format
once, on 23/10/2026, and the conversion code removed.

`rowing_log.csv` here was recorded with the board tilted the other way from
the current mounting (gravity +0.46 g on Y, against −0.6 g since), so its
catches were found along the fore-aft axis (0, 0.875, −0.485), not the
firmware's `SPM_AXIS_WEIGHTS`. Nothing in a log records its mounting yet; the
firmware README's "Future development" has the idea of writing the board's
settings into the log.

## License

MIT
