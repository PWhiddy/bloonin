"""Open the Bloonin flight viewer on this computer using Python 3.9+."""

import argparse
from collections import Counter
import csv
import errno
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
import json
from pathlib import Path
import sys
import webbrowser

HERE = Path(__file__).resolve().parent
ROOT = HERE.parents[1]
PUBLIC = HERE / 'public'
HOST = '127.0.0.1'
DEFAULT_PORT = 8765
sys.path.insert(0, str(ROOT))

import wspr_collect as collect
import wspr_decode as decode
from wspr_callsigns import FRAMES_BY_VARIANT


def snapshot(path):
    """Reduce spots to frame counts, retaining conflicts and no receiver identifiers."""
    with path.open(encoding='utf-8-sig', newline='') as stream:
        rows = list(csv.DictReader(stream))
    records, _ = decode.decode_reports(rows)
    frames = Counter()
    for row in rows:
        if row['band'] == str(collect.BAND) and row['tx_sign'] in collect.CALLSIGNS:
            try:
                key = (collect.timestamp(row['time_utc']), row['tx_sign'], row['tx_loc'])
                frames[key] += 1
            except argparse.ArgumentTypeError:
                continue
    result = dict(
        endpoint=collect.ENDPOINT, band=collect.BAND, families=FRAMES_BY_VARIANT,
        slot=decode.SLOT_SECONDS, frames=[[*key, n] for key, n in sorted(frames.items())],
        fixes=decode.successful_messages(records),
    )
    return json.dumps(result, separators=(',', ':')).encode()


def viewer_handler(path, offline):
    # All models, code and maps are local. Live mode permits just these read sources.
    sources = "'self' blob: data:"
    if not offline:
        sources += (" https://db1.wspr.live https://server.arcgisonline.com"
                    " https://elevation-tiles-prod.s3.amazonaws.com https://api.open-meteo.com"
                    " https://historical-forecast-api.open-meteo.com")

    class Viewer(SimpleHTTPRequestHandler):
        def __init__(self, *args, **kwargs):
            super().__init__(*args, directory=str(PUBLIC), **kwargs)

        def log_message(self, fmt, *args):
            # Keep the launcher quiet during normal operation.
            if fmt != '"%s" %s %s' or str(args[1]).startswith(('4', '5')):
                super().log_message(fmt, *args)

        def end_headers(self):
            self.send_header('Referrer-Policy', 'no-referrer')
            self.send_header('Content-Security-Policy',
                             "default-src 'self'; script-src 'self' 'wasm-unsafe-eval'; "
                             "img-src 'self' blob: data:; style-src 'self' 'unsafe-inline'; "
                             "object-src 'none'; frame-ancestors 'none'; connect-src " + sources)
            super().end_headers()

        def list_directory(self, path):
            self.send_error(404)

        def send_head(self):
            port = self.server.server_port
            if self.headers.get('Host') not in (f'{HOST}:{port}', f'localhost:{port}'):
                self.send_error(403)
                return None

            if self.path.split('?')[0] == '/history.json':
                from io import BytesIO
                if path.is_file():
                    payload = snapshot(path)
                else:
                    payload = (PUBLIC / 'history.json').read_bytes()
                if offline:
                    history = json.loads(payload)
                    history['endpoint'] = None
                    payload = json.dumps(history).encode()
                self.send_response(200)
                self.send_header('Content-Type', 'application/json')
                self.send_header('Cache-Control', 'no-store')
                self.send_header('Content-Length', str(len(payload)))
                self.end_headers()
                return BytesIO(payload)
            return super().send_head()

    return Viewer


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--input', type=Path, default=ROOT / 'wspr_20m.csv',
                        help='read this local collector CSV')
    parser.add_argument('--port', type=int, help='local port (default 8765 or another free port)')
    parser.add_argument('--offline', action='store_true', help='use only local data and maps')
    parser.add_argument('--no-browser', action='store_true', help='print the URL without opening it')
    parser.add_argument('--snapshot', action='store_true', help='refresh the fallback history and exit')
    args = parser.parse_args()
    if args.snapshot:
        (PUBLIC / 'history.json').write_bytes(snapshot(args.input))
        return

    handler = viewer_handler(args.input, args.offline)
    try:
        server = ThreadingHTTPServer((HOST, DEFAULT_PORT if args.port is None else args.port), handler)
    except OSError as error:
        if error.errno != errno.EADDRINUSE or args.port is not None:
            raise
        server = ThreadingHTTPServer((HOST, 0), handler)

    with server:
        url = f'http://{HOST}:{server.server_port}/'
        print(url, flush=True)
        print('Bloonin is running locally. Press Ctrl+C here to stop.', file=sys.stderr, flush=True)
        if not args.no_browser:
            webbrowser.open(url)
        try:
            server.serve_forever()
        except KeyboardInterrupt:
            pass


if __name__ == '__main__':
    main()
