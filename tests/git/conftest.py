"""Fixtures for the git layer: throwaway repos with isolated git config.

Every repo lives at a path containing a space (AC5). The work folder never does: when
pytest's temp folder has a space (as on the owner's machine), the fixture uses its
8.3 short form, and fails loudly if that doesn't help.
"""

import subprocess
import sys
from collections.abc import Callable, Iterator
from pathlib import Path

import pytest

from ultron.git import GitRepo

Git = Callable[..., str]

_LEAKY_ENV = (
    "GIT_DIR",
    "GIT_WORK_TREE",
    "GIT_INDEX_FILE",
    "GIT_OBJECT_DIRECTORY",
    "GIT_COMMON_DIR",
    "GIT_AUTHOR_NAME",
    "GIT_AUTHOR_EMAIL",
    "GIT_COMMITTER_NAME",
    "GIT_COMMITTER_EMAIL",
)


def _short_path(path: Path) -> Path:
    if sys.platform != "win32":
        return path
    import ctypes

    buffer = ctypes.create_unicode_buffer(32768)
    length = ctypes.windll.kernel32.GetShortPathNameW(str(path), buffer, len(buffer))
    if length == 0 or length > len(buffer):
        return path
    return Path(buffer.value)


@pytest.fixture(autouse=True)
def isolated_git_config(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> Iterator[None]:
    """Keep the owner's global/system git config (signing, hooks, autocrlf) out."""
    config = tmp_path / "gitconfig"
    config.write_text(
        "[user]\n"
        "\tname = Test User\n"
        "\temail = test@example.com\n"
        "[init]\n"
        "\tdefaultBranch = main\n"
        "[core]\n"
        "\tautocrlf = false\n"
        "[commit]\n"
        "\tgpgsign = false\n"
        "[tag]\n"
        "\tgpgsign = false\n",
        encoding="utf-8",
    )
    monkeypatch.setenv("GIT_CONFIG_GLOBAL", str(config))
    monkeypatch.setenv("GIT_CONFIG_NOSYSTEM", "1")
    for name in _LEAKY_ENV:
        monkeypatch.delenv(name, raising=False)
    # Never discover a repo above the test's own temp folder.
    monkeypatch.setenv("GIT_CEILING_DIRECTORIES", str(tmp_path))
    yield


@pytest.fixture
def git() -> Git:
    """Run git directly (not through the module under test) and return stdout."""

    def run(cwd: Path, *args: str, input: str | None = None) -> str:
        result = subprocess.run(
            ["git", "-C", str(cwd), *args],
            capture_output=True,
            text=True,
            encoding="utf-8",
            input=input,
            check=False,
        )
        if result.returncode != 0:
            raise AssertionError(
                f"git {' '.join(args)} failed ({result.returncode}): {result.stderr}"
            )
        return result.stdout

    return run


@pytest.fixture
def work_root(tmp_path: Path) -> Path:
    """A folder without spaces in its path (NFR3)."""
    root = tmp_path / "nospace"
    root.mkdir()
    if " " in str(root):
        root = _short_path(root)
    if " " in str(root):
        pytest.fail(f"no space-free temp folder available: {root}")
    return root


@pytest.fixture
def repo(tmp_path: Path, git: Git) -> Path:
    """A user repo at a path with a space, on `main`, with two commits."""
    path = tmp_path / "user repo"
    path.mkdir()
    git(path, "init", "-q", "-b", "main")
    (path / "README.md").write_text("hello\n", encoding="utf-8")
    (path / "app.py").write_text("x = 1\ny = 2\nz = 3\n", encoding="utf-8")
    git(path, "add", "-A")
    git(path, "commit", "-q", "-m", "initial")
    (path / "notes dir").mkdir()
    (path / "notes dir" / "a note.txt").write_text("one\n", encoding="utf-8")
    git(path, "add", "-A")
    git(path, "commit", "-q", "-m", "second")
    assert " " in str(path)
    return path


@pytest.fixture
def work_folder(work_root: Path) -> Path:
    return work_root / "work"


@pytest.fixture
def gitrepo(repo: Path, work_folder: Path) -> GitRepo:
    return GitRepo(repo, work_folder)


@pytest.fixture
def head(git: Git) -> Callable[..., str]:
    def resolve(cwd: Path, rev: str = "HEAD") -> str:
        return git(cwd, "rev-parse", "--verify", rev).strip()

    return resolve
