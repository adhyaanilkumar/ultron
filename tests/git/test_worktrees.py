"""AC1: worktree create/commit/remove leaves the user's checkout byte-identical."""

import hashlib
import os
import shutil
from collections.abc import Callable
from pathlib import Path

import pytest

from ultron.git import GitError, GitRepo, Identity, WorkFolderOverlapsRepo, task_branch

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


# ----- "inside the work folder" alone never makes a path ultron's -----


def _plain_repo(path: Path, git: Callable[..., str]) -> Path:
    path.mkdir(parents=True)
    git(path, "init", "-q", "-b", "main")
    (path / "f.txt").write_text("one\n", encoding="utf-8")
    git(path, "add", "-A")
    git(path, "commit", "-q", "-m", "base")
    return path


@pytest.mark.parametrize(
    "where", ["around the repo", "the repo itself", "inside the repo", "inside .git"]
)
def test_work_folder_overlapping_the_repo_is_refused(
    work_root: Path, git: Callable[..., str], where: str
) -> None:
    repo = _plain_repo(work_root / "outer" / "repo", git)
    work = {
        "around the repo": work_root / "outer",
        "the repo itself": repo,
        "inside the repo": repo / "work",
        "inside .git": repo / ".git" / "work",
    }[where]
    with pytest.raises(WorkFolderOverlapsRepo, match="outside the repo"):
        GitRepo(repo, work)


def test_work_folder_inside_users_linked_worktree_is_refused(
    repo: Path, work_root: Path, git: Callable[..., str]
) -> None:
    users = work_root / "users-wt"
    git(repo, "worktree", "add", "-q", "-b", "users-branch", str(users))
    with pytest.raises(WorkFolderOverlapsRepo):
        GitRepo(repo, users / "work")


def test_commit_refuses_users_linked_worktree_inside_work_folder(
    gitrepo: GitRepo, repo: Path, work_folder: Path, git: Callable[..., str]
) -> None:
    users = work_folder / "nested" / "users-wt"
    git(repo, "worktree", "add", "-q", "-b", "users-branch", str(users))
    (users / "x.txt").write_text("x\n", encoding="utf-8")
    before = gitrepo.resolve("users-branch")
    with pytest.raises(GitError, match="isn't one of ultron's worktrees"):
        gitrepo.commit(users, ["x.txt"], "nope", AUTHOR)
    with pytest.raises(GitError, match="isn't one of ultron's worktrees"):
        gitrepo.remove_worktree(users)
    assert gitrepo.resolve("users-branch") == before
    assert users.exists()


def test_commit_refuses_a_subfolder_of_a_worktree(gitrepo: GitRepo) -> None:
    path = gitrepo.add_worktree("repo-T7", task_branch(REQ, "T7"), "main")
    (path / "notes dir" / "b.txt").write_text("b\n", encoding="utf-8")
    with pytest.raises(GitError, match="isn't one of ultron's worktrees"):
        gitrepo.commit(path / "notes dir", ["b.txt"], "nope", AUTHOR)


def test_commit_refuses_stale_worktree_slot_holding_another_repo(
    gitrepo: GitRepo, git: Callable[..., str]
) -> None:
    """A registered worktree whose folder was replaced by another repo isn't ultron's."""
    path = gitrepo.add_worktree("repo-T8", task_branch(REQ, "T8"), "main")
    shutil.rmtree(path)
    _plain_repo(path, git)
    (path / "f.txt").write_text("someone else's work\n", encoding="utf-8")
    before = git(path, "rev-parse", "HEAD")
    with pytest.raises(GitError, match="another checkout"):
        gitrepo.commit(path, ["f.txt"], "nope", AUTHOR)
    assert git(path, "rev-parse", "HEAD") == before
    assert git(path, "status", "--porcelain") == " M f.txt\n"


@pytest.mark.parametrize("var", ["GIT_DIR", "GIT_INDEX_FILE", "GIT_WORK_TREE"])
def test_inherited_git_env_cannot_redirect_a_commit(
    gitrepo: GitRepo, repo: Path, monkeypatch: pytest.MonkeyPatch, var: str
) -> None:
    path = gitrepo.add_worktree("repo-T9", task_branch(REQ, "T9"), "main")
    (path / "README.md").write_text("task change\n", encoding="utf-8")
    before = snapshot(repo)
    users = {
        "GIT_DIR": repo / ".git",
        "GIT_INDEX_FILE": repo / ".git" / "index",
        "GIT_WORK_TREE": repo,
    }
    monkeypatch.setenv(var, str(users[var]))
    sha = gitrepo.commit(path, ["README.md"], "task", AUTHOR)
    monkeypatch.delenv(var)
    assert snapshot(repo) == before
    assert gitrepo.resolve(task_branch(REQ, "T9")) == sha
    assert gitrepo.diff("main", sha).files[0].path == "README.md"


def test_diff_of_users_working_tree_leaves_their_index_alone(
    gitrepo: GitRepo, repo: Path
) -> None:
    """`git diff` rewrites a stale index in passing; ultron's diff must not."""
    stamp = (repo / "app.py").stat().st_mtime + 100
    os.utime(repo / "app.py", (stamp, stamp))  # same content, new stat data
    (repo / "README.md").write_text("hello\nmore\n", encoding="utf-8")
    index = (repo / ".git" / "index").read_bytes()
    diff = gitrepo.diff("HEAD~1")
    assert (repo / ".git" / "index").read_bytes() == index
    assert sorted((f.path, f.added, f.removed) for f in diff.files) == [
        ("README.md", 1, 0),
        ("notes dir/a note.txt", 1, 0),
    ]
