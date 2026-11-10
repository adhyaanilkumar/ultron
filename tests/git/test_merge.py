"""AC2: merges detect conflicts and abort cleanly; clean merges move only the target."""

import threading
from collections.abc import Callable
from pathlib import Path

import pytest

from ultron.git import (
    Conflict,
    GitError,
    GitRepo,
    Identity,
    Merged,
    TargetCheckedOut,
    task_branch,
)

AUTHOR = Identity("ultron merge", "merge@example.com")
REQ = "R-20261110-a3f2"


def _branch_with(
    gitrepo: GitRepo, name: str, task: str, files: dict[str, str], base: str = "main"
) -> str:
    branch = task_branch(REQ, task)
    path = gitrepo.add_worktree(name, branch, base)
    for rel, text in files.items():
        (path / rel).write_text(text, encoding="utf-8")
    gitrepo.commit(path, list(files), f"{task} change", AUTHOR)
    gitrepo.remove_worktree(path)
    return branch


@pytest.fixture
def target(gitrepo: GitRepo) -> str:
    """An integration branch that isn't checked out anywhere."""
    gitrepo.create_branch("integration", "main")
    return "integration"


def _no_merge_in_progress(repo: Path, git: Callable[..., str]) -> None:
    git_dirs = [repo / ".git", *(repo / ".git" / "worktrees").glob("*")]
    for git_dir in git_dirs:
        assert not (git_dir / "MERGE_HEAD").exists(), git_dir
    status = git(repo, "status")
    assert "merging" not in status.lower()
    assert "unmerged" not in status.lower()


def test_conflict_returns_files_and_moves_nothing(
    gitrepo: GitRepo, repo: Path, target: str, git: Callable[..., str]
) -> None:
    a = _branch_with(gitrepo, "w-a", "T1", {"app.py": "x = 1\ny = 'a'\nz = 3\n"})
    b = _branch_with(
        gitrepo,
        "w-b",
        "T2",
        {"app.py": "x = 1\ny = 'b'\nz = 3\n", "README.md": "hello\nb\n"},
    )
    assert isinstance(gitrepo.merge(target, a, "merge T1", AUTHOR), Merged)
    before = gitrepo.resolve(target)
    main_before = gitrepo.resolve("main")

    result = gitrepo.merge(target, b, "merge T2", AUTHOR)

    assert result == Conflict(("app.py",))
    assert gitrepo.resolve(target) == before
    assert gitrepo.resolve("main") == main_before
    _no_merge_in_progress(repo, git)


def test_conflict_lists_every_file(gitrepo: GitRepo, target: str) -> None:
    a = _branch_with(gitrepo, "w-a", "T1", {"app.py": "a\n", "README.md": "a\n"})
    b = _branch_with(gitrepo, "w-b", "T2", {"app.py": "b\n", "README.md": "b\n"})
    gitrepo.merge(target, a, "merge T1", AUTHOR)
    result = gitrepo.merge(target, b, "merge T2", AUTHOR)
    assert isinstance(result, Conflict)
    assert sorted(result.files) == ["README.md", "app.py"]


def test_clean_merge_moves_only_target(
    gitrepo: GitRepo, repo: Path, target: str, git: Callable[..., str]
) -> None:
    a = _branch_with(gitrepo, "w-a", "T1", {"new a.txt": "a\n"})
    b = _branch_with(gitrepo, "w-b", "T2", {"b.txt": "b\n"})
    a_sha, b_sha = gitrepo.resolve(a), gitrepo.resolve(b)
    main_before = gitrepo.resolve("main")
    old = gitrepo.resolve(target)

    first = gitrepo.merge(target, a, "merge T1", AUTHOR)
    second = gitrepo.merge(target, b, "merge T2", AUTHOR)

    assert isinstance(first, Merged) and isinstance(second, Merged)
    assert gitrepo.resolve(target) == second.commit
    parents = git(repo, "rev-list", "--parents", "-n", "1", second.commit).split()
    assert parents[1:] == [first.commit, b_sha]
    assert git(repo, "rev-list", "--parents", "-n", "1", first.commit).split()[1:] == [
        old,
        a_sha,
    ]
    files = git(repo, "ls-tree", "-r", "--name-only", second.commit).splitlines()
    assert {"new a.txt", "b.txt", "app.py", "README.md"} <= set(files)
    assert git(
        repo, "log", "-1", "--format=%an <%ae>%n%s", second.commit
    ).splitlines() == [
        "ultron merge <merge@example.com>",
        "merge T2",
    ]
    assert gitrepo.resolve("main") == main_before
    assert gitrepo.resolve(a) == a_sha and gitrepo.resolve(b) == b_sha
    _no_merge_in_progress(repo, git)


def test_already_merged_is_a_no_op(gitrepo: GitRepo, target: str) -> None:
    a = _branch_with(gitrepo, "w-a", "T1", {"a.txt": "a\n"})
    first = gitrepo.merge(target, a, "merge T1", AUTHOR)
    assert gitrepo.merge(target, a, "again", AUTHOR) == first


def test_target_checked_out_by_user_is_refused(
    gitrepo: GitRepo, repo: Path, git: Callable[..., str]
) -> None:
    a = _branch_with(gitrepo, "w-a", "T1", {"a.txt": "a\n"})
    before = gitrepo.resolve("main")
    with pytest.raises(TargetCheckedOut):
        gitrepo.merge("main", a, "merge", AUTHOR)
    assert gitrepo.resolve("main") == before
    assert not (repo / "a.txt").exists()
    _no_merge_in_progress(repo, git)


def test_target_checked_out_in_ultron_worktree_is_refused(
    gitrepo: GitRepo, git: Callable[..., str]
) -> None:
    """Being inside the work folder doesn't make a checked-out branch safe to move."""
    a = _branch_with(gitrepo, "w-a", "T1", {"a.txt": "a\n"})
    held = gitrepo.add_worktree("w-held", "ultron/held", "main")
    before = gitrepo.resolve("ultron/held")
    with pytest.raises(TargetCheckedOut):
        gitrepo.merge("ultron/held", a, "merge", AUTHOR)
    assert gitrepo.resolve("ultron/held") == before
    assert git(held, "status", "--porcelain") == ""


def test_unknown_source_is_an_error(gitrepo: GitRepo, target: str) -> None:
    with pytest.raises(GitError, match="unknown revision"):
        gitrepo.merge(target, "no-such-branch", "merge", AUTHOR)


def test_parallel_merges_lose_nothing(gitrepo: GitRepo, target: str) -> None:
    branches = [
        _branch_with(gitrepo, f"w-{k}", f"T{k}", {f"f{k}.txt": f"{k}\n"})
        for k in range(1, 5)
    ]
    errors: list[Exception] = []

    def run(branch: str) -> None:
        try:
            assert isinstance(
                gitrepo.merge(target, branch, f"merge {branch}", AUTHOR), Merged
            )
        except Exception as exc:  # noqa: BLE001 - re-raised via the errors list
            errors.append(exc)

    threads = [threading.Thread(target=run, args=(b,)) for b in branches]
    for t in threads:
        t.start()
    for t in threads:
        t.join()
    assert errors == []
    tip = gitrepo.resolve(target)
    diff = gitrepo.diff("main", tip)
    assert sorted(f.path for f in diff.files) == [
        "f1.txt",
        "f2.txt",
        "f3.txt",
        "f4.txt",
    ]
