"""The home-screen app setup, for the site and for the admin page: each one's manifest, its
icons, and the tags that point at them."""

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


def load_manifest(folder):
    with open(os.path.join(SITE, folder, "manifest.webmanifest"), "r", encoding="utf-8") as f:
        return json.load(f)


class ManifestTests(unittest.TestCase):
    FOLDERS = ("", "admin")  # the site's manifest and the admin page's

    def test_each_opens_as_an_app_at_its_own_folder(self):
        for folder in self.FOLDERS:
            manifest = load_manifest(folder)
            self.assertEqual(manifest["display"], "standalone", folder)
            # Relative, so the site still works when it is hosted under a sub-path, and the
            # admin app stays inside /admin/.
            self.assertEqual((manifest["start_url"], manifest["scope"]), ("./", "./"), folder)

    def test_icons_exist_at_their_stated_sizes(self):
        for folder in self.FOLDERS:
            icons = load_manifest(folder)["icons"]
            self.assertTrue({"192x192", "512x512"} <= {i["sizes"] for i in icons}, folder)
            self.assertIn("maskable", {i["purpose"] for i in icons}, folder)
            for icon in icons:
                width, height = png_size(os.path.join(SITE, folder, icon["src"]))
                self.assertEqual(f"{width}x{height}", icon["sizes"], icon["src"])

    def test_the_two_apps_can_be_told_apart(self):
        site, admin = load_manifest(""), load_manifest("admin")
        self.assertNotEqual(site["name"], admin["name"])
        self.assertNotEqual(site["short_name"], admin["short_name"])
        self.assertFalse({i["src"].split("/")[-1] for i in site["icons"]} & {i["src"].split("/")[-1] for i in admin["icons"]})

    def test_committed_icons_are_what_the_generator_draws(self):
        for name, (size, shell) in make_icons.ICONS.items():
            with open(os.path.join(SITE, "assets", "img", name), "rb") as f:
                self.assertEqual(f.read(), make_icons.png(size, shell), f"{name}: run tools/make_icons.py")

    def test_every_public_page_links_the_manifest_and_touch_icon(self):
        for page in PAGES:
            with open(os.path.join(SITE, page), "r", encoding="utf-8") as f:
                html = f.read()
            self.assertIn('<link rel="manifest" href="manifest.webmanifest">', html, page)
            self.assertIn('<link rel="apple-touch-icon" href="assets/img/apple-touch-icon.png">', html, page)
        self.assertEqual(png_size(os.path.join(SITE, "assets", "img", "apple-touch-icon.png")), (180, 180))

    def test_the_admin_page_links_its_own_manifest_and_touch_icon(self):
        with open(os.path.join(SITE, "admin", "index.html"), "r", encoding="utf-8") as f:
            html = f.read()
        self.assertIn('<link rel="manifest" href="manifest.webmanifest">', html)
        self.assertIn('<link rel="apple-touch-icon" href="../assets/img/admin-apple-touch-icon.png">', html)
        self.assertEqual(png_size(os.path.join(SITE, "assets", "img", "admin-apple-touch-icon.png")), (180, 180))


if __name__ == "__main__":
    unittest.main()
