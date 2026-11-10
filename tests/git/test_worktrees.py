"""AC1: worktree create/commit/remove leaves the user's checkout byte-identical."""

import hashlib
import os
from collections.abc import Callable
from pathlib import Path

import pytest

from ultron.git import GitError, GitRepo, Identity, task_branch

AUTHOR = Identity("ultron developer", "ultron@example.com")
REQ = "R-20261110-a3f2"


def _ref_sha(git_dir: Path, ref: str) -> str:
    loose = git_dir / ref
    if loose.exists():
        return loose.read_text(encoding="utf-8").strip()
    for line in (git_dir / "packed-refs").read_text(encoding="utf-8").splitlines():
        if line.endswith(" " + ref):
            return line.split()[0]
    raise AssertionError(f"no ref {ref}")


def snapshot(repo: Path) -> dict[str, object]:
    """The user's checkout, read straight from disk (never via `git status`)."""
    git_dir = repo / ".git"
    head = (git_dir / "HEAD").read_text(encoding="utf-8")
    ref = head.removeprefix("ref: ").strip()
    files: dict[str, str] = {}
    for root, dirs, names in os.walk(repo):
        dirs[:] = [d for d in dirs if d != ".git"]
        for name in names:
            path = Path(root) / name
            rel = path.relative_to(repo).as_posix()
            files[rel] = hashlib.sha256(path.read_bytes()).hexdigest()
    return {
        "HEAD": head,
        "ref_sha": _ref_sha(git_dir, ref),
        "index": (git_dir / "index").read_bytes(),
        "files": files,
    }


def test_worktree_lifecycle_leaves_user_checkout_identical(
    gitrepo: GitRepo, repo: Path, work_folder: Path, git: Callable[..., str]
) -> None:
    # A dirty, staged and untracked state in the user's tree must survive too.
    (repo / "app.py").write_text("x = 1\ny = 20\nz = 3\n", encoding="utf-8")
    (repo / "staged.txt").write_text("staged\n", encoding="utf-8")
    git(repo, "add", "staged.txt")
    (repo / "untracked.txt").write_text("mine\n", encoding="utf-8")
    before = snapshot(repo)

    branch = task_branch(REQ, "T1")
    path = gitrepo.add_worktree("repo-T1", branch, "main")
    assert path.parent == work_folder
    assert (path / "app.py").read_text(encoding="utf-8") == "x = 1\ny = 2\nz = 3\n"
    (path / "feature.py").write_text("print('hi')\n", encoding="utf-8")
    (path / "README.md").write_text("hello\nworld\n", encoding="utf-8")
    sha = gitrepo.commit(path, ["feature.py", "README.md"], "T1: feature", AUTHOR)
    assert gitrepo.resolve(branch) == sha
    assert git(path, "log", "-1", "--format=%an <%ae>%n%s").splitlines() == [
        "ultron developer <ultron@example.com>",
        "T1: feature",
    ]
    gitrepo.remove_worktree(path)

    assert not path.exists()
    assert snapshot(repo) == before
    assert git(repo, "worktree", "list", "--porcelain").count("worktree ") == 1


def test_commit_only_given_paths(gitrepo: GitRepo, git: Callable[..., str]) -> None:
    path = gitrepo.add_worktree("repo-T2", task_branch(REQ, "T2"), "main")
    (path / "a.txt").write_text("a\n", encoding="utf-8")
    (path / "b.txt").write_text("b\n", encoding="utf-8")
    gitrepo.commit(path, ["a.txt"], "only a", AUTHOR)
    assert git(path, "show", "--name-only", "--format=", "HEAD").split() == ["a.txt"]
    assert (path / "b.txt").exists()


def test_commit_records_deletion(gitrepo: GitRepo, git: Callable[..., str]) -> None:
    path = gitrepo.add_worktree("repo-T3", task_branch(REQ, "T3"), "main")
    (path / "README.md").unlink()
    gitrepo.commit(path, ["README.md"], "delete readme", AUTHOR)
    assert "README.md" not in git(path, "ls-files").split()


def test_commit_outside_work_folder_is_refused(gitrepo: GitRepo, repo: Path) -> None:
    (repo / "x.txt").write_text("x\n", encoding="utf-8")
    with pytest.raises(GitError, match="outside the work folder"):
        gitrepo.commit(repo, ["x.txt"], "nope", AUTHOR)


def test_existing_branch_is_never_moved(
    gitrepo: GitRepo, head: Callable[..., str], repo: Path
) -> None:
    before = head(repo, "main")
    with pytest.raises(GitError, match="already exists"):
        gitrepo.add_worktree("repo-main", "main", "HEAD~1")
    assert head(repo, "main") == before


def test_remove_outside_work_folder_is_refused(gitrepo: GitRepo, repo: Path) -> None:
    with pytest.raises(GitError, match="outside the work folder"):
        gitrepo.remove_worktree(repo)
    assert (repo / ".git").exists()


def test_remove_refuses_dirty_worktree(gitrepo: GitRepo) -> None:
    path = gitrepo.add_worktree("repo-T4", task_branch(REQ, "T4"), "main")
    (path / "README.md").write_text("changed\n", encoding="utf-8")
    with pytest.raises(GitError):
        gitrepo.remove_worktree(path)
    assert (path / "README.md").read_text(encoding="utf-8") == "changed\n"


@pytest.mark.parametrize("name", ["", "..", "../escape", "a/b", "-x", "a b"])
def test_bad_worktree_names_are_refused(gitrepo: GitRepo, name: str) -> None:
    with pytest.raises(ValueError):
        gitrepo.add_worktree(name, task_branch(REQ, "T5"), "main")


def test_worktrees_lists_branches(gitrepo: GitRepo, repo: Path) -> None:
    path = gitrepo.add_worktree("repo-T6", task_branch(REQ, "T6"), "main")
    found = {str(p): b for p, b in gitrepo.worktrees()}
    assert len(found) == 2
    by_branch = {b: p for p, b in found.items()}
    assert os.path.samefile(by_branch["main"], repo)
    assert os.path.samefile(by_branch[task_branch(REQ, "T6")], path)
