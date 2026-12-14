"""Serve an extracted Dojo WebGPU build on loopback and open the game."""
from functools import partial
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
import webbrowser


if __name__ == '__main__':
    folder = Path(__file__).resolve().parent
    if not (folder / 'index.html').is_file():
        raise SystemExit('Extract the complete game archive before running play.py.')
    handler = partial(SimpleHTTPRequestHandler, directory=str(folder))
    with ThreadingHTTPServer(('127.0.0.1', 0), handler) as server:
        url = f'http://127.0.0.1:{server.server_port}/'
        print(f'Dojo / Eclipse: {url}  (Ctrl+C to stop)', flush=True)
        webbrowser.open(url)
        try:
            server.serve_forever()
        except KeyboardInterrupt:
            pass
