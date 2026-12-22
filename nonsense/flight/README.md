# Bloonin flight tracker

This local WebGL 2 viewer follows the V1 balloon. After the password prompt, the viewer opens in **Route** with the entire track in view. Drag to orbit, scroll or pinch to zoom, or use the named camera views. Mint **Online** sections connect reported positions. Lavender **Partial online** sections show reception of incomplete WSPR sequences. Amber **Offline** sections show estimated drift during gaps in reception. Gray dots trace the next 48 hours of forecast drift. The viewer shows altitude in feet, ground speed in mph and distance in miles.

The route and timeline stay **Online** between complete fixes up to one hour apart. In longer gaps, partial messages within an hour of one another or a neighboring fix connect in lavender. The lavender dots mark the last partial message before silence and the first when reception resumes. An isolated message appears as one dot. The positions are estimated along the wind path. Late reports can complete a fix and update the colors. Only a complete fix resets the uncertainty bounds.

Click or tap the clock beside Play to cycle through **UTC**, **local time** on your device, **From launch** and **From now**. The timeline, route previews, event markers and exact report times follow that choice. Relative times count total hours across days. For example, `T−01:30:00` means 90 minutes before the reference and `T+26:00:00` means 26 hours after it. **From now** keeps ticking even when playback is paused. Recordings without a launch use their first fix as zero.

Hover over any visible section of the route to see its time, location, coordinates, altitude, speed and distance. A thin white line marks that time on the timeline. Click or tap the route to pause playback and move smoothly along the flight to that time. Dragging still orbits the camera.

On touchscreens, hold a point on the route to see its details without changing the playback time. Tap the model for a photo. Tap elsewhere to dismiss either preview.

Hover over the probe or balloon at close range to see its photograph. Zoom out to see the whole assembly and hover over the model or either wire for the **Contraption** photo. This works with manual zoom and the camera presets. The launch photo appears when you hover over the start marker or move the slider to the beginning of the December flight. The four WebP files in `public/photos/` come from `IMG_1647.HEIC`, `IMG_2088.HEIC`, `Frame-13-12-2026-11-34-37.jpeg` and `Frame-13-12-2026-11-32-21.jpeg`, respectively.

The December 13, 2026 flight starts at the supplied launch position (40.694462, −73.963566) at 08:10 EST (13:10 UTC), 30 m above sea level. This point sets the distance origin and leaves the radio history and reception status unchanged. The first complete WSPR fix is at 15:30 UTC.

**Sun elevation** shows the angle of the Sun above the local horizontal at the selected position and time, including on estimated and forecast sections. The route preview shows the angle at the hovered point. Changing the scene lighting leaves these readings unchanged.

Thin vertical lines on the timeline mark sunrise and sunset along the flight, including the estimated sections. Hover or focus for event times and click to jump there. These estimates use the Sun’s centre crossing the geometric horizon at the balloon’s altitude. At altitude the horizon dips below horizontal, so the Sun can still be visible at a slightly negative elevation. The estimates ignore atmospheric refraction and local terrain. Gaps without a route have no markers.

## Run locally

Run this from the repository root with Python 3. Use `python3` if that is the command on your system.

```sh
python -m http.server 8765 --bind 127.0.0.1 --directory nonsense/flight/public
```

