"""package.py: what goes into the deploy zip, and what is refused."""

import os
import shutil
import zipfile

from helpers import ROOT, TempDirTestCase, make_entry, make_png, make_rom, read_bytes, run_cli, write_site

import files
import package


class PackageTests(TempDirTestCase):
    def setUp(self):
        super().setUp()
        self.site = self.path("site")
        rom = make_rom(seed=3000)
        write_site(self.site, [(make_entry("one-game", rom), rom, make_png())])
        self.write("site/index.html", b"<!doctype html>")
        self.write("site/_worker.js", b"export default {};")
        self.write("site/assets/js/app.js", b"//")
        self.write("site/.DS_Store", b"junk")
        self.write("site/assets/.DS_Store", b"junk")
        self.write("site/assets/__pycache__/x.pyc", b"junk")
        self.out = self.path("out", "site.zip")
        os.makedirs(self.path("out"))

    def pack(self):
        return run_cli(package.main, ["--site-dir", self.site, "--output", self.out])

    def test_layout(self):
        code, out, err = self.pack()
        self.assertEqual(code, 0, err)
        with zipfile.ZipFile(self.out) as z:
            names = z.namelist()
            self.assertEqual(names, sorted(names))
            self.assertEqual(names, ["_worker.js", "assets/js/app.js", "games.json",
                                     "games/one-game/cover.png", "games/one-game/one-game.gbc", "index.html"])
            self.assertEqual(z.read("_worker.js"), b"export default {};")
            self.assertEqual(z.read("games.json"), read_bytes(os.path.join(self.site, "games.json")))
        self.assertIn("6 files", out)
        self.assertIn("KB", out)
        self.assertIn("_worker.js", out)

    def test_deterministic(self):
        self.assertEqual(self.pack()[0], 0)
        first = read_bytes(self.out)
        os.utime(os.path.join(self.site, "index.html"), (1, 1))
        self.assertEqual(self.pack()[0], 0)
        self.assertEqual(read_bytes(self.out), first)

    def test_without_worker(self):
        os.remove(os.path.join(self.site, "_worker.js"))
        code, out, err = self.pack()
        self.assertEqual(code, 0, err)
        with zipfile.ZipFile(self.out) as z:
            self.assertNotIn("_worker.js", z.namelist())

    def test_refuses_secrets_and_pending(self):
        for rel in ("_pending/abcdef-01234567/rom.gbc", ".local/abcdef-01234567/record.json",
                    ".local/stats.sqlite3", ".env", ".env.local", "assets/.env.production",
                    "record.json", "games/one-game/record.json", "stats.sqlite3", "stats.sqlite3-journal",
                    "assets/data.db", "x.SQLITE", "stats.sqlite3-wal"):
            with self.subTest(rel=rel):
                p = self.write("site/" + rel, b"secret")
                code, _, err = self.pack()
                self.assertEqual(code, 1)
                self.assertIn("Refusing to package", err)
                self.assertFalse(os.path.exists(self.out))
                os.remove(p)
                if "/" in rel and rel.split("/")[0] in ("_pending", ".local"):
                    shutil.rmtree(os.path.join(self.site, rel.split("/")[0]))
        self.assertEqual(self.pack()[0], 0)

    def build(self, out_dir):
        return run_cli(package.main, ["--site-dir", self.site, "--dir", out_dir])

    def listing(self, root):
        found = []
        for dirpath, _, names in os.walk(root):
            for n in names:
                found.append(os.path.relpath(os.path.join(dirpath, n), root).replace(os.sep, "/"))
        return sorted(found)

    def test_dir_build_holds_the_same_files_as_the_zip(self):
        self.write("site/assets/js/dev/upload-stub.js", b"// test helper")
        dist = self.path("dist")
        code, out, err = self.build(dist)
        self.assertEqual(code, 0, err)
        self.assertEqual(self.pack()[0], 0)
        with zipfile.ZipFile(self.out) as z:
            self.assertEqual(self.listing(dist), sorted(z.namelist()))
        self.assertIn("_worker.js", os.listdir(dist))
        self.assertEqual(read_bytes(os.path.join(dist, "_worker.js")), b"export default {};")
        self.assertIn(dist, out)

    def test_dir_build_refuses_a_folder_with_files_in_it_and_the_site_itself(self):
        dist = self.path("dist")
        os.makedirs(dist)
        self.assertEqual(self.build(dist)[0], 0)          # an empty folder is fine
        code, _, err = self.build(dist)                    # now it has a build in it
        self.assertEqual(code, 1)
        self.assertIn("remove it first", err)
        code, _, err = self.build(os.path.join(self.site, "dist"))
        self.assertEqual(code, 1)
        self.assertIn("outside the site folder", err)

    def test_dir_build_refuses_when_validation_fails(self):
        os.remove(os.path.join(self.site, "games.json"))
        dist = self.path("dist")
        self.assertEqual(self.build(dist)[0], 1)
        self.assertFalse(os.path.exists(dist))

    def test_dev_folders_are_left_out(self):
        self.write("site/assets/js/dev/upload-stub.js", b"// test helper")
        self.write("site/dev/notes.txt", b"local only")
        code, _, err = self.pack()
        self.assertEqual(code, 0, err)
        with zipfile.ZipFile(self.out) as z:
            self.assertFalse([n for n in z.namelist() if "dev/" in n])

    def test_a_game_called_dev_is_kept(self):
        rom = make_rom(seed=3001)
        write_site(self.site, [(make_entry("one-game", make_rom(seed=3000)), make_rom(seed=3000), make_png()),
                               (make_entry("dev", rom), rom, make_png())])
        code, _, err = self.pack()
        self.assertEqual(code, 0, err)
        with zipfile.ZipFile(self.out) as z:
            self.assertIn("games/dev/dev.gbc", z.namelist())

    def test_refuses_when_validation_fails(self):
        with open(os.path.join(self.site, "games.json"), "w") as f:
            f.write('{"version": 1, "games": [{"slug": "BAD"}]}')
        code, _, err = self.pack()
        self.assertEqual(code, 1)
        self.assertIn("Validation failed", err)
        self.assertFalse(os.path.exists(self.out))

    def test_refuses_symlink_out_of_site_and_zip_inside_site(self):
        self.write("outside.txt", b"private")
        os.symlink(self.path("outside.txt"), os.path.join(self.site, "leak.txt"))
        code, _, err = self.pack()
        self.assertEqual(code, 1)
        self.assertIn("outside the site folder", err)
        os.remove(os.path.join(self.site, "leak.txt"))
        code, _, err = run_cli(package.main, ["--site-dir", self.site, "--output",
                                              os.path.join(self.site, "x.zip")])
        self.assertEqual(code, 1)
        self.assertIn("outside the site folder", err)

    def test_replaces_existing_zip_atomically(self):
        with open(self.out, "wb") as f:
            f.write(b"old")
        self.assertEqual(self.pack()[0], 0)
        self.assertTrue(zipfile.is_zipfile(self.out))
        self.assertEqual([n for n in os.listdir(self.path("out")) if n.startswith(".tmp-")], [])


class GitignoreTests(TempDirTestCase):
    def test_generated_files_are_ignored(self):
        with open(os.path.join(ROOT, ".gitignore"), encoding="utf-8") as f:
            patterns = {line.strip() for line in f if line.strip() and not line.startswith("#")}
        for p in ("_backups/", "_incoming/", ".local/", "brew-retro-site.zip", "__pycache__/", ".DS_Store",
                  "*.sqlite3"):
            self.assertIn(p, patterns)
        self.assertEqual(os.path.relpath(files.DEFAULT_PENDING_DIR, ROOT), ".local")
