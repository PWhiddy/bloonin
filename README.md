## Bloonin

##### Humans beware --- heaps of slop! my apologies. there is love in this project but you will not find much of it in the readme :/

The firmware runs the WSPR beacon on complementary CLK0/CLK1 outputs, matching
the Traquito Jetpack's two transmitter antenna pads. Both use 8 mA drive by
default; CLK1 is an inverted fanout of MultiSynth0, so both legs follow every
tone change and switch on/off together. Set `WSPR_VARIANT` in `wspr.h` to
`'X'` (default) for `ZL3XX*` at 14.097115 MHz (+15 Hz) or to `'Y'` for `ZL3XY*`
at 14.097150 MHz (+50 Hz), then rebuild the firmware. Both offsets are relative
to the original 14.097100 MHz. The selection sets the call signs and RF tone-zero
frequency for all four frames. A receiver uses the
14.095600 MHz USB dial frequency for both
([WSJT-X WSPR guide](https://wsjt.sourceforge.io/wsjtx-main_en.html#_wspr_mode)).

```
cmake -S . -B build
cmake --build build
```

read serial with something like:  
```screen /dev/tty.usbmodem11301 115200```

At boot, RF stays off while the C90770 GPS is monitored on UART1 RX GPIO 9 at
9600 baud and USB serial listens for lowercase `g` and `d`. Other characters are ignored.
The camera and sweep examples below the beacon call in `bloon.c` are not run.

- A `g` from `wspr_serial_trigger.py` starts a standard frame immediately,
  using `WSPR_FALLBACK_GRID`. Standard frames repeat every 120 seconds until GPS
  takes over. A `g` received during transmission is consumed and ignored.
- A valid GPS UTC reading and complete location/altitude fix schedule
  the next start at `hh:mm:01` on an even UTC minute, matching the Python script.
  GPS acquisition alone does not transmit in the middle of a slot.
- GPS operation cycles through standard grid, fine grid, altitude, and
  extra-fine location/temperature frames, one every 120 seconds (eight minutes
  per sequence). At the standard frame's start, coordinates and altitude
  are frozen from the latest complete GGA fix, and the Pico's internal
  temperature sensor is sampled, for all four messages. GPS
  remains monitored during transmission. Once GPS takes over, serial triggers
  are ignored, including during subsequent GPS outages.
- If GPS is lost, the current four-message sequence finishes using its frozen
  fix and the Pico clock. Subsequent slots are skipped until fresh GPS returns;
  the next sequence starts with a standard frame on an even-minute slot. A new
  sequence requires both UTC and a complete fix less than five seconds old.
  Without an initial serial trigger or complete GPS fix plus UTC, RF stays off.

The callsign identifies the payload stored in the 15-bit locator field:

| Callsign setting | Locator-field payload |
| --- | --- |
| `WSPR_CALLSIGN` | Standard four-character Maidenhead grid |
| `WSPR_CALLSIGN_FINE` | `longitude_index * 180 + latitude_index` (0–32399) |
| `WSPR_CALLSIGN_ALT` | GGA altitude in meters, rounded to nearest meter and clamped to 0–32767 |
| `WSPR_CALLSIGN_TEMP` | `((extra_longitude_index * 15 + extra_latitude_index) << 7) \| temperature_code` (0–28799) |

Fine indices run from 0 to 179 eastward and northward from the southwest corner
of the **frozen coarse cell**, dividing its 2° longitude by 1° latitude extent
into 180 × 180 bins. Decode with `longitude_index = payload / 180` (integer
division) and `latitude_index = payload % 180`. Power and channel coding stay
unchanged; telemetry decoding must interpret the raw locator bits according to
the callsign, rather than treating telemetry frames as geographic locators.

GPS parsing runs on core 1; core 0 handles serial triggers and symbol deadlines.
At GPS initialization, GP6 (`C90770_RESET_GPIO`) is released as an input without
pulls. The GPS reset is active-low; leaving the Pico's default pull-down enabled
can hold it in reset. This follows the module manual's option to leave nRESET
floating. GP2 (`C90770_POWER_ENABLE_GPIO`, `GPS_LSWITCH`) is then driven low
to turn on the AO3401A load switch, supplying GPS VCC and EN. UART reception
starts after a 10 ms supply-settling delay. GP3 backup-supply control is unchanged.
UTC is anchored to the start of an RMC sentence and includes fractional seconds.
This avoids adding the sentence's full wire time, but it is still NMEA timing:
receiver reporting latency and Pico clock drift remain. There is no PPS input,
so matching the nominal slot does not guarantee exact agreement with host UTC.

Logs report GPS UART/fix/UTC transitions, module text changes, grid updates,
slot synchronization, and RF start/completion/errors. Satellite counts and
checksum errors are summarized only when changed, at most once per ten seconds.
Opening/reconnecting the USB terminal prints a current-state snapshot, even if
boot messages were missed. There is no repeated heartbeat for unchanged state.

`PICO_STDIO_USB_STDOUT_TIMEOUT_US=0`
makes USB output best-effort: a full USB buffer drops remaining log output
instead of waiting for the host. A slow reader can therefore lose or truncate
messages; this setting does not rate-limit logs or eliminate stdio mutex waits.

To use host timing, set `PORT` in `wspr_serial_trigger.py` and run it with Python
and `pyserial` installed. The script streams firmware logs and sends `g` at each
slot. Close other programs using that serial port first.

Host regression checks (simulated time and I2C; no RF hardware required):

```sh
cc -std=c11 -O1 -g -Wall -Wextra -Werror -fsanitize=address,undefined \
  -Itests/stubs -I. tests/wspr_test.c -o /private/tmp/bloonin-wspr-tests
/private/tmp/bloonin-wspr-tests
python3 tests/run_simulation.py
python3 -m unittest discover -s tests -p 'test_wspr_*.py'
```

### Collect and decode WSPR reports

```sh
python3 wspr_collect.py  # Backfill history and poll every 120 seconds
python3 wspr_decode.py   # Run in another terminal to decode the current CSV
```

The collector saves 20 m reports for both callsign families: X (`ZL3XXZ`,
`ZL3XXF`, `ZL3XXA`, `ZL3XXT`) and Y (`ZL3XYZ`, `ZL3XYF`, `ZL3XYA`, `ZL3XYT`)
from [WSPR Live](https://wspr.live/) to `wspr_20m.csv`. Keep its `.sqlite3`
sidecar; stop with Ctrl-C and rerun to resume. Use `--since YYYY-MM-DD` to limit
initial history or `--once` to update and exit.
When upgrading an existing sidecar from a single callsign family, its first run
automatically restarts historical backfill for both families without discarding
reports or live progress. This adds API queries until that backfill completes.

The decoder prints **complete, unambiguous messages only** and writes
`wspr_20m_decoded.csv`: UTC time, `variant` (`X` or `Y`), GPS coordinates in
decimal degrees, altitude in meters, and Pico chip temperature in °C. Table and
JSON output also identify the variant. Sequences are grouped by variant and
start time, so X and Y frames never fill each other's gaps or create conflicts
between families. The collected CSV keeps the raw callsigns and its existing
columns. Positional locator/payload decoding has no callsign from which to infer
a variant. Rerun the decoder to refresh its output.
Use `--help` on either script for file paths and other options.
