"""AC1: worktree create/commit/remove leaves the user's checkout byte-identical."""

import hashlib
import os
import shutil
from collections.abc import Callable
from pathlib import Path
from typing import Any

import pytest

from ultron.git import GitError, GitRepo, Identity, WorkFolderOverlapsRepo, task_branch
from ultron.git import repo as repo_mod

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


# ----- ownership: only worktrees ultron created, reached through their own git dir -----


def _admin_dir(path: Path, git: Callable[..., str]) -> Path:
    return Path(git(path, "rev-parse", "--absolute-git-dir").strip())


def test_marker_lives_and_dies_with_the_worktree(
    gitrepo: GitRepo, git: Callable[..., str]
) -> None:
    branch = task_branch(REQ, "T10")
    path = gitrepo.add_worktree("repo-T10", branch, "main")
    admin = _admin_dir(path, git)
    marker = admin / "ultron-worktree"
    assert marker.read_text(encoding="utf-8").strip() == branch
    gitrepo.remove_worktree(path)
    assert not admin.exists()


def test_failed_marker_write_leaves_no_worktree(
    gitrepo: GitRepo, work_folder: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    def fail(admin: Path, branch: str) -> None:
        raise OSError("disk full")

    monkeypatch.setattr(repo_mod, "_write_marker", fail)
    with pytest.raises(OSError, match="disk full"):
        gitrepo.add_worktree("repo-T11", task_branch(REQ, "T11"), "main")
    assert not (work_folder / "repo-T11").exists()
    assert len(gitrepo.worktrees()) == 1
    assert not gitrepo.branch_exists(task_branch(REQ, "T11"))


def _disk_full(admin: Path, branch: str) -> None:
    raise OSError("disk full")


def test_failed_marker_write_takes_back_a_branch_on_an_unmerged_base(
    gitrepo: GitRepo, work_folder: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """A dependent task's base is its dependencies' work, which the user's HEAD
    doesn't hold, so `branch -d` refuses the new branch. It must go anyway (it holds
    nothing of its own), so that a retry works."""
    base = task_branch(REQ, "T20")
    dep = gitrepo.add_worktree("repo-T20", base, "main")
    (dep / "dep.txt").write_text("dep\n", encoding="utf-8")
    tip = gitrepo.commit(dep, ["dep.txt"], "dependency", AUTHOR)
    branch = task_branch(REQ, "T21")
    real = repo_mod._write_marker
    monkeypatch.setattr(repo_mod, "_write_marker", _disk_full)
    with pytest.raises(OSError, match="disk full"):
        gitrepo.add_worktree("repo-T21", branch, base)
    monkeypatch.setattr(repo_mod, "_write_marker", real)
    assert not (work_folder / "repo-T21").exists()
    assert not gitrepo.branch_exists(branch), "the new branch was left behind"
    assert gitrepo.resolve(base) == tip
    path = gitrepo.add_worktree("repo-T21", branch, base)  # the retry works
    assert gitrepo.resolve(branch) == tip
    assert (path / "dep.txt").is_file()


def test_failed_checkout_takes_back_its_new_branch(
    gitrepo: GitRepo, work_folder: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """`worktree add` can fail after the branch exists (git keeps a branch it made
    when the checkout fails); nothing may be left behind then either."""
    branch = task_branch(REQ, "T24")
    real = repo_mod._git

    def failing_checkout(args: list[str], *a: Any, **k: Any) -> Any:
        if args[:2] == ["worktree", "add"]:
            raise GitError("checkout failed")
        return real(args, *a, **k)

    monkeypatch.setattr(repo_mod, "_git", failing_checkout)
    with pytest.raises(GitError, match="checkout failed"):
        gitrepo.add_worktree("repo-T24", branch, "main")
    monkeypatch.setattr(repo_mod, "_git", real)
    assert not gitrepo.branch_exists(branch)
    assert not (work_folder / "repo-T24").exists()
    gitrepo.add_worktree("repo-T24", branch, "main")  # the retry works


def test_cleanup_keeps_a_new_branch_that_moved(
    gitrepo: GitRepo,
    repo: Path,
    git: Callable[..., str],
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """The new branch goes only while it still points where ultron made it."""
    branch = task_branch(REQ, "T22")
    main = gitrepo.resolve("main")
    # Same tree as `main`, so the new worktree stays clean and is removed.
    moved = git(repo, "commit-tree", "main^{tree}", "-p", "main", "-m", "moved").strip()

    def move_then_fail(admin: Path, name: str) -> None:
        git(repo, "update-ref", f"refs/heads/{name}", moved, main)
        raise OSError("disk full")

    monkeypatch.setattr(repo_mod, "_write_marker", move_then_fail)
    with pytest.raises(OSError, match="disk full"):
        gitrepo.add_worktree("repo-T22", branch, "main")
    assert len(gitrepo.worktrees()) == 1
    assert gitrepo.resolve(branch) == moved


def test_cleanup_keeps_a_branch_whose_worktree_stays(
    gitrepo: GitRepo, work_folder: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """If the new worktree can't be removed (a file landed in it), its branch is still
    checked out there: nothing is forced, so both stay."""
    branch = task_branch(REQ, "T23")
    path = work_folder / "repo-T23"

    def dirty_then_fail(admin: Path, name: str) -> None:
        (path / "late.txt").write_text("late\n", encoding="utf-8")
        raise OSError("disk full")

    monkeypatch.setattr(repo_mod, "_write_marker", dirty_then_fail)
    with pytest.raises(OSError, match="disk full"):
        gitrepo.add_worktree("repo-T23", branch, "main")
    assert (path / "late.txt").is_file()
    assert gitrepo.branch_exists(branch)
    assert [b for _p, b in gitrepo.worktrees()] == ["main", branch]


def test_users_worktree_directly_in_work_folder_is_not_ultrons(
    repo: Path, work_folder: Path, git: Callable[..., str]
) -> None:
    """A worktree the user made in the work folder looks like ultron's by its place;
    without ultron's marker, ultron neither commits in it nor removes it."""
    users = work_folder / "feature"
    git(repo, "worktree", "add", "-q", "-b", "feature", str(users))
    (users / "README.md").write_text("user's work\n", encoding="utf-8")
    before = git(repo, "rev-parse", "feature")
    gitrepo = GitRepo(repo, work_folder)
    with pytest.raises(GitError, match="isn't one of ultron's worktrees"):
        gitrepo.commit(users, ["README.md"], "sneaky", AUTHOR)
    with pytest.raises(GitError, match="isn't one of ultron's worktrees"):
        gitrepo.remove_worktree(users)
    assert git(repo, "rev-parse", "feature") == before
    assert git(users, "status", "--porcelain") == " M README.md\n"


@pytest.mark.parametrize("victim", ["another task", "the user's worktree"])
def test_rewritten_dot_git_file_cannot_redirect_a_commit(
    gitrepo: GitRepo, repo: Path, work_root: Path, git: Callable[..., str], victim: str
) -> None:
    """An agent in a task worktree can rewrite its `.git` file to point at another
    worktree's git dir. ultron's commit must not land there."""
    if victim == "another task":
        branch = task_branch(REQ, "T13")
        other = gitrepo.add_worktree("repo-T13", branch, "main")
    else:
        branch = "feature"
        other = work_root / "users-wt"
        git(repo, "worktree", "add", "-q", "-b", branch, str(other))
    path = gitrepo.add_worktree("repo-T12", task_branch(REQ, "T12"), "main")
    with open(path / ".git", "r+", encoding="utf-8") as gitfile:  # hidden on Windows
        gitfile.seek(0)
        gitfile.truncate()
        gitfile.write(f"gitdir: {_admin_dir(other, git).as_posix()}\n")
    (path / "README.md").write_text("task change\n", encoding="utf-8")
    tips = {b: gitrepo.resolve(b) for b in (branch, task_branch(REQ, "T12"))}
    with pytest.raises(GitError, match="isn't one of ultron's worktrees"):
        gitrepo.commit(path, ["README.md"], "task", AUTHOR)
    assert {b: gitrepo.resolve(b) for b in tips} == tips
    assert git(other, "status", "--porcelain") == ""


@pytest.mark.parametrize("switch", [["switch", "-q", "-c", "sneaky"], ["main"]])
def test_commit_refuses_a_worktree_switched_to_another_branch(
    gitrepo: GitRepo, repo: Path, git: Callable[..., str], switch: list[str]
) -> None:
    """An agent that moved its worktree to another branch (even the user's current
    one) must not get ultron to commit there."""
    path = gitrepo.add_worktree("repo-T14", task_branch(REQ, "T14"), "main")
    if switch == ["main"]:
        git(path, "checkout", "-q", "--ignore-other-worktrees", "main")
        moved = "main"
    else:
        git(path, *switch)
        moved = "sneaky"
    before = gitrepo.resolve(moved)
    (path / "README.md").write_text("task change\n", encoding="utf-8")
    with pytest.raises(GitError, match="is on refs/heads/"):
        gitrepo.commit(path, ["README.md"], "task", AUTHOR)
    assert gitrepo.resolve(moved) == before


def test_commit_still_works_from_other_spellings_of_the_worktree(
    gitrepo: GitRepo,
) -> None:
    branch = task_branch(REQ, "T15")
    path = gitrepo.add_worktree("repo-T15", branch, "main")
    spellings = [str(path) + os.sep, str(path) + os.sep + ".", os.path.realpath(path)]
    for number, spelled in enumerate(spellings):
        (path / f"s{number}.txt").write_text(f"{number}\n", encoding="utf-8")
        sha = gitrepo.commit(spelled, [f"s{number}.txt"], f"via {spelled}", AUTHOR)
        assert gitrepo.resolve(branch) == sha
    gitrepo.remove_worktree(str(path) + os.sep)
    assert not path.exists()


# ----- AD-437: no repo-wide prune -----


def _users_moved_worktree(
    repo: Path, tmp_path: Path, git: Callable[..., str]
) -> tuple[Path, Path]:
    """A user's linked worktree with staged work, whose folder they then renamed.
    Returns (the old folder, its admin dir)."""
    users = tmp_path / "users feature"
    git(repo, "worktree", "add", "-q", "-b", "feature", str(users))
    (users / "staged.txt").write_text("staged\n", encoding="utf-8")
    git(users, "add", "staged.txt")
    admin = _admin_dir(users, git)
    users.rename(tmp_path / "users feature, renamed")
    return users, admin


def test_remove_keeps_a_users_moved_worktree_and_warns(
    gitrepo: GitRepo,
    repo: Path,
    tmp_path: Path,
    git: Callable[..., str],
    caplog: pytest.LogCaptureFixture,
) -> None:
    users, admin = _users_moved_worktree(repo, tmp_path, git)
    caplog.set_level("WARNING", logger="ultron.git.repo")
    gitrepo.remove_worktree(
        gitrepo.add_worktree("repo-T30", task_branch(REQ, "T30"), "main")
    )
    assert admin.is_dir(), "ultron deleted the user's moved worktree's admin dir"
    assert str(users) in caplog.text and "git worktree repair" in caplog.text
    moved = tmp_path / "users feature, renamed"
    git(moved, "worktree", "repair")
    assert git(moved, "status", "--porcelain").strip() == "A  staged.txt"


def test_failed_add_keeps_a_users_moved_worktree(
    gitrepo: GitRepo,
    repo: Path,
    tmp_path: Path,
    git: Callable[..., str],
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    _users, admin = _users_moved_worktree(repo, tmp_path, git)
    monkeypatch.setattr(repo_mod, "_write_marker", _disk_full)
    with pytest.raises(OSError, match="disk full"):
        gitrepo.add_worktree("repo-T31", task_branch(REQ, "T31"), "main")
    assert admin.is_dir()


def test_drop_stale_worktrees_drops_only_ultrons(
    gitrepo: GitRepo, repo: Path, tmp_path: Path, git: Callable[..., str]
) -> None:
    users, users_admin = _users_moved_worktree(repo, tmp_path, git)
    gone = gitrepo.add_worktree("repo-T32", task_branch(REQ, "T32"), "main")
    gone_admin = _admin_dir(gone, git)
    shutil.rmtree(gone)  # ultron's folder deleted by hand or by a crash
    live = gitrepo.add_worktree("repo-T33", task_branch(REQ, "T33"), "main")
    assert gitrepo.drop_stale_worktrees() == [users]
    assert not gone_admin.exists()
    assert users_admin.is_dir()
    listed = [p.name for p, _b in gitrepo.worktrees()]
    assert "repo-T32" not in listed and live.name in listed


def test_drop_stale_worktrees_keeps_a_locked_entry(
    gitrepo: GitRepo, git: Callable[..., str]
) -> None:
    gone = gitrepo.add_worktree("repo-T34", task_branch(REQ, "T34"), "main")
    admin = _admin_dir(gone, git)
    (admin / "locked").write_text("on a USB drive\n", encoding="utf-8")
    shutil.rmtree(gone)
    gitrepo.drop_stale_worktrees()
    assert admin.is_dir()


def test_failed_add_with_its_folder_gone_leaves_no_registration(
    gitrepo: GitRepo, work_folder: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """The checkout's folder vanishes before the marker is written, so
    `worktree remove` can't run; the admin dir ultron just made must still go."""

    def vanish(admin: Path, branch: str) -> None:
        shutil.rmtree(work_folder / "repo-T35")
        raise OSError("disk full")

    monkeypatch.setattr(repo_mod, "_write_marker", vanish)
    with pytest.raises(OSError, match="disk full"):
        gitrepo.add_worktree("repo-T35", task_branch(REQ, "T35"), "main")
    assert len(gitrepo.worktrees()) == 1
    assert not gitrepo.branch_exists(task_branch(REQ, "T35"))
