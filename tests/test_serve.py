"""serve.py as a plain static server (no API attached)."""

import functools
import urllib.request
from http.server import ThreadingHTTPServer

from apihelpers import QuietHandler, start_server
from helpers import TempDirTestCase


class ServeTests(TempDirTestCase):
    def test_headers_and_types(self):
        self.write("site/a.wasm", b"\x00asm")
        self.write("site/b.gbc", b"rom")
        self.write("site/games.json", b"{}")
        self.write("site/assets/js/dev/stub.js", b"// local test helper")
        handler = functools.partial(QuietHandler, directory=self.path("site"))
        server = ThreadingHTTPServer(("127.0.0.1", 0), handler)
        start_server(self, server)
        base = f"http://127.0.0.1:{server.server_address[1]}/"
        for name, ctype in (("a.wasm", "application/wasm"), ("b.gbc", "application/octet-stream"),
                            ("games.json", "application/json"), ("assets/js/dev/stub.js", "text/javascript")):
            with urllib.request.urlopen(base + name) as r:
                self.assertEqual(r.headers["Content-Type"], ctype)
                self.assertEqual(r.headers["Cache-Control"], "no-store")
