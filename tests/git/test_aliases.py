"""The work folder overlap check compares folders, not spellings.

A folder inside the user's checkout can be written many ways: through a link, an 8.3
short name, `\\\\?\\C:\\...`, `\\\\.\\C:\\...` or the `\\\\localhost\\C$\\...` admin share.
Each must be refused like the plain path. The repo's git dir counts as part of the
repo even when it lives apart from the checkout (`--separate-git-dir`).
"""

import ctypes
import os
import sys
from collections.abc import Callable
from pathlib import Path

import pytest

from ultron.git import GitRepo, Identity, WorkFolderOverlapsRepo

AUTHOR = Identity("ultron developer", "ultron@example.com")
WIN = sys.platform == "win32"


def _short(path: Path) -> str:
    """A space-free spelling of an existing folder (8.3 on Windows)."""
    if " " not in str(path):
        return str(path)
    if not WIN:
        pytest.skip("needs 8.3 short names")
    buffer = ctypes.create_unicode_buffer(32768)
    length = ctypes.windll.kernel32.GetShortPathNameW(str(path), buffer, len(buffer))
    if not 0 < length < len(buffer) or " " in buffer.value:
        pytest.skip("8.3 short names are off on this volume")
    return buffer.value


def _link(target: Path, link: Path) -> str:
    """A directory link: a junction on Windows (no admin rights), else a symlink."""
    link.parent.mkdir(parents=True, exist_ok=True)
    if WIN:
        import _winapi

        _winapi.CreateJunction(str(target), str(link))
    else:
        link.symlink_to(target, target_is_directory=True)
    return str(link)


def _spell(how: str, folder: Path, work_root: Path) -> str:
    """`folder` (which exists) written another way."""
    if how == "link":
        return _link(folder, work_root / "links" / "alias")
    plain = _short(folder)
    if how == "extended prefix":
        return "\\\\?\\" + plain
    if how == "device prefix":
        return "\\\\.\\" + plain
    if how == "unc admin share":
        share = "\\\\localhost\\" + plain[0] + "$" + plain[2:]
        if not os.path.isdir(share):
            pytest.skip("the admin share isn't reachable here")
        return share
    raise AssertionError(how)


SPELLINGS = ["link"] + (
    ["extended prefix", "device prefix", "unc admin share"] if WIN else []
)


@pytest.mark.parametrize("how", SPELLINGS)
@pytest.mark.parametrize(
    "where", ["the repo itself", "inside the repo", "inside .git", "around the repo"]
)
def test_overlap_is_refused_under_another_spelling(
    repo: Path, work_root: Path, how: str, where: str
) -> None:
    anchor, rest = {
        "the repo itself": (repo, ""),
        "inside the repo": (repo, "work"),
        "inside .git": (repo / ".git", "work"),
        "around the repo": (repo.parent, ""),
    }[where]
    spelled = _spell(how, anchor, work_root)
    work = spelled + (os.sep + rest if rest else "")
    assert " " not in work
    with pytest.raises(WorkFolderOverlapsRepo):
        GitRepo(repo, work)
    assert not (repo / "work").exists()


def test_linked_work_folder_outside_the_repo_still_works(
    repo: Path, work_root: Path
) -> None:
    real = work_root / "real-work"
    real.mkdir()
    gitrepo = GitRepo(repo, _link(real, work_root / "linked-work"))
    path = gitrepo.add_worktree("T1", "ultron/R-20261110-a3f2/T1", "main")
    (path / "x.txt").write_text("x\n", encoding="utf-8")
    gitrepo.commit(path, ["x.txt"], "x", AUTHOR)
    gitrepo.remove_worktree(path)
    assert not (real / "T1").exists()


def test_separate_git_dir_counts_as_part_of_the_repo(
    work_root: Path, git: Callable[..., str]
) -> None:
    git_dir = work_root / "gitdirs" / "proj.git"
    git_dir.parent.mkdir()  # git for Windows won't create it
    checkout = work_root / "checkout"
    git(
        work_root,
        "init",
        "-q",
        "-b",
        "main",
        f"--separate-git-dir={git_dir}",
        str(checkout),
    )
    (checkout / "c.txt").write_text("c\n", encoding="utf-8")
    git(checkout, "add", "-A")
    git(checkout, "commit", "-q", "-m", "c")
    for work in (git_dir / "w", git_dir, work_root / "gitdirs"):
        with pytest.raises(WorkFolderOverlapsRepo):
            GitRepo(checkout, work)
    GitRepo(checkout, work_root / "work")
