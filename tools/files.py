"""Where things live in the project, and how the tools write files safely."""

import contextlib
import os
import tempfile
from typing import Iterator, Optional

TOOLS_DIR = os.path.dirname(os.path.abspath(__file__))
PROJECT_ROOT = os.path.dirname(TOOLS_DIR)
DEFAULT_SITE_DIR = os.path.join(PROJECT_ROOT, "site")
WORKER_PATH = os.path.join(DEFAULT_SITE_DIR, "_worker.js")
DEFAULT_ZIP = os.path.join(PROJECT_ROOT, "chromatic-hub-site.zip")

# Local development data (git-ignored, never packaged): pending submissions as <id>/ folders,
# plus the stats database that tools/serve.py keeps next to them by default.
LOCAL_DIR = os.path.join(PROJECT_ROOT, ".local")
DEFAULT_PENDING_DIR = LOCAL_DIR
STATS_DB_NAME = "stats.sqlite3"


def is_same_or_inside(path: str, root: str) -> bool:
    """True when `path` is `root` or somewhere below it, after resolving symlinks."""
    p, r = os.path.realpath(path), os.path.realpath(root)
    return p == r or p.startswith(r + os.sep)


@contextlib.contextmanager
def atomic_output(path: str, mode: Optional[int] = None) -> Iterator[str]:
    """Yield a temporary path next to `path`; on success it replaces `path` in one step.

    The new file gets `mode`, or the permissions of the file it replaces (0644 when there is
    none). On any failure the temporary file is removed and `path` is left as it was.
    """
    directory = os.path.dirname(os.path.abspath(path))
    fd, tmp = tempfile.mkstemp(prefix=".tmp-", dir=directory)
    os.close(fd)
    try:
        yield tmp
        if mode is None:
            try:
                mode = os.stat(path).st_mode & 0o777
            except OSError:
                mode = 0o644
        os.chmod(tmp, mode)
        os.replace(tmp, path)
    except BaseException:
        try:
            os.unlink(tmp)
        except OSError:
            pass
        raise


def atomic_write_bytes(path: str, data: bytes, mode: Optional[int] = None) -> None:
    """Write `data` to `path` atomically (temp file in the same folder, fsync, rename)."""
    with atomic_output(path, mode) as tmp:
        with open(tmp, "wb") as f:
            f.write(data)
            f.flush()
            os.fsync(f.fileno())


def atomic_write_text(path: str, text: str) -> None:
    """Write UTF-8 `text` to `path` atomically, with line endings exactly as given."""
    atomic_write_bytes(path, text.encode("utf-8"))
