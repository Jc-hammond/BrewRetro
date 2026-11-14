"""The home-screen app setup: site/manifest.webmanifest, its icons, and the tags that point at them."""

import json
import os
import struct
import unittest

from helpers import ROOT

import make_icons

SITE = os.path.join(ROOT, "site")
PAGES = ("index.html", "game.html", "about.html", "upload.html")


def png_size(path):
    with open(path, "rb") as f:
        head = f.read(24)
    assert head[:8] == b"\x89PNG\r\n\x1a\n"
    return struct.unpack(">II", head[16:24])


class ManifestTests(unittest.TestCase):
    def setUp(self):
        with open(os.path.join(SITE, "manifest.webmanifest"), "r", encoding="utf-8") as f:
            self.manifest = json.load(f)

    def test_opens_as_an_app_at_the_site_root(self):
        self.assertEqual(self.manifest["display"], "standalone")
        # Relative, so the site still works when it is hosted under a sub-path.
        self.assertEqual((self.manifest["start_url"], self.manifest["scope"]), ("./", "./"))

    def test_icons_exist_at_their_stated_sizes(self):
        icons = self.manifest["icons"]
        self.assertTrue({"192x192", "512x512"} <= {i["sizes"] for i in icons})
        self.assertIn("maskable", {i["purpose"] for i in icons})
        for icon in icons:
            width, height = png_size(os.path.join(SITE, icon["src"]))
            self.assertEqual(f"{width}x{height}", icon["sizes"], icon["src"])

    def test_committed_icons_are_what_the_generator_draws(self):
        for name, size in make_icons.SIZES.items():
            with open(os.path.join(SITE, "assets", "img", name), "rb") as f:
                self.assertEqual(f.read(), make_icons.png(size), f"{name}: run tools/make_icons.py")

    def test_every_public_page_links_the_manifest_and_touch_icon(self):
        for page in PAGES:
            with open(os.path.join(SITE, page), "r", encoding="utf-8") as f:
                html = f.read()
            self.assertIn('<link rel="manifest" href="manifest.webmanifest">', html, page)
            self.assertIn('<link rel="apple-touch-icon" href="assets/img/apple-touch-icon.png">', html, page)
        self.assertEqual(png_size(os.path.join(SITE, "assets", "img", "apple-touch-icon.png")), (180, 180))


if __name__ == "__main__":
    unittest.main()
