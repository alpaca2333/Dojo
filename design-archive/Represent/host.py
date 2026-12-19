#!/usr/bin/env python3
"""在 8080 端口托管当前目录中的 LFP 玩法说明页面。"""

from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import quote, urlsplit


HOST = "0.0.0.0"
PORT = 8080
ROOT = Path(__file__).resolve().parent
HOME_PAGE = "玩法说明.html"


class LFPRequestHandler(SimpleHTTPRequestHandler):
    def __init__(self, *args, **kwargs):
        super().__init__(*args, directory=str(ROOT), **kwargs)

    def _route_home_page(self) -> None:
        if urlsplit(self.path).path == "/":
            self.path = f"/{quote(HOME_PAGE)}"

    def do_GET(self) -> None:
        self._route_home_page()
        super().do_GET()

    def do_HEAD(self) -> None:
        self._route_home_page()
        super().do_HEAD()

    def end_headers(self) -> None:
        self.send_header("X-Content-Type-Options", "nosniff")
        super().end_headers()


def main() -> None:
    page_path = ROOT / HOME_PAGE
    if not page_path.is_file():
        raise SystemExit(f"找不到页面：{page_path}")

    server = ThreadingHTTPServer((HOST, PORT), LFPRequestHandler)
    print(f"LFP 玩法说明已启动：http://0.0.0.0:{PORT}")
    print("按 Ctrl+C 停止服务。")

    try:
        server.serve_forever()
    except KeyboardInterrupt:
        print("\n服务已停止。")
    finally:
        server.server_close()


if __name__ == "__main__":
    main()
