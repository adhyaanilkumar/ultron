"""AC3: `diff(base)` per-file counts match `git diff --numstat`."""

from collections.abc import Callable
from pathlib import Path

from ultron.git import FileStat, GitRepo, Identity, task_branch

AUTHOR = Identity("ultron developer", "ultron@example.com")


def _numstat(git: Callable[..., str], cwd: Path, *revs: str) -> list[FileStat]:
    out = git(cwd, "diff", "--numstat", "--no-renames", *revs)
    stats = []
    for line in out.splitlines():
        added, removed, path = line.split("\t", 2)
        stats.append(
            FileStat(
                path,
                None if added == "-" else int(added),
                None if removed == "-" else int(removed),
            )
        )
    return stats


def _change_everything(path: Path) -> None:
    (path / "app.py").write_text("x = 1\nz = 3\nw = 4\nv = 5\n", encoding="utf-8")
    (path / "README.md").unlink()
    (path / "new file.txt").write_text("a\nb\nc\n", encoding="utf-8")
    (path / "image.bin").write_bytes(bytes(range(256)) * 4)
    (path / "notes dir" / "a note.txt").write_text("one\ntwo\n", encoding="utf-8")


PATHS = ["app.py", "README.md", "new file.txt", "image.bin", "notes dir/a note.txt"]


def test_committed_diff_matches_numstat(
    gitrepo: GitRepo, git: Callable[..., str]
) -> None:
    base = gitrepo.resolve("main")
    path = gitrepo.add_worktree("repo-T1", task_branch("R-20261110-a3f2", "T1"), base)
    _change_everything(path)
    tip = gitrepo.commit(path, PATHS, "T1", AUTHOR)

    diff = gitrepo.diff(base, tip)
    expected = _numstat(git, path, base, tip)

    assert list(diff.files) == expected
    by_path = {f.path: f for f in diff.files}
    assert by_path["app.py"] == FileStat("app.py", 2, 1)
    assert by_path["README.md"] == FileStat("README.md", 0, 1)
    assert by_path["new file.txt"] == FileStat("new file.txt", 3, 0)
    assert by_path["image.bin"] == FileStat("image.bin", None, None)
    assert by_path["notes dir/a note.txt"] == FileStat("notes dir/a note.txt", 1, 0)
    assert diff.added == 6 and diff.removed == 2


def test_working_tree_diff_in_worktree(
    gitrepo: GitRepo, git: Callable[..., str]
) -> None:
    base = gitrepo.resolve("main")
    path = gitrepo.add_worktree("repo-T2", task_branch("R-20261110-a3f2", "T2"), base)
    (path / "app.py").write_text("x = 1\n", encoding="utf-8")
    diff = gitrepo.diff(base, cwd=path)
    assert list(diff.files) == _numstat(git, path, base)
    assert list(diff.files) == [FileStat("app.py", 0, 2)]


def test_no_changes_is_empty(gitrepo: GitRepo) -> None:
    diff = gitrepo.diff("main", "main")
    assert diff.files == ()
    assert diff.added == 0 and diff.removed == 0