Open [127.0.0.1:8765](http://127.0.0.1:8765/) in a WebGL 2 browser. Press **Ctrl+C** in the terminal to stop the server. The command serves only `nonsense/flight/public` on this computer. All libraries, fonts and models are included.

The password prompt is a reminder to keep the link private. The browser checks the password locally on each page load. The viewer can load data, decode textures and prepare shaders while the prompt is visible. The files remain publicly accessible wherever the static site is hosted.

The browser reads reports from WSPR Live, winds from Open-Meteo, imagery from Esri and elevation from AWS. [Offline replay](http://127.0.0.1:8765/?offline) uses the saved flight and a basic globe with coastlines, stars and location names. Offline mode makes no external requests. It uses saved wind samples for matching historical gaps and disables terrain streaming and live projection.

## Wind estimates

The replay slider extends through the end of the forecast. Click the white marker to jump to the last report, or scrub and play through the amber estimates and the gray **Forecasted** section. Live tracking stays at the current estimate, where the gray dots begin.

The live page starts at **1×**. **Go live** resets the speed to 1× and follows the current UTC second. Between wind updates, the viewer uses the existing forecast to advance the estimate. If winds run out, the cursor waits at the latest available position. Returning to a hidden tab catches up to the current time. Offline replays start paused.

**Pause** holds the selected time while reports continue to arrive. **Play** resumes replay from there. Changing speed during live tracking switches to replay. Scrubbing or choosing **Show fix** pauses replay. **Show fix** returns to the last complete report.

**Last heard** shows the age of the latest valid WSPR message, even while replaying an earlier time. Hover over it to see the exact timestamp and data source. The probe is **online** for 30 minutes after each message, then **offline**. A single message updates this status. A new position still requires all four frames.

Light gray dots predict **online** periods and darker gray dots predict **offline** periods. Hover over a circle for the predicted change time or click it to jump there. View settings shows the current solar elevation cutoff and observation count.

The viewer averages the Sun’s elevation above the local horizontal at observed morning starts and evening stops on this flight. It uses the first or last valid transmission bordering more than an hour of silence, including partial messages. Each boundary counts once. Isolated messages and the launch point are excluded. The viewer estimates the position at each transmission time along the reconstructed route. It then finds where the forecast path crosses that average angle. With no usable observations, the forecast stays a single shade of gray. Radio reception also depends on propagation and receiver coverage, so these times are estimates.

The browser requests [Open-Meteo pressure-level winds](https://open-meteo.com/en/docs) at positions rounded to 0.01° along the estimated route. It interpolates east and north wind components in time and between geopotential heights around the balloon's altitude. It samples winds along the route at intervals of up to one hour and integrates in steps of at most ten minutes. The viewer keeps these estimates separate from recorded telemetry.

**Estimate gaps over 1 hour** uses [archived weather forecasts](https://open-meteo.com/en/docs/historical-forecast-api) between airborne fixes at least 328 ft high and for the climb from the known launch point. For recent gaps the viewer can also request the same past hours from the live weather service. It interpolates altitude linearly, runs the wind calculation forward from the earlier position and backward from the later one, and blends the routes to meet both endpoints exactly. Wind samples are at most one hour and 500 vertical metres apart. Below the lowest pressure level the launch estimate uses 10 m winds. The route between endpoints is uncertain. A late report splits the gap and triggers a fresh calculation. Disabling this setting leaves a break in the track that playback skips.

The viewer includes 14 archived wind samples for the initial climb and 19 for the December 13–14 Atlantic crossing in `public/winds.json`. It uses them only when the time, position, altitude and probe variant of both endpoints match. Other gaps request winds dynamically. While waiting for winds or if the service is unreachable, the viewer shows a direct great-circle route labelled **Interpolated**. It replaces that route when winds arrive.

**Estimate now and forecast 48 hours** assumes the balloon stays at its last reported altitude and moves with the wind. The viewer estimates the current position, then requests hourly forecast winds along the expected route for the next two days. It updates about once per minute. Uncertainty grows with time, especially during ascent or descent.

The two outlines start together at the last complete GPS fix. They follow the amber drift estimate through the present and continue around the gray forecast dots for another 48 hours. Only a new complete fix resets the spread. Earlier gaps between known positions have no outlines.

The viewer samples the [ECMWF ensemble via Open-Meteo](https://open-meteo.com/en/docs/ensemble-api) every six hours along the path, with intermediate wind estimates every three hours. It follows each member's departures from the ensemble mean over time. Wind samples 120 km north, south, east and west of each location help estimate how the wind changes as the balloon drifts away from the expected route.

At each time step the viewer fits an ellipse around the estimated route, sized to include at least 90% of the simulated positions (46 out of 51 when all members are available). The viewer connects each pair of successive ellipses on the globe and draws the outer boundary of the combined area. The band can narrow where the winds converge, and the last ellipse gives the tip its rounded shape.

The simulations hold altitude constant and exclude errors in the reported position. The percentage describes wind spread at each time step, with no guarantee the balloon stays inside the outlines. If fewer than 20 members have complete data or the ensemble request fails, the estimated route remains available on its own.

If future winds are unavailable, the slider ends at the current estimate. If winds since the last fix are missing, the last fix is below 328 ft or it is more than 72 hours old, the viewer stops at the last report.

### Browser weather cache

The viewer reuses wind data across reloads and tabs on the same site. It keeps up to 192 entries in IndexedDB and falls back to memory when browser storage is unavailable. Live wind profiles, hourly forecasts and local wind gradients expire after 30 minutes. ECMWF ensemble batches expire after three hours. Wind samples for historical gaps expire after seven days and require matching times, locations and altitudes. The viewer recalculates the route and uncertainty bounds from the latest fix.

If Open-Meteo returns HTTP 429, the viewer pauses new requests to that host until the service's retry time, or for five minutes if the browser cannot read it. Other weather hosts and compatible cached samples remain available. Each completed batch is saved separately so a retry can pick up where it stopped. Clearing site data removes the weather cache and saved radio reports.

### Save and replay V1 weather

Run these commands from the repository root with Node 20.13 or later. The executable uses the viewer's own decoder and weather calculations. If `wspr_20m.csv` is present, it also uses Python 3 to read the local collector through `telemetry.py`. No package installation is required.

```sh
./nonsense/flight/tools/backup-weather.mjs
./nonsense/flight/tools/backup-weather.mjs --verify
```

The backup lives in `weather_data_backup/v1_flight/`, outside the public site. Keep that folder together with the viewer source and assets for long-term replay. Each run merges the bundled reports, earlier backup, local collector and WSPR Live. Receiver identities are omitted. The script saves these files.

- `history.json` contains V1 radio frames, reception counts and decoded fixes. `winds.json` contains the wind vectors used for gaps between fixes. The script reuses existing samples when both endpoints still match.
- `snapshots/*.json.gz` holds one forecast per run while the last airborne fix is at most 72 hours old. Each file includes its own history and winds, the original Open-Meteo forecast responses, the drift estimate, the 48-hour path and the uncertainty bounds. The UTC filename identifies when the forecast started. The `captured` and `completed` timestamps use Unix milliseconds. Route times use Unix seconds.

Use `--history-only` to update completed gaps without requesting a forecast. If the ensemble service throttles a request, the script saves the partial snapshot and exits with an error. After the indicated retry time, use `--resume` to finish its uncertainty bounds. The missing weather samples come from the model available at retry time. If the forecast itself was interrupted, run a fresh backup. The script runs once per invocation.

`--verify` checks the historical route, then recomputes the latest prediction from the saved weather responses with network access disabled. It reports an incomplete forecast if any stage is missing.

To build a standalone offline copy, choose a new directory and serve it locally.

```sh
./nonsense/flight/tools/backup-weather.mjs --export /tmp/bloonin-replay
python3 -m http.server 8766 --bind 127.0.0.1 --directory /tmp/bloonin-replay
```

Open [the local replay](http://127.0.0.1:8766/?offline). The export uses the latest history and includes the latest saved prediction if the frames match. To select an earlier snapshot, append its filename from `snapshots/` to `--export DIR`, `--verify` or `--resume`. The exported copy uses the local globe. It contains no satellite imagery or elevation tiles from the streaming providers.

### Optional local collector

If you want to follow changes to `wspr_20m.csv` directly, stop the static server and run `python3 nonsense/flight/telemetry.py`. This helper opens the viewer and reads the collector file every two minutes. It leaves the CSV and SQLite store untouched. Add `--offline` for local data and maps only, or `--input /path/to/spots.csv` to select another file.

## Telemetry

- In live mode the browser queries [WSPR Live](https://wspr.live/) every 120 seconds while open. It uses the same 14 MHz selection and eight X/Y callsigns as the collector. Reports are grouped by time, callsign and locator. The first query covers 72 hours so it can find the latest eligible forecast fix. Subsequent polls recheck 48 hours for late uploads. The browser fills in older gaps and caches compact frames locally. Failed queries leave the last known fixes visible.
- Each solution requires all four unambiguous frames of one variant. The timestamp is the start of the sequence. Raw transmitter coordinates from WSPR are never used for telemetry payloads.
- The time slider covers the selected session. Replay speeds range from 1× to 40,000×, with 1× selected by default. Play at the end restarts from the first fix. Gaps longer than a week following a ground-level fix separate the earlier test sessions.
- The viewer converts the reported GPS altitude from metres to feet for display. Ground speed is averaged over each fix interval. Distance includes the estimated route where available. Interpolation uses the shorter longitude direction. Approximate country, lake and marine labels come from simplified Natural Earth polygons.
- To refresh the bundled history from a new collector export, run `python3 nonsense/flight/telemetry.py --snapshot` from the repository root. This saves the receiver counts, frame values, callsign definitions and reference fixes from the project decoder. Receiver identities are omitted.

## Rendering

The model is a meshopt-compressed copy of [the V1 assembly](../../models/v1_flight/README.md) with downsampled WebP textures. The browser decompresses `public/flight.glb.gz` losslessly before loading it. The source GLB stays unchanged. The viewer preserves the corrected external valve, full wire lengths and physical scale. A fine overlay keeps the wires legible at a distance. Wind and wire motion are procedural. Neither attitude nor wind is measured.

The camera selects visible Web Mercator tiles from its direction, altitude, field of view and drawing-buffer size. Coarse parent imagery appears first and refines as higher-resolution tiles arrive. The viewer requests [Esri imagery](https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer) up to zoom 19 and [Mapzen terrain on AWS](https://registry.opendata.aws/terrain-tiles/) up to zoom 15. Available detail varies by location, particularly over open water. **Stream terrain** in settings shows loading status and the highest loaded imagery zoom.

Satellite and elevation requests go directly to the providers with `cache: 'no-store'`. The page keeps the current view and up to 160 recently used offscreen tiles in memory. When you move the camera, the viewer uses the most detailed available parent imagery and elevation while sharper tiles load. Small changes in angle have a margin before the viewer switches detail levels. Turning off **Stream terrain**, reloading or closing the page clears this cache. The viewer writes no terrain files to disk.

With a stationary camera, the GPU reuses the full-resolution Earth image while the rig moves. New terrain, lighting and camera changes refresh it.

**Idle wind animation** defaults to 30 fps when only the rig is moving. Choose **Display rate** for full refresh speed. Camera controls and replay run at the display rate in either setting. For the lowest load with live tracking, switch off **Wind motion** or select **Route**. Once the camera settles, the viewer sleeps between updates. The **Current time** lighting mode refreshes once per second.

Rendering uses a spherical Earth and a moving local coordinate frame. The sky uses solar direction, sidereal star rotation and a single-scattering atmospheric approximation. Lighting defaults to the selected flight time. Current time, solar noon and night are available in settings. Clouds are illustrative. See [credits](public/credits.html).

## Optional development tools

The link preview uses the title “she flying” and a static 1200 × 630 screenshot of the probe in `public/preview.jpg`. If the site moves from `https://pwhiddy.github.io/bloonin/`, update the absolute preview URLs in `public/index.html`.

Edit the modules in `nonsense/flight/public/src/` and refresh the browser. The browser loads Three.js 0.180.0, GLTFLoader and the meshoptimizer 0.24.0 decoder directly from `nonsense/flight/public/lib/`.

For maintenance only, run these commands from `nonsense/flight/` with Node 20.10+.

- `node --experimental-default-type=module --test test/*.test.js` checks the decoder, geography, lighting, terrain selection, network settings and wind integration.
- `node tools/model.mjs` regenerates the viewer model and requires ImageMagick.
