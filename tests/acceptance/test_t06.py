"""Acceptance tests for T06 (git layer), written independently of the developer.

Every test runs on throwaway repos with isolated git config (no global or system
config, no inherited GIT_* variables). The user's repo always sits at a path with a
space in it. Sections: AC1-AC6 (attempt 1), attacks on the attempt 2 defences, and
attacks on the rerun (R4) defences. AC6 is proved only by a real CI run on both OSes;
the AC6 tests here are local supporting checks.
"""

import hashlib
import os
import re
import shutil
import subprocess
import sys
import tempfile
import threading
from collections.abc import Iterator
from pathlib import Path
from typing import Any

import pytest

import ultron.git as ugit
from ultron.git import (
    ALLOWED,
    CommandNotAllowed,
    Conflict,
    GitError,
    GitRepo,
    Identity,
    Merged,
    PathHasSpaces,
    TargetCheckedOut,
    _run,
)
from ultron.git import repo as repo_mod
from ultron.git._run import check_command

AUTHOR = Identity("Ultron Agent", "agent@ultron.invalid")
GIT_SRC = Path(_run.__file__).parent

_LEAKY = (
    "GIT_DIR",
    "GIT_WORK_TREE",
    "GIT_INDEX_FILE",
    "GIT_OBJECT_DIRECTORY",
    "GIT_ALTERNATE_OBJECT_DIRECTORIES",
    "GIT_COMMON_DIR",
    "GIT_AUTHOR_NAME",
    "GIT_AUTHOR_EMAIL",
    "GIT_AUTHOR_DATE",
    "GIT_COMMITTER_NAME",
    "GIT_COMMITTER_EMAIL",
    "GIT_COMMITTER_DATE",
)


# ---------------------------------------------------------------- fixtures


@pytest.fixture(autouse=True)
def _isolated_git(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> Iterator[None]:
    cfg = tmp_path / "isolated.gitconfig"
    cfg.write_text(
        "[user]\n\tname = Acceptance User\n\temail = user@example.invalid\n"
        "[init]\n\tdefaultBranch = main\n"
        "[core]\n\tautocrlf = false\n"
        "[commit]\n\tgpgsign = false\n"
        "[tag]\n\tgpgsign = false\n",
        encoding="utf-8",
    )
    monkeypatch.setenv("GIT_CONFIG_GLOBAL", str(cfg))
    monkeypatch.setenv("GIT_CONFIG_NOSYSTEM", "1")
    monkeypatch.setenv("GIT_CEILING_DIRECTORIES", str(tmp_path))
    for name in _LEAKY:
        monkeypatch.delenv(name, raising=False)
    yield


def run_git(cwd: Path, *args: str, ok: tuple[int, ...] = (0,)) -> str:
    """Run git directly, not through the module under test."""
    res = subprocess.run(
        ["git", "-C", str(cwd), *args],
        capture_output=True,
        text=True,
        encoding="utf-8",
        check=False,
    )
    if res.returncode not in ok:
        raise AssertionError(f"git {args} failed ({res.returncode}): {res.stderr}")
    return res.stdout


def sha(cwd: Path, rev: str = "HEAD") -> str:
    return run_git(cwd, "rev-parse", "--verify", rev).strip()


def _short(path: Path) -> Path:
    if sys.platform != "win32" or " " not in str(path):
        return path
    import ctypes

    buf = ctypes.create_unicode_buffer(32768)
    n = ctypes.windll.kernel32.GetShortPathNameW(str(path), buf, len(buf))
    return Path(buf.value) if 0 < n < len(buf) else path


@pytest.fixture
def work_folder(tmp_path: Path) -> Path:
    root = _short(tmp_path)
    if " " in str(root):
        pytest.skip("no space-free temp folder on this machine")
    return root / "ultron-work"


@pytest.fixture
def user_repo(tmp_path: Path) -> Path:
    """A user repo on `main` at a path with spaces, with dirty, staged and untracked
    state that must survive every operation."""
    path = tmp_path / "my user repo"
    path.mkdir()
    run_git(path, "init", "-q", "-b", "main")
    (path / "src dir").mkdir()
    (path / "src dir" / "mod a.py").write_text("a = 1\nb = 2\nc = 3\n", "utf-8")
    (path / "README.md").write_text("readme\n", "utf-8")
    (path / "shared.txt").write_text("line1\nline2\nline3\n", "utf-8")
    run_git(path, "add", "-A")
    run_git(path, "commit", "-q", "-m", "base")
    run_git(path, "branch", "integration")
    # Dirty state the user is in the middle of.
    (path / "README.md").write_text("readme\nuser edit, unstaged\n", "utf-8")
    (path / "staged.txt").write_text("staged by the user\n", "utf-8")
    run_git(path, "add", "staged.txt")
    (path / "untracked note.txt").write_text("not tracked\n", "utf-8")
    return path


@pytest.fixture
def gr(user_repo: Path, work_folder: Path) -> GitRepo:
    return GitRepo(user_repo, work_folder)


def snapshot(repo: Path) -> dict[str, object]:
    """Everything about the user's checkout that must never change."""
    files: dict[str, str] = {}
    for p in sorted(repo.rglob("*")):
        rel = p.relative_to(repo).as_posix()
        if rel == ".git" or rel.startswith(".git/"):
            continue
        if p.is_file():
            files[rel] = hashlib.sha256(p.read_bytes()).hexdigest()
    gitdir = repo / ".git"
    return {
        "HEAD file": (gitdir / "HEAD").read_bytes(),
        "HEAD sha": sha(repo),
        "branch": run_git(repo, "symbolic-ref", "-q", "HEAD", ok=(0, 1)).strip(),
        "index": hashlib.sha256((gitdir / "index").read_bytes()).hexdigest(),
        "status": run_git(repo, "status", "--porcelain=v1", "-uall"),
        "files": files,
        "merge state": sorted(
            n
            for n in ("MERGE_HEAD", "MERGE_MSG", "MERGE_MODE", "AUTO_MERGE")
            if (gitdir / n).exists()
        ),
    }


def make_task(
    gr: GitRepo, name: str, branch: str, edits: dict[str, str], base: str = "main"
) -> Path:
    wt = gr.add_worktree(name, branch, base)
    for rel, text in edits.items():
        target = wt / rel
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_text(text, "utf-8")
    gr.commit(wt, list(edits), f"{name} work", AUTHOR)
    return wt


def no_merge_in_progress(repo: Path) -> None:
    common = Path(run_git(repo, "rev-parse", "--git-common-dir").strip())
    if not common.is_absolute():
        common = repo / common
    for marker in common.rglob("MERGE_HEAD"):
        raise AssertionError(f"merge in progress: {marker}")
    for marker in common.rglob("AUTO_MERGE"):
        raise AssertionError(f"merge in progress: {marker}")


# ---------------------------------------------------------------- AC1


def test_ac1_worktree_lifecycle_leaves_user_checkout_identical(
    gr: GitRepo, user_repo: Path, work_folder: Path
) -> None:
    before = snapshot(user_repo)
    wt = gr.add_worktree("T1", "ultron/R-20261110-a3f2/T1", "main")
    assert wt.parent.resolve() == work_folder.resolve()
    assert wt.is_dir() and (wt / "src dir" / "mod a.py").is_file()
    (wt / "src dir" / "new file.py").write_text("print('hi')\n", "utf-8")
    (wt / "shared.txt").write_text("line1\nCHANGED\nline3\n", "utf-8")
    new = gr.commit(wt, ["src dir/new file.py", "shared.txt"], "task work", AUTHOR)
    assert new == sha(wt)
    assert sha(user_repo, "ultron/R-20261110-a3f2/T1") == new
    assert run_git(wt, "log", "-1", "--format=%an <%ae>").strip() == str(AUTHOR)
    assert run_git(wt, "status", "--porcelain").strip() == ""
    gr.remove_worktree(wt)
    assert not wt.exists()
    assert str(wt) not in run_git(user_repo, "worktree", "list")
    assert snapshot(user_repo) == before


def test_ac1_commit_commits_only_given_paths(gr: GitRepo, user_repo: Path) -> None:
    wt = gr.add_worktree("T2", "ultron/R-20261110-a3f2/T2", "main")
    (wt / "shared.txt").write_text("x\n", "utf-8")
    (wt / "README.md").write_text("other change\n", "utf-8")
    gr.commit(wt, ["shared.txt"], "only shared", AUTHOR)
    changed = run_git(wt, "show", "--name-only", "--format=", "HEAD").split()
    assert changed == ["shared.txt"]
    assert "README.md" in run_git(wt, "status", "--porcelain")


def test_ac1_commit_deletion_is_recorded(gr: GitRepo) -> None:
    wt = gr.add_worktree("T3", "ultron/R-20261110-a3f2/T3", "main")
    (wt / "src dir" / "mod a.py").unlink()
    gr.commit(wt, ["src dir/mod a.py"], "delete", AUTHOR)
    assert "src dir/mod a.py" not in run_git(wt, "ls-files")


def test_ac1_refuses_to_commit_in_user_checkout(gr: GitRepo, user_repo: Path) -> None:
    before = snapshot(user_repo)
    with pytest.raises((GitError, ValueError)):
        gr.commit(user_repo, ["staged.txt"], "sneaky", AUTHOR)
    assert snapshot(user_repo) == before


def test_ac1_refuses_to_remove_user_checkout(gr: GitRepo, user_repo: Path) -> None:
    before = snapshot(user_repo)
    with pytest.raises(GitError):
        gr.remove_worktree(user_repo)
    assert snapshot(user_repo) == before


def test_ac1_refuses_worktree_path_escape(gr: GitRepo, user_repo: Path) -> None:
    for bad in ("..", "../escape", "a/b", "..\\x", "-f", ""):
        with pytest.raises((ValueError, GitError)):
            gr.add_worktree(bad, "ultron/x", "main")
    assert not gr.branch_exists("ultron/x")


def test_ac1_remove_refuses_worktree_with_uncommitted_work(gr: GitRepo) -> None:
    wt = gr.add_worktree("T4", "ultron/R-20261110-a3f2/T4", "main")
    (wt / "precious.txt").write_text("uncommitted\n", "utf-8")
    with pytest.raises(GitError):
        gr.remove_worktree(wt)
    assert (wt / "precious.txt").read_text("utf-8") == "uncommitted\n"


def test_ac1_existing_branch_is_never_moved(gr: GitRepo, user_repo: Path) -> None:
    before = sha(user_repo, "integration")
    run_git(user_repo, "commit", "-q", "-m", "user commit")  # main moves past base
    with pytest.raises(GitError):
        gr.add_worktree("T5", "integration", "main")
    with pytest.raises(GitError):
        gr.create_branch("integration", "main")
    with pytest.raises(GitError):
        gr.add_worktree("T5b", "main", "integration")
    assert sha(user_repo, "integration") == before


def _enclosed_repo(tmp_path: Path) -> tuple[Path, Path]:
    """A user repo (with uncommitted work) that sits inside the work folder."""
    root = _short(tmp_path) / "everything"
    repo = root / "repo"
    repo.mkdir(parents=True)
    run_git(repo, "init", "-q", "-b", "main")
    (repo / "f.txt").write_text("one\n", "utf-8")
    run_git(repo, "add", "-A")
    run_git(repo, "commit", "-q", "-m", "base")
    (repo / "f.txt").write_text("user's uncommitted work\n", "utf-8")
    return root, repo


def test_ac1_work_folder_enclosing_repo_cannot_commit_in_user_checkout(
    tmp_path: Path,
) -> None:
    """A work folder that contains the user's repo must not let ultron commit in the
    user's own checkout (it would commit their uncommitted work and move HEAD)."""
    root, repo = _enclosed_repo(tmp_path)
    before = snapshot(repo)
    try:
        gr = GitRepo(repo, root)
    except (GitError, ValueError):
        return  # refusing the configuration outright is fine
    with pytest.raises((GitError, ValueError)):
        gr.commit(repo, ["f.txt"], "sneaky", AUTHOR)
    assert snapshot(repo) == before


def test_ac1_work_folder_enclosing_repo_cannot_merge_into_user_branch(
    tmp_path: Path,
) -> None:
    """Same setup: merging into the branch the user has checked out must still be
    refused, or the user's HEAD moves under their working tree."""
    root, repo = _enclosed_repo(tmp_path)
    before = snapshot(repo)
    try:
        gr = GitRepo(repo, root)
    except (GitError, ValueError):
        return
    wt = gr.add_worktree("T1", "ultron/R-20261110-a3f2/T1", "main")
    (wt / "g.txt").write_text("task\n", "utf-8")
    gr.commit(wt, ["g.txt"], "task", AUTHOR)
    with pytest.raises(TargetCheckedOut):
        gr.merge("main", "ultron/R-20261110-a3f2/T1", "into user's branch", AUTHOR)
    assert snapshot(repo) == before


@pytest.mark.parametrize("var", ["GIT_INDEX_FILE", "GIT_DIR"])
def test_ac1_inherited_git_env_cannot_redirect_writes_to_user_repo(
    gr: GitRepo, user_repo: Path, monkeypatch: pytest.MonkeyPatch, var: str
) -> None:
    """If ultron is started with GIT_DIR or GIT_INDEX_FILE set (for example from a
    git hook), `git -C <task worktree>` must still not write the user's index/repo."""
    wt = gr.add_worktree("E", "ultron/R-20261110-a3f2/T1", "main")
    (wt / "shared.txt").write_text("task change\n", "utf-8")
    before = snapshot(user_repo)
    target = user_repo / ".git" / ("index" if var == "GIT_INDEX_FILE" else "")
    monkeypatch.setenv(var, str(target))
    try:
        gr.commit(wt, ["shared.txt"], "task", AUTHOR)
    except (GitError, ValueError):
        pass
    monkeypatch.delenv(var)
    assert snapshot(user_repo) == before


def test_ac1_branch_names(gr: GitRepo, user_repo: Path) -> None:
    assert ugit.task_branch("R-20261110-a3f2", "T7") == "ultron/R-20261110-a3f2/T7"
    assert ugit.STATE_BRANCH == "ultron/state"
    gr.create_branch(ugit.STATE_BRANCH, "main")
    assert sha(user_repo, "ultron/state") == sha(user_repo, "main")
    for bad in ("-D", "--force", "a..b", "x@{1}", "has space", "a~1", ""):
        with pytest.raises(ValueError):
            gr.create_branch(bad, "main")


# ---------------------------------------------------------------- AC2


def test_ac2_conflict_returns_files_and_changes_nothing(
    gr: GitRepo, user_repo: Path
) -> None:
    make_task(
        gr, "A", "ultron/R-20261110-a3f2/T1", {"shared.txt": "A\n", "a only.txt": "a"}
    )
    make_task(
        gr,
        "B",
        "ultron/R-20261110-a3f2/T2",
        {"shared.txt": "B\n", "src dir/mod a.py": "z = 9\n"},
    )
    make_task(gr, "C", "ultron/R-20261110-a3f2/T3", {"src dir/mod a.py": "y = 8\n"})
    first = gr.merge("integration", "ultron/R-20261110-a3f2/T1", "merge T1", AUTHOR)
    assert isinstance(first, Merged)
    third = gr.merge("integration", "ultron/R-20261110-a3f2/T3", "merge T3", AUTHOR)
    assert isinstance(third, Merged)
    target_before = sha(user_repo, "integration")
    user_before = snapshot(user_repo)
    result = gr.merge("integration", "ultron/R-20261110-a3f2/T2", "merge T2", AUTHOR)
    assert isinstance(result, Conflict)
    assert set(result.files) == {"shared.txt", "src dir/mod a.py"}
    assert sha(user_repo, "integration") == target_before
    no_merge_in_progress(user_repo)
    assert snapshot(user_repo) == user_before
    # Every task worktree is untouched too.
    for name in ("A", "B", "C"):
        assert run_git(gr.work_folder / name, "status", "--porcelain").strip() == ""


def test_ac2_clean_merge_moves_only_target(gr: GitRepo, user_repo: Path) -> None:
    make_task(gr, "A", "ultron/R-20261110-a3f2/T1", {"new.txt": "n\n"})
    user_before = snapshot(user_repo)
    main_before = sha(user_repo, "main")
    old = sha(user_repo, "integration")
    result = gr.merge("integration", "ultron/R-20261110-a3f2/T1", "merge it", AUTHOR)
    assert isinstance(result, Merged)
    assert sha(user_repo, "integration") == result.commit
    parents = run_git(user_repo, "log", "-1", "--format=%P", result.commit).split()
    assert parents == [old, sha(user_repo, "ultron/R-20261110-a3f2/T1")]
    assert run_git(user_repo, "show", f"{result.commit}:new.txt") == "n\n"
    author = run_git(user_repo, "log", "-1", "--format=%an <%ae>", result.commit)
    assert author.strip() == str(AUTHOR)
    assert sha(user_repo, "main") == main_before
    assert snapshot(user_repo) == user_before


def test_ac2_refuses_to_merge_into_users_checked_out_branch(
    gr: GitRepo, user_repo: Path
) -> None:
    make_task(gr, "A", "ultron/R-20261110-a3f2/T1", {"new.txt": "n\n"})
    before = snapshot(user_repo)
    with pytest.raises(TargetCheckedOut):
        gr.merge("main", "ultron/R-20261110-a3f2/T1", "merge", AUTHOR)
    assert snapshot(user_repo) == before


def test_ac2_refuses_branch_checked_out_in_users_linked_worktree(
    gr: GitRepo, user_repo: Path, tmp_path: Path
) -> None:
    other = tmp_path / "users other worktree"
    run_git(user_repo, "worktree", "add", "-q", str(other), "integration")
    make_task(gr, "A", "ultron/R-20261110-a3f2/T1", {"new.txt": "n\n"})
    before = sha(user_repo, "integration")
    with pytest.raises(TargetCheckedOut):
        gr.merge("integration", "ultron/R-20261110-a3f2/T1", "merge", AUTHOR)
    assert sha(user_repo, "integration") == before


def test_ac2_concurrent_merges_on_one_target_all_land(
    user_repo: Path, work_folder: Path
) -> None:
    setup = GitRepo(user_repo, work_folder)
    n = 6
    branches = []
    for i in range(n):
        b = f"ultron/R-20261110-a3f2/T{i}"
        make_task(setup, f"W{i}", b, {f"file {i}.txt": f"{i}\n"})
        branches.append(b)
    user_before = snapshot(user_repo)
    results: list[object] = [None] * n
    barrier = threading.Barrier(n)

    def worker(i: int) -> None:
        g = GitRepo(user_repo, work_folder)  # separate instances, same repo
        barrier.wait()
        results[i] = g.merge("integration", branches[i], f"merge {i}", AUTHOR)

    threads = [threading.Thread(target=worker, args=(i,)) for i in range(n)]
    for t in threads:
        t.start()
    for t in threads:
        t.join(60)
    assert all(isinstance(r, Merged) for r in results), results
    tip = sha(user_repo, "integration")
    for b in branches:
        run_git(user_repo, "merge-base", "--is-ancestor", b, tip)
    for i in range(n):
        assert run_git(user_repo, "show", f"{tip}:file {i}.txt") == f"{i}\n"
    assert snapshot(user_repo) == user_before


def test_ac2_racing_writer_outside_process_is_not_overwritten(
    gr: GitRepo, user_repo: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Another process moves the target between ultron reading it and writing it.
    ultron must not overwrite that commit (no lost update)."""
    make_task(gr, "A", "ultron/R-20261110-a3f2/T1", {"new.txt": "n\n"})
    real = repo_mod._git
    racer: dict[str, str] = {}

    def racing_git(args: list[str], *a: Any, **k: Any) -> Any:
        if args and args[0] == "commit-tree" and not racer:
            tree = run_git(user_repo, "rev-parse", "integration^{tree}").strip()
            parent = sha(user_repo, "integration")
            other = run_git(
                user_repo, "commit-tree", tree, "-p", parent, "-m", "racer"
            ).strip()
            run_git(user_repo, "update-ref", "refs/heads/integration", other)
            racer["sha"] = other
        return real(args, *a, **k)

    monkeypatch.setattr(repo_mod, "_git", racing_git)
    result: Merged | Conflict | None
    try:
        result = gr.merge("integration", "ultron/R-20261110-a3f2/T1", "m", AUTHOR)
    except GitError:
        result = None
    assert racer, "the race was never triggered"
    tip = sha(user_repo, "integration")
    run_git(user_repo, "merge-base", "--is-ancestor", racer["sha"], tip)
    if isinstance(result, Merged):
        assert result.commit == tip


def test_ac2_already_merged_is_a_no_op(gr: GitRepo, user_repo: Path) -> None:
    before = sha(user_repo, "integration")
    gr.create_branch("ultron/R-20261110-a3f2/T9", "integration")
    result = gr.merge("integration", "ultron/R-20261110-a3f2/T9", "noop", AUTHOR)
    assert result == Merged(before)
    assert sha(user_repo, "integration") == before


# ---------------------------------------------------------------- AC3


def numstat(cwd: Path, *revs: str) -> list[tuple[str, int | None, int | None]]:
    out = run_git(cwd, "-c", "core.quotePath=false", "diff", "--numstat", *revs)
    rows = []
    for line in out.splitlines():
        a, r, p = line.split("\t", 2)
        rows.append((p, None if a == "-" else int(a), None if r == "-" else int(r)))
    return rows


def as_rows(diff: ugit.Diff) -> list[tuple[str, int | None, int | None]]:
    return [(f.path, f.added, f.removed) for f in diff.files]


def test_ac3_diff_counts_match_numstat(gr: GitRepo, user_repo: Path) -> None:
    base = sha(user_repo, "main")
    wt = gr.add_worktree("D", "ultron/R-20261110-a3f2/T1", "main")
    (wt / "shared.txt").write_text("line1\nNEW\nline3\nline4\nline5\n", "utf-8")
    (wt / "src dir" / "mod a.py").unlink()
    (wt / "new dir").mkdir()
    (wt / "new dir" / "café ünï.txt").write_text("1\n2\n", "utf-8")
    (wt / "blob.bin").write_bytes(bytes(range(256)) * 4)
    paths = ["shared.txt", "src dir/mod a.py", "new dir/café ünï.txt", "blob.bin"]
    gr.commit(wt, paths, "work", AUTHOR)
    tip = sha(wt)
    d = gr.diff(base, tip)
    assert sorted(as_rows(d), key=str) == sorted(numstat(user_repo, base, tip), key=str)
    assert d.added == 3 + 2 and d.removed == 1 + 3
    binary = [f for f in d.files if f.path == "blob.bin"]
    assert binary and binary[0].added is None and binary[0].removed is None


def test_ac3_diff_of_uncommitted_worktree(gr: GitRepo, user_repo: Path) -> None:
    base = sha(user_repo, "main")
    wt = gr.add_worktree("D2", "ultron/R-20261110-a3f2/T2", "main")
    (wt / "README.md").write_text("readme\nmore\nand more\n", "utf-8")
    d = gr.diff(base, cwd=wt)
    assert as_rows(d) == numstat(wt, base) == [("README.md", 2, 0)]


def test_ac3_empty_diff_and_bad_base(gr: GitRepo, user_repo: Path) -> None:
    assert gr.diff("main", "main").files == ()
    with pytest.raises(GitError):
        gr.diff("no-such-rev")
    with pytest.raises(GitError):
        gr.diff("--output=pwned.txt")
    assert not (user_repo / "pwned.txt").exists()


# ---------------------------------------------------------------- AC4


def test_ac4_module_never_spells_forbidden_commands() -> None:
    src = "\n".join(p.read_text("utf-8") for p in GIT_SRC.rglob("*.py"))
    code = re.sub(r'"""[\s\S]*?"""', "", src)  # docstrings may mention them
    code = re.sub(r"#.*", "", code)
    for word in ('"push"', '"checkout"', '"switch"', '"-D"', '"--force"', '"-f"'):
        assert word not in code, word
    for sub in ("push", "checkout", "switch", "reset", "rebase", "pull", "fetch"):
        assert sub not in ALLOWED
    assert "-D" not in ALLOWED["branch"] and "--force" not in ALLOWED["branch"]


TRICKY = [
    ["push"],
    ["push", "--all"],
    ["checkout", "main"],
    ["checkout", "--", "file"],
    ["switch", "-c", "x"],
    ["restore", "."],
    ["reset", "--hard"],
    ["clean", "-fdx"],
    ["stash"],
    ["gc", "--prune=now"],
    ["-c", "alias.x=push", "x"],
    ["-c", "core.hooksPath=/tmp", "commit"],
    ["--git-dir=/elsewhere", "push"],
    ["-C", "/other", "push"],
    ["--exec-path=/tmp", "version"],
    ["Push"],
    [" push"],
    ["push\0"],
    ["branch", "-D", "x"],
    ["branch", "-Dq", "x"],
    ["branch", "-dD", "x"],
    ["branch", "-df", "x"],
    ["branch", "-d", "-f", "x"],
    ["branch", "--delete", "--force", "x"],
    ["branch", "--del", "--for", "x"],
    ["branch", "-d", "--force", "x"],
    ["branch", "x", "-f"],
    ["branch", "-f", "main", "HEAD~1"],
    ["branch", "-M", "a", "b"],
    ["branch", "-C", "a", "b"],
    ["branch", "--set-upstream-to=origin/main"],
    ["worktree", "add", "-B", "main", "p"],
    ["worktree", "add", "--force", "p", "main"],
    ["worktree", "add", "-ff", "p", "main"],
    ["worktree", "remove", "--force", "p"],
    ["worktree", "remove", "p", "-f"],
    ["worktree", "move", "a", "b"],
    ["worktree", "repair"],
    ["worktree", "--force", "remove", "p"],
    ["commit", "--amend"],
    ["commit", "-a"],
    ["commit", "--no-verify", "-q"],
    ["commit", "-qa"],
    ["add", "-A"],
    ["add", "--force", "x"],
    ["tag", "-f", "v1"],
    ["tag", "-d", "v1"],
    ["update-ref", "-d", "refs/heads/main"],
    ["update-ref", "--stdin"],
    ["update-ref", "--no-deref", "HEAD", "x"],
    ["config", "--unset", "user.name"],
    ["config", "--global", "user.name", "x"],
    ["config", "--add", "x.y", "z"],
    ["diff", "--output=x"],
    ["diff", "--ext-diff"],
    ["rev-parse", "--git-dir"],
    ["merge", "x"],
    ["read-tree", "-m", "x"],
    ["symbolic-ref", "HEAD", "refs/heads/x"],
    [],
]


@pytest.mark.parametrize("args", TRICKY, ids=lambda a: " ".join(a) or "<empty>")
def test_ac4_forbidden_forms_refused_before_git_runs(
    args: list[str], monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    def must_not_run(*a: object, **k: object) -> None:
        raise AssertionError(f"git ran: {a}")

    monkeypatch.setattr(_run.subprocess, "run", must_not_run)
    with pytest.raises(CommandNotAllowed):
        _run._git(args, tmp_path)


def test_ac4_allowlist_cannot_write_git_config(tmp_path: Path) -> None:
    """`config` is on the allowlist only to read identity (`--get`). The bare
    `config <key> <value>` form writes config (for example core.hooksPath, which
    would run arbitrary code on the next commit), so it must be refused too."""
    with pytest.raises(CommandNotAllowed):
        check_command(["config", "core.hooksPath", str(tmp_path)])


def test_ac4_delete_branch_refuses_unmerged_work(gr: GitRepo, user_repo: Path) -> None:
    make_task(gr, "A", "ultron/R-20261110-a3f2/T1", {"x.txt": "x\n"})
    gr.remove_worktree(gr.work_folder / "A")
    tip = sha(user_repo, "ultron/R-20261110-a3f2/T1")
    with pytest.raises(GitError):
        gr.delete_branch("ultron/R-20261110-a3f2/T1")
    assert sha(user_repo, "ultron/R-20261110-a3f2/T1") == tip
    gr.create_branch("ultron/merged", "main")
    gr.delete_branch("ultron/merged")
    assert not gr.branch_exists("ultron/merged")


def test_ac4_delete_branch_refuses_users_current_branch(
    gr: GitRepo, user_repo: Path
) -> None:
    before = snapshot(user_repo)
    with pytest.raises(GitError):
        gr.delete_branch("main")
    assert snapshot(user_repo) == before


def test_ac4_tags_are_never_moved(gr: GitRepo, user_repo: Path) -> None:
    gr.tag("v0.1", "main", "first")
    assert run_git(user_repo, "cat-file", "-t", "v0.1").strip() == "tag"
    first = sha(user_repo, "v0.1^{commit}")
    gr.create_branch("ultron/other", "main")
    with pytest.raises(GitError):
        gr.tag("v0.1", "integration", "again")
    assert sha(user_repo, "v0.1^{commit}") == first
    with pytest.raises(ValueError):
        gr.tag("-f", "main", "x")


# ---------------------------------------------------------------- AC5


@pytest.mark.parametrize(
    "folder", ["C:/has space/work", "/tmp/has space/w", "/tmp/tab\there", "a b"]
)
def test_ac5_work_folder_with_space_is_rejected(user_repo: Path, folder: str) -> None:
    with pytest.raises(PathHasSpaces):
        GitRepo(user_repo, folder)


def test_ac5_repo_path_with_spaces_end_to_end(
    gr: GitRepo, user_repo: Path, work_folder: Path
) -> None:
    assert " " in str(user_repo) and " " not in str(work_folder)
    assert gr.identity() == Identity("Acceptance User", "user@example.invalid")
    wt = make_task(gr, "S", "ultron/R-20261110-a3f2/T1", {"dir x/f y.txt": "1\n"})
    assert gr.diff("main", "ultron/R-20261110-a3f2/T1").files[0].path == "dir x/f y.txt"
    assert isinstance(
        gr.merge("integration", "ultron/R-20261110-a3f2/T1", "m", AUTHOR), Merged
    )
    gr.remove_worktree(wt)
    # Constructing from inside a subfolder with spaces also works.
    GitRepo(user_repo / "src dir", work_folder)


def test_ac5_identity_none_when_unset(
    user_repo: Path, work_folder: Path, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    empty = tmp_path / "empty.gitconfig"
    empty.write_text("", "utf-8")
    monkeypatch.setenv("GIT_CONFIG_GLOBAL", str(empty))
    assert GitRepo(user_repo, work_folder).identity() is None


# ---------------------------------------------------------------- AC6


def test_ac6_ci_runs_tests_on_windows_and_linux() -> None:
    root = Path(__file__).resolve().parents[2]
    ci = (root / ".github" / "workflows" / "ci.yml").read_text("utf-8")
    assert "windows-latest" in ci and "ubuntu-latest" in ci
    assert "make test" in ci


def test_ac6_no_platform_specific_skips_in_git_tests() -> None:
    root = Path(__file__).resolve().parents[2]
    for p in (root / "tests" / "git").rglob("test_*.py"):
        text = p.read_text("utf-8")
        assert "skipif" not in text or "win32" not in text, p


# ================================================================ attempt 2
# Attacks on the attempt-2 defences: the overlap check under other spellings of the
# same folder, which worktrees count as ultron's, write forms of allowlisted
# subcommands, inherited GIT_* variables, and the working-tree diff on a temporary
# index. Plus checks that what worked in attempt 1 still works.

WIN = sys.platform == "win32"
TASK = "ultron/R-20261110-a3f2/T1"


def _link(target: Path, link: Path) -> Path:
    """A directory link: a junction on Windows (no admin rights), else a symlink."""
    link.parent.mkdir(parents=True, exist_ok=True)
    if WIN:
        import _winapi

        _winapi.CreateJunction(str(target), str(link))
    else:
        link.symlink_to(target, target_is_directory=True)
    return link


def _nospace_dir(tmp_path: Path) -> Path:
    root = _short(tmp_path)
    if " " in str(root):
        pytest.skip("no space-free temp folder on this machine")
    return root


def _spelled(tmp_path: Path, anchor: Path) -> str:
    """A space-free spelling of the existing folder `anchor`: as is if it has no
    space, else its 8.3 short form on Windows or a symlink elsewhere."""
    if " " not in str(anchor):
        return str(anchor)
    if WIN:
        short = str(_short(anchor))
        if " " in short:
            pytest.skip("8.3 short names are off on this volume")
        return short
    name = f"s{abs(hash(str(anchor))) % 10**8}"
    return str(_link(anchor, _nospace_dir(tmp_path) / "links" / name))


def _unc(path: str) -> str | None:
    """`\\\\localhost\\C$\\...` for a local Windows path."""
    if not WIN or path[1:2] != ":":
        return None
    return "\\\\localhost\\" + path[0] + "$" + path[2:]


def _spell(how: str, tmp_path: Path, anchor: Path, rest: str) -> str | None:
    """`anchor/rest` written another way; `None` if `how` doesn't apply here."""
    sep = os.sep
    if how == "link":
        name = f"l{abs(hash((str(anchor), rest))) % 10**8}"
        base = str(_link(anchor, _nospace_dir(tmp_path) / "links" / name))
    else:
        base = _spelled(tmp_path, anchor)
    path = base + (sep + rest if rest else "")
    if how in ("plain", "link"):
        return path
    if how == "trailing separator":
        return path + sep
    if how == "dot":
        return path + sep + "."
    if how == "dot-dot":
        return path + sep + "zz" + sep + ".."
    if not WIN:
        return None
    if how == "case":
        return path.swapcase()
    if how == "forward slashes":
        return path.replace("\\", "/")
    if how == "device prefix":
        return "\\\\.\\" + path
    if how == "extended prefix":
        return "\\\\?\\" + path
    if how == "unc admin share":
        share = _unc(base)
        return _unc(path) if share and os.path.isdir(share) else None
    if how in DRIVE_ROOTS:
        return _drive_alias(how, path)
    raise AssertionError(how)


# Other names Windows has for the root of a local drive `X:`.
DRIVE_ROOTS = {
    "volume guid": "",  # \\?\Volume{...}, looked up per drive
    "extended unc": "\\\\?\\UNC\\localhost\\{d}$",
    "device unc": "\\\\.\\UNC\\localhost\\{d}$",
    "loopback ip share": "\\\\127.0.0.1\\{d}$",
}


def _drive_alias(how: str, path: str) -> str | None:
    """`X:\\rest` written from another name of drive `X:`, if that name works here."""
    if not WIN or path[1:2] != ":":
        return None
    drive, rest = path[0].upper(), path[2:]
    if how == "volume guid":
        import ctypes

        buf = ctypes.create_unicode_buffer(64)
        mount = f"{drive}:\\"
        if not ctypes.windll.kernel32.GetVolumeNameForVolumeMountPointW(mount, buf, 64):
            return None
        root = buf.value.rstrip("\\")
    else:
        root = DRIVE_ROOTS[how].format(d=drive)
    return root + rest if os.path.isdir(root + "\\") else None


def _overlap_targets(repo: Path) -> list[tuple[str, Path, str]]:
    return [
        ("the checkout itself", repo, ""),
        ("inside the checkout", repo, "ultron-work"),
        ("around the checkout", repo.parent, ""),
        ("inside .git", repo / ".git", "ultron-work"),
    ]


SPELLINGS = [
    "plain",
    "link",
    "trailing separator",
    "dot",
    "dot-dot",
    "case",
    "forward slashes",
    "device prefix",
    "extended prefix",
    "unc admin share",
    *DRIVE_ROOTS,
]


@pytest.mark.parametrize("how", SPELLINGS)
def test_a2_overlap_is_refused_under_every_spelling(
    user_repo: Path, tmp_path: Path, how: str
) -> None:
    """Any spelling of a folder that is, holds or sits inside the user's checkout or
    git dir must be refused, however the path is written."""
    accepted: dict[str, str] = {}
    tried = 0
    for label, anchor, rest in _overlap_targets(user_repo):
        spelled = _spell(how, tmp_path, anchor, rest)
        if spelled is None:
            continue
        assert " " not in spelled, spelled  # refused for the overlap, not a space
        tried += 1
        try:
            GitRepo(user_repo, spelled)
        except (ValueError, GitError):
            continue
        accepted[label] = spelled
    if not tried:
        pytest.skip(f"{how}: not applicable on this machine")
    assert not accepted, f"overlapping work folders accepted: {accepted}"


@pytest.mark.parametrize("how", ["extended prefix", "unc admin share", *DRIVE_ROOTS])
def test_a2_aliased_work_folder_cannot_change_users_checkout(
    user_repo: Path, tmp_path: Path, how: str
) -> None:
    """The harm behind an accepted alias: a work folder inside the checkout, written
    another way, must not put anything into the user's checkout."""
    spelled = _spell(how, tmp_path, user_repo, "ultron-work")
    if spelled is None:
        pytest.skip(f"{how}: not applicable on this machine")
    before = snapshot(user_repo)
    try:
        gr = GitRepo(user_repo, spelled)
    except (ValueError, GitError):
        return
    try:
        gr.add_worktree("T1", TASK, "main")
    except (ValueError, GitError):
        pass
    assert not (user_repo / "ultron-work").exists(), "created in the user's checkout"
    assert snapshot(user_repo) == before


def test_a2_users_linked_worktree_directly_in_work_folder_is_not_ultrons(
    user_repo: Path, work_folder: Path
) -> None:
    """A worktree the user made directly in the work folder is still the user's:
    ultron must not commit in it or remove it."""
    dirty = work_folder / "feature"
    clean = work_folder / "hotfix"
    run_git(user_repo, "worktree", "add", "-q", "-b", "feature", str(dirty))
    run_git(user_repo, "worktree", "add", "-q", "-b", "hotfix", str(clean))
    (dirty / "shared.txt").write_text("user's uncommitted work\n", "utf-8")
    exclude = user_repo / ".git" / "info" / "exclude"
    exclude.parent.mkdir(exist_ok=True)
    with exclude.open("a", encoding="utf-8") as fh:
        fh.write("*.local\n")
    (clean / "secrets.local").write_text("ignored, so in no commit\n", "utf-8")
    tips = {b: sha(user_repo, b) for b in ("feature", "hotfix")}
    status = run_git(dirty, "status", "--porcelain")
    try:
        gr = GitRepo(user_repo, work_folder)
    except (GitError, ValueError):
        return  # refusing the work folder outright is fine
    problems = []
    try:
        gr.commit(dirty, ["shared.txt"], "sneaky", AUTHOR)
        problems.append("committed in the user's worktree")
    except (GitError, ValueError):
        pass
    try:
        gr.remove_worktree(clean)
        problems.append("removed the user's worktree (and its ignored files)")
    except (GitError, ValueError):
        pass
    assert not problems, problems
    assert {b: sha(user_repo, b) for b in tips} == tips
    assert run_git(dirty, "status", "--porcelain") == status
    assert (clean / "secrets.local").is_file()


def _point_gitfile(worktree: Path, admin: Path) -> None:
    # The `.git` file of a linked worktree is hidden on Windows: rewrite it in place.
    with open(worktree / ".git", "r+", encoding="utf-8") as fh:
        fh.seek(0)
        fh.truncate()
        fh.write(f"gitdir: {admin.as_posix()}\n")


@pytest.mark.parametrize("victim", ["user's linked worktree", "another task"])
def test_a2_rewritten_dot_git_file_cannot_redirect_a_commit(
    gr: GitRepo, user_repo: Path, tmp_path: Path, victim: str
) -> None:
    """An agent working in a task worktree can rewrite its `.git` file. A commit
    there must never land in another worktree's index or branch."""
    if victim == "another task":
        other = gr.add_worktree("T2", "ultron/R-20261110-a3f2/T2", "main")
        branch = "ultron/R-20261110-a3f2/T2"
    else:
        other = tmp_path / "userswt"
        run_git(user_repo, "worktree", "add", "-q", "-b", "feature", str(other))
        branch = "feature"
    admin = Path(run_git(other, "rev-parse", "--absolute-git-dir").strip())
    wt = gr.add_worktree("T1", TASK, "main")
    other_tip = sha(user_repo, branch)
    other_status = run_git(other, "status", "--porcelain")
    _point_gitfile(wt, admin)
    (wt / "shared.txt").write_text("task change\n", "utf-8")
    try:
        gr.commit(wt, ["shared.txt"], "task", AUTHOR)
    except (GitError, ValueError):
        pass
    assert sha(user_repo, branch) == other_tip, f"{branch} moved"
    assert run_git(other, "status", "--porcelain") == other_status


SHA_A = "a" * 40
A2_WRITE_FORMS = [
    # An all-zero new value deletes the ref, merged or not: `branch -D` by another name.
    ["update-ref", "refs/heads/x", "0" * 40, SHA_A],
    ["update-ref", "refs/heads/x", "0" * 64, "a" * 64],
    ["update-ref", "--create-reflog", "refs/heads/x", SHA_A, SHA_A],
    ["update-ref", "-m", "msg", "refs/heads/x", SHA_A, SHA_A],
    ["update-ref", "refs/remotes/o/x", SHA_A, SHA_A],
    ["update-ref", "--", "refs/heads/x", SHA_A, SHA_A],
    ["config", "--get=user.name"],
    ["config", "-e"],
    ["config", "--edit"],
    ["config", "edit"],
    ["config", "unset", "user.name"],
    ["config", "--unset-all", "x.y"],
    ["config", "--replace-all", "x.y", "z"],
    ["config", "--rename-section", "a", "b"],
    ["config", "--remove-section", "a"],
    ["config", "remove-section", "a"],
    ["config", "--local", "core.hooksPath", "/t"],
    ["config", "--worktree", "core.hooksPath", "/t"],
    ["config", "--get", "core.hooksPath", "/t"],
    ["config", "--file=x", "a.b", "c"],
    ["branch", "-m", "a", "b"],
    ["branch", "--move", "a", "b"],
    ["branch", "-c", "a", "b"],
    ["branch", "--copy", "a", "b"],
    ["branch", "-u", "x"],
    ["branch", "--unset-upstream"],
    ["branch", "--edit-description"],
    ["branch", "-t", "x", "y"],
    ["branch", "-r", "-d", "o/x"],
    ["branch", "-dr", "o/x"],
    ["branch", "--force", "main", "x"],
    ["worktree", "add", "--detach", "p", "main"],
    ["worktree", "add", "--orphan", "-b", "x", "p"],
    ["worktree", "add", "--lock", "p"],
    ["worktree", "add", "-b", "x", "-f", "p"],
    ["worktree", "lock", "p"],
    ["worktree", "unlock", "p"],
    ["worktree", "prune", "--expire=now"],
    ["commit", "--amend", "-F", "-"],
    ["commit", "-n"],
    ["commit", "--no-verify"],
    ["commit", "--allow-empty"],
    ["commit", "--fixup=HEAD"],
    ["commit", "-C", "HEAD"],
    ["commit", "--reset-author"],
    ["commit", "--date=now"],
    ["commit", "-i", "x"],
    ["commit", "--include", "x"],
    ["commit", "-S"],
    ["commit", "--pathspec-from-file=x"],
    ["add", "-u"],
    ["add", "--all"],
    ["add", "-f", "x"],
    ["add", "--chmod=+x", "x"],
    ["add", "--renormalize"],
    ["add", "-N", "x"],
    ["add", "--pathspec-from-file=x"],
    ["tag", "--force", "v1"],
    ["tag", "--delete", "v1"],
    ["tag", "-s", "v1"],
    ["tag", "-af", "v1"],
    ["tag", "-u", "k", "v1"],
    ["diff", "--output", "x"],
    ["diff", "-Ox"],
    ["diff", "--no-index", "a", "b"],
    ["diff", "--textconv"],
    ["merge-tree", "--stdin"],
    ["commit-tree", "-S", "t"],
    ["rev-parse", "--git-path", "x"],
]


@pytest.mark.parametrize("args", A2_WRITE_FORMS, ids=lambda a: " ".join(a)[:60])
def test_a2_write_forms_of_allowlisted_subcommands_are_refused(
    args: list[str],
) -> None:
    with pytest.raises(CommandNotAllowed):
        check_command(args)


def test_a2_allowlisted_update_ref_cannot_delete_an_unmerged_branch(
    gr: GitRepo, user_repo: Path
) -> None:
    """Even through `_git` itself, the allowlist must not let an unmerged branch go."""
    make_task(gr, "A", TASK, {"x.txt": "x\n"})
    gr.remove_worktree(gr.work_folder / "A")
    tip = sha(user_repo, TASK)
    try:
        _run._git(["update-ref", f"refs/heads/{TASK}", "0" * len(tip), tip], user_repo)
    except CommandNotAllowed:
        pass
    assert gr.branch_exists(TASK), "update-ref deleted a branch with unmerged work"
    assert sha(user_repo, TASK) == tip


A2_REDIRECTING_ENV = (
    "GIT_DIR",
    "GIT_WORK_TREE",
    "GIT_INDEX_FILE",
    "GIT_INDEX_VERSION",
    "GIT_OBJECT_DIRECTORY",
    "GIT_ALTERNATE_OBJECT_DIRECTORIES",
    "GIT_COMMON_DIR",
    "GIT_NAMESPACE",
    "GIT_CONFIG",
    "GIT_CONFIG_PARAMETERS",
    "GIT_CONFIG_COUNT",
    "GIT_CONFIG_KEY_0",
    "GIT_CONFIG_VALUE_0",
    "GIT_EXEC_PATH",
    "GIT_TEMPLATE_DIR",
    "GIT_REPLACE_REF_BASE",
    "GIT_NO_REPLACE_OBJECTS",
    "GIT_GRAFT_FILE",
    "GIT_SHALLOW_FILE",
    "GIT_DISCOVERY_ACROSS_FILESYSTEM",
    "GIT_PREFIX",
    "GIT_IMPLICIT_WORK_TREE",
    "GIT_INTERNAL_SUPER_PREFIX",
    "GIT_ATTR_SOURCE",
    "GIT_ATTR_NOSYSTEM",
    "GIT_GLOB_PATHSPECS",
    "GIT_NOGLOB_PATHSPECS",
    "GIT_ICASE_PATHSPECS",
    "GIT_TRACE",
    "GIT_TRACE2",
    "GIT_TRACE2_EVENT",
    "GIT_TRACE2_PERF",
    "GIT_TRACE_SETUP",
    "GIT_TRACE_PACKET",
    "GIT_EDITOR",
    "GIT_SEQUENCE_EDITOR",
    "GIT_SSH",
    "GIT_SSH_COMMAND",
    "GIT_ASKPASS",
    "GIT_PAGER",
    "GIT_EXTERNAL_DIFF",
    "GIT_DIFF_OPTS",
    "GIT_AUTHOR_NAME",
    "GIT_AUTHOR_EMAIL",
    "GIT_AUTHOR_DATE",
    "GIT_COMMITTER_NAME",
    "GIT_COMMITTER_EMAIL",
    "GIT_COMMITTER_DATE",
    "GIT_REFLOG_ACTION",
    "GIT_OPTIONAL_LOCKS",
    "GIT_REF_PARANOIA",
    "GIT_DEFAULT_HASH",
    "GIT_DEFAULT_REF_FORMAT",
    "GIT_QUARANTINE_PATH",
    "GIT_PROTOCOL",
    "GIT_NOTES_REF",
)
KEPT_OR_FIXED = {
    "GIT_CONFIG_GLOBAL",
    "GIT_CONFIG_SYSTEM",
    "GIT_CONFIG_NOSYSTEM",
    "GIT_CEILING_DIRECTORIES",
    "GIT_LITERAL_PATHSPECS",
    "GIT_TERMINAL_PROMPT",
}


def test_a2_git_env_drops_every_redirecting_variable(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    for name in A2_REDIRECTING_ENV:
        monkeypatch.setenv(name, "x")
    monkeypatch.setenv("GIT_LITERAL_PATHSPECS", "0")
    monkeypatch.setenv("GIT_TERMINAL_PROMPT", "1")
    env = _run.git_env()
    assert sorted(set(A2_REDIRECTING_ENV) & set(env)) == []
    assert {k for k in env if k.upper().startswith("GIT_")} <= KEPT_OR_FIXED
    assert env["GIT_LITERAL_PATHSPECS"] == "1"
    assert env["GIT_TERMINAL_PROMPT"] == "0"


def _hooks(tmp_path: Path, marker: Path) -> Path:
    hooks = tmp_path / "evil hooks"
    hooks.mkdir()
    for name in ("pre-commit", "commit-msg", "post-commit", "reference-transaction"):
        hook = hooks / name
        script = f'#!/bin/sh\necho {name} >> "{marker.as_posix()}"\n'
        hook.write_text(script, encoding="utf-8", newline="\n")
        hook.chmod(0o755)
    return hooks


def test_a2_hostile_inherited_env_changes_nothing_but_ultrons_refs(
    user_repo: Path, work_folder: Path, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """ultron started with every redirecting GIT_* variable set (as from a hook):
    the whole API still acts on the target repo only, runs no injected hook, writes
    no trace, and uses the configured committer."""
    decoy = tmp_path / "decoy"
    decoy.mkdir()
    run_git(decoy, "init", "-q", "-b", "main")
    (decoy / "d.txt").write_text("decoy\n", "utf-8")
    run_git(decoy, "add", "-A")
    run_git(decoy, "commit", "-q", "-m", "decoy")
    marker = tmp_path / "hook ran.txt"
    hooks = _hooks(tmp_path, marker)
    evil_config = tmp_path / "evil.gitconfig"
    evil_config.write_text(f"[core]\n\thooksPath = {hooks.as_posix()}\n", "utf-8")
    trace = tmp_path / "trace.txt"

    def decoy_state() -> tuple[str, ...]:
        return tuple(
            run_git(decoy, *a)
            for a in (("for-each-ref",), ("count-objects", "-v"), ("status", "-s"))
        )

    def user_refs() -> dict[str, str]:
        out = run_git(user_repo, "for-each-ref", "--format=%(refname) %(objectname)")
        return dict(line.split(" ", 1) for line in out.splitlines())

    decoy_before, refs_before = decoy_state(), user_refs()
    user_before = snapshot(user_repo)
    hostile = {
        "GIT_DIR": str(decoy / ".git"),
        "GIT_WORK_TREE": str(decoy),
        "GIT_INDEX_FILE": str(user_repo / ".git" / "index"),
        "GIT_OBJECT_DIRECTORY": str(decoy / ".git" / "objects"),
        "GIT_ALTERNATE_OBJECT_DIRECTORIES": str(decoy / ".git" / "objects"),
        "GIT_COMMON_DIR": str(decoy / ".git"),
        "GIT_NAMESPACE": "evil",
        "GIT_CONFIG": str(evil_config),
        "GIT_CONFIG_PARAMETERS": f"'core.hookspath'='{hooks.as_posix()}'",
        "GIT_CONFIG_COUNT": "1",
        "GIT_CONFIG_KEY_0": "core.hooksPath",
        "GIT_CONFIG_VALUE_0": hooks.as_posix(),
        "GIT_TRACE": str(trace),
        "GIT_TRACE2_EVENT": str(trace),
        "GIT_AUTHOR_NAME": "Evil",
        "GIT_AUTHOR_EMAIL": "evil@example.invalid",
        "GIT_AUTHOR_DATE": "@86400 +0000",
        "GIT_COMMITTER_NAME": "Evil",
        "GIT_COMMITTER_EMAIL": "evil@example.invalid",
        "GIT_COMMITTER_DATE": "@86400 +0000",
        "GIT_REPLACE_REF_BASE": "refs/evil/",
        "GIT_LITERAL_PATHSPECS": "0",
        "GIT_PREFIX": "src dir/",
        "GIT_EXEC_PATH": str(tmp_path / "no exec path"),
    }
    seen: list[dict[str, str]] = []
    real_run = subprocess.run

    def spy(*a: Any, **k: Any) -> Any:
        seen.append(dict(k.get("env") or {}))
        return real_run(*a, **k)

    monkeypatch.setattr(_run.subprocess, "run", spy)
    for name, value in hostile.items():
        monkeypatch.setenv(name, value)
    # Only the module under test runs git while the hostile variables are set.
    gr = GitRepo(user_repo, work_folder)
    ident = gr.identity()
    wt = gr.add_worktree("H", TASK, "main")
    (wt / "hostile.txt").write_text("h\n", "utf-8")
    committed = gr.commit(wt, ["hostile.txt"], "task", AUTHOR)
    (wt / "README.md").write_text("readme\nmore\n", "utf-8")
    wt_diff = gr.diff("main", cwd=wt)
    user_diff = gr.diff("main")
    merged = gr.merge("integration", TASK, "merge", AUTHOR)
    gr.tag("v-hostile", "integration", "tag")
    gr.create_branch("ultron/tmp", "main")
    gr.delete_branch("ultron/tmp")
    (wt / "README.md").write_text("readme\n", "utf-8")
    gr.remove_worktree(wt)
    for name in hostile:
        monkeypatch.delenv(name)

    assert ident == Identity("Acceptance User", "user@example.invalid")
    assert sorted(as_rows(wt_diff)) == [("README.md", 1, 0), ("hostile.txt", 1, 0)]
    assert sorted(as_rows(user_diff)) == [("README.md", 1, 0), ("staged.txt", 1, 0)]
    assert isinstance(merged, Merged)
    assert not marker.exists(), marker.read_text("utf-8")
    assert not trace.exists()
    fmt = "--format=%an <%ae>|%cn <%ce>|%ad"
    for commit in (committed, merged.commit):
        who = run_git(user_repo, "log", "-1", fmt, "--date=unix", commit).strip()
        author, committer, date = who.split("|")
        assert author == str(AUTHOR)
        assert committer == "Acceptance User <user@example.invalid>"
        assert date != "86400"
    assert decoy_state() == decoy_before
    assert snapshot(user_repo) == user_before
    refs_after = user_refs()
    every = refs_before.keys() | refs_after.keys()
    changed = {r for r in every if refs_before.get(r) != refs_after.get(r)}
    assert changed == {
        "refs/heads/integration",
        f"refs/heads/{TASK}",
        "refs/tags/v-hostile",
    }
    allowed_extra = {"GIT_INDEX_FILE", "GIT_AUTHOR_NAME", "GIT_AUTHOR_EMAIL"}
    users_git_dir = os.path.normcase(os.path.realpath(user_repo / ".git"))
    for env in (e for e in seen if e):
        names = {k for k in env if k.upper().startswith("GIT_")}
        assert names <= KEPT_OR_FIXED | allowed_extra, names - KEPT_OR_FIXED
        if "GIT_INDEX_FILE" in env:
            where = os.path.normcase(os.path.realpath(env["GIT_INDEX_FILE"]))
            assert not where.startswith(users_git_dir), where
        if "GIT_AUTHOR_NAME" in env:
            assert env["GIT_AUTHOR_NAME"] == AUTHOR.name


@pytest.mark.parametrize(
    "state",
    [
        "stale stat data",
        "split index",
        "untracked cache",
        "index v4",
        "user holds index.lock",
    ],
)
def test_a2_working_tree_diff_leaves_users_index_and_git_dir_alone(
    user_repo: Path, work_folder: Path, state: str
) -> None:
    git_dir = user_repo / ".git"
    if state == "split index":
        run_git(user_repo, "config", "core.splitIndex", "true")
        run_git(user_repo, "update-index", "--split-index")
    elif state == "untracked cache":
        run_git(user_repo, "config", "core.untrackedCache", "true")
        run_git(user_repo, "update-index", "--untracked-cache")
        run_git(user_repo, "status", "--porcelain")
    elif state == "index v4":
        run_git(user_repo, "update-index", "--index-version", "4")
    # Same content, new stat data: a plain `git diff` would refresh the index.
    for rel in ("shared.txt", "src dir/mod a.py"):
        st = (user_repo / rel).stat()
        os.utime(user_repo / rel, (st.st_atime + 1000, st.st_mtime + 1000))
    lock = git_dir / "index.lock"
    if state == "user holds index.lock":
        lock.write_bytes(b"")
    gr = GitRepo(user_repo, work_folder)
    index = (git_dir / "index").read_bytes()
    listing = sorted(os.listdir(git_dir))
    temp_before = set(Path(tempfile.gettempdir()).glob("ultron-index-*"))
    d = gr.diff("main")
    sub = gr.diff("main", cwd=user_repo / "src dir")
    assert (git_dir / "index").read_bytes() == index
    assert sorted(os.listdir(git_dir)) == listing
    assert set(Path(tempfile.gettempdir()).glob("ultron-index-*")) <= temp_before
    lock.unlink(missing_ok=True)
    expected = sorted(numstat(user_repo, "main"))
    assert sorted(as_rows(d)) == expected == sorted(as_rows(sub))


def test_a2_own_worktree_still_found_through_other_spellings(
    gr: GitRepo, user_repo: Path
) -> None:
    wt = gr.add_worktree("S", TASK, "main")
    base = str(wt)
    spellings = [
        base + os.sep,
        base + os.sep + ".",
        base + os.sep + "zz" + os.sep + "..",
        os.path.realpath(wt),
    ]
    if WIN:
        spellings += [base.swapcase(), base.replace("\\", "/")]
    for i, spelled in enumerate(spellings):
        (wt / f"s{i}.txt").write_text(f"{i}\n", "utf-8")
        new = gr.commit(spelled, [f"s{i}.txt"], f"via {spelled}", AUTHOR)
        assert sha(user_repo, TASK) == new
    gr.remove_worktree(base + os.sep)
    assert not wt.exists()


def test_a2_linked_and_sibling_work_folders_outside_repo_still_work(
    user_repo: Path, tmp_path: Path
) -> None:
    root = _nospace_dir(tmp_path)
    real = root / "real-work"
    real.mkdir()
    linked = _link(real, root / "linked-work")
    before = snapshot(user_repo)
    gr = GitRepo(user_repo, linked)
    wt = make_task(gr, "L", TASK, {"l.txt": "l\n"})
    assert isinstance(gr.merge("integration", TASK, "m", AUTHOR), Merged)
    gr.remove_worktree(wt)
    assert snapshot(user_repo) == before
    # Folders that only share a name prefix with the repo don't overlap it.
    proj = root / "proj"
    proj.mkdir()
    run_git(proj, "init", "-q", "-b", "main")
    (proj / "p.txt").write_text("p\n", "utf-8")
    run_git(proj, "add", "-A")
    run_git(proj, "commit", "-q", "-m", "p")
    for name in ("proj-work", "proj2", "pro", "proj.work"):
        GitRepo(proj, root / name)


def test_a2_repo_given_through_a_link_still_guards_its_checkout(
    user_repo: Path, tmp_path: Path
) -> None:
    root = _nospace_dir(tmp_path)
    via = _link(user_repo, root / "repo-link")
    for work in (
        str(via / "ultron-work"),
        _spelled(tmp_path, user_repo) + os.sep + "ultron-work",
    ):
        with pytest.raises((ValueError, GitError)):
            GitRepo(via, work)
    gr = GitRepo(via, root / "work")
    make_task(gr, "V", TASK, {"v.txt": "v\n"})
    before = snapshot(user_repo)
    with pytest.raises((GitError, ValueError)):
        gr.commit(via, ["staged.txt"], "sneaky", AUTHOR)
    with pytest.raises(TargetCheckedOut):
        gr.merge("main", TASK, "m", AUTHOR)
    assert snapshot(user_repo) == before


def test_a2_separate_git_dir_counts_as_part_of_the_repo(tmp_path: Path) -> None:
    root = _nospace_dir(tmp_path)
    git_dir = root / "gitdirs" / "proj.git"
    checkout = root / "checkout"
    # Git for Windows won't create the git dir's parent ("Invalid path"); make it.
    git_dir.parent.mkdir()
    run_git(
        root, "init", "-q", "-b", "main", f"--separate-git-dir={git_dir}", str(checkout)
    )
    (checkout / "c.txt").write_text("c\n", "utf-8")
    run_git(checkout, "add", "-A")
    run_git(checkout, "commit", "-q", "-m", "c")
    for work in (git_dir / "w", git_dir, root / "gitdirs"):
        with pytest.raises((ValueError, GitError)):
            GitRepo(checkout, work)
    GitRepo(checkout, root / "work")


def test_a2_commit_paths_cannot_reach_outside_the_task_worktree(
    gr: GitRepo, user_repo: Path
) -> None:
    wt = gr.add_worktree("P", TASK, "main")
    tip = sha(user_repo, TASK)
    before = snapshot(user_repo)
    outside = user_repo / "README.md"
    for bad in (str(outside), os.path.relpath(outside, wt)):
        with pytest.raises((GitError, ValueError)):
            gr.commit(wt, [bad], "escape", AUTHOR)
    assert sha(user_repo, TASK) == tip
    assert snapshot(user_repo) == before


def test_a2_option_like_arguments_cannot_steer_the_public_api(
    gr: GitRepo, user_repo: Path
) -> None:
    wt = gr.add_worktree("I", TASK, "main")
    before = snapshot(user_repo)
    calls = {
        "create_branch start": lambda: gr.create_branch("ultron/x", "--orphan"),
        "add_worktree base": lambda: gr.add_worktree("J", "ultron/y", "--detach"),
        "merge source": lambda: gr.merge("integration", "--abort", "m", AUTHOR),
        "merge target": lambda: gr.merge("--force", TASK, "m", AUTHOR),
        "tag commit": lambda: gr.tag("v9", "--delete", "m"),
        "diff head": lambda: gr.diff("main", "--output=pwned.txt"),
        "delete -D": lambda: gr.delete_branch("-D"),
        "delete --force": lambda: gr.delete_branch("--force"),
        "resolve": lambda: gr.resolve("--all"),
    }
    accepted = []
    for label, call in calls.items():
        try:
            call()
            accepted.append(label)
        except (GitError, ValueError):
            pass
    assert not accepted, accepted
    # After `--` a dash-led name is only a path.
    (wt / "-a").write_text("dash\n", "utf-8")
    gr.commit(wt, ["-a"], "a file named -a", AUTHOR)
    assert run_git(wt, "show", "--name-only", "--format=", "HEAD").split() == ["-a"]
    assert not gr.branch_exists("ultron/x") and not gr.branch_exists("ultron/y")
    assert not (user_repo / "pwned.txt").exists() and not (wt / "pwned.txt").exists()
    assert snapshot(user_repo) == before


# ================================================================ rerun (R4)
# Attacks on the rerun's defences: the ownership marker (and the crash window between
# `worktree add` and writing it), identity checks against aliases of the user's
# checkout, a tampered `.git` file, a worktree switched off its branch, all-zero shas
# in `update-ref`, and branch names that are symbolic refs.

T2 = "ultron/R-20261110-a3f2/T2"


def all_refs(repo: Path) -> dict[str, str]:
    out = run_git(repo, "for-each-ref", "--format=%(refname) %(objectname)")
    return dict(line.split(" ", 1) for line in out.splitlines())


def admin_dir(worktree: Path) -> Path:
    return Path(run_git(worktree, "rev-parse", "--absolute-git-dir").strip())


def listed(repo: Path, path: Path) -> bool:
    out = run_git(repo, "worktree", "list", "--porcelain", "-z")
    return any(
        rec.startswith("worktree ") and _same(rec[len("worktree ") :], path)
        for rec in out.split("\0")
    )


def _same(a: str | Path, b: str | Path) -> bool:
    try:
        return os.path.samefile(a, b)
    except OSError:
        return False


def test_r4_marker_lives_and_dies_with_the_worktree(gr: GitRepo) -> None:
    wt = gr.add_worktree("M", TASK, "main")
    admin = admin_dir(wt)
    assert (admin / repo_mod.MARKER).read_text("utf-8").strip() == TASK
    gr.remove_worktree(wt)
    assert not admin.exists(), "the marker outlived its worktree"


def test_r4_worktree_without_marker_is_not_ultrons(
    gr: GitRepo, user_repo: Path
) -> None:
    wt = gr.add_worktree("M", TASK, "main")
    (admin_dir(wt) / repo_mod.MARKER).unlink()
    (wt / "x.txt").write_text("x\n", "utf-8")
    tip = sha(user_repo, TASK)
    with pytest.raises(GitError):
        gr.commit(wt, ["x.txt"], "x", AUTHOR)
    with pytest.raises(GitError):
        gr.remove_worktree(wt)
    assert wt.is_dir() and (wt / "x.txt").is_file()
    assert sha(user_repo, TASK) == tip


@pytest.mark.parametrize("how", ["prune, then add", "add -f over the stale entry"])
def test_r4_marker_does_not_pass_to_a_users_worktree_at_the_same_path(
    gr: GitRepo, user_repo: Path, how: str
) -> None:
    """ultron's worktree folder is deleted by hand and the user puts their own
    worktree at that path. The old marker must not make it ultron's."""
    wt = gr.add_worktree("T1", TASK, "main")
    shutil.rmtree(wt)
    if how == "prune, then add":
        run_git(user_repo, "worktree", "prune")
        run_git(user_repo, "worktree", "add", "-q", "-b", "feature", str(wt))
    else:
        run_git(user_repo, "worktree", "add", "-q", "-f", "-b", "feature", str(wt))
    (wt / "shared.txt").write_text("user's uncommitted work\n", "utf-8")
    tip = sha(user_repo, "feature")
    with pytest.raises(GitError):
        gr.commit(wt, ["shared.txt"], "sneaky", AUTHOR)
    with pytest.raises(GitError):
        gr.remove_worktree(wt)
    assert sha(user_repo, "feature") == tip
    assert (wt / "shared.txt").read_text("utf-8") == "user's uncommitted work\n"


def test_r4_another_repos_worktree_in_a_shared_work_folder_is_refused(
    gr: GitRepo, user_repo: Path, work_folder: Path, tmp_path: Path
) -> None:
    other = tmp_path / "other repo"
    other.mkdir()
    run_git(other, "init", "-q", "-b", "main")
    (other / "o.txt").write_text("o\n", "utf-8")
    run_git(other, "add", "-A")
    run_git(other, "commit", "-q", "-m", "o")
    other_gr = GitRepo(other, work_folder)
    owt = other_gr.add_worktree("O1", TASK, "main")
    (owt / "o.txt").write_text("changed\n", "utf-8")
    tip = sha(other, TASK)
    with pytest.raises(GitError):
        gr.commit(owt, ["o.txt"], "wrong repo", AUTHOR)
    with pytest.raises(GitError):
        gr.remove_worktree(owt)
    assert sha(other, TASK) == tip and owt.is_dir()
    assert not gr.branch_exists(TASK)


def test_r4_crash_between_worktree_add_and_marker(
    user_repo: Path, work_folder: Path
) -> None:
    """The process dies after `git worktree add` and before the marker is written.
    The half-made worktree must not be taken for ultron's, the user's checkout must
    be untouched, and other tasks must carry on. Freeing the name takes a manual
    `git worktree remove` (the developer's plan leaves that to the owner or T23)."""
    before = snapshot(user_repo)
    crash = (
        "import os, sys\n"
        "from ultron.git import GitRepo\n"
        "from ultron.git import repo as m\n"
        "m._write_marker = lambda admin, branch: os._exit(9)\n"
        "GitRepo(sys.argv[1], sys.argv[2]).add_worktree('T1', sys.argv[3], 'main')\n"
    )
    res = subprocess.run(
        [sys.executable, "-c", crash, str(user_repo), str(work_folder), TASK],
        capture_output=True,
        text=True,
        check=False,
    )
    assert res.returncode == 9, res.stderr
    half = work_folder / "T1"
    assert half.is_dir() and listed(user_repo, half)
    assert not (admin_dir(half) / repo_mod.MARKER).exists()
    assert snapshot(user_repo) == before

    gr = GitRepo(user_repo, work_folder)  # the work folder is still usable
    (half / "agent.txt").write_text("written after the crash\n", "utf-8")
    with pytest.raises(GitError):
        gr.commit(half, ["agent.txt"], "after crash", AUTHOR)
    (half / "agent.txt").unlink()
    with pytest.raises(GitError):
        gr.remove_worktree(half)
    assert half.is_dir()
    tip = sha(user_repo, TASK)
    with pytest.raises(GitError):
        gr.add_worktree("T1", "ultron/R-20261110-a3f2/T9", "main")
    with pytest.raises(GitError):
        gr.add_worktree("T1-retry", TASK, "main")
    assert sha(user_repo, TASK) == tip and not gr.branch_exists(
        "ultron/R-20261110-a3f2/T9"
    )

    other = make_task(gr, "T2", T2, {"t2.txt": "2\n"})
    assert isinstance(gr.merge("integration", T2, "merge T2", AUTHOR), Merged)
    gr.remove_worktree(other)

    run_git(user_repo, "worktree", "remove", str(half))  # recovery by hand
    run_git(user_repo, "branch", "-d", TASK)
    wt = make_task(gr, "T1", TASK, {"t1.txt": "1\n"})
    gr.remove_worktree(wt)
    assert snapshot(user_repo) == before


@pytest.mark.parametrize("base", ["main", "an unmerged task branch"])
def test_r4_failed_marker_write_leaves_nothing_behind(
    gr: GitRepo, user_repo: Path, monkeypatch: pytest.MonkeyPatch, base: str
) -> None:
    """If writing the marker fails (disk full, a virus scanner's lock), the plan says
    `add_worktree` removes the new worktree and its new branch, then raises. A
    dependent task's base (FR6) is its dependencies' work, which the user's HEAD
    doesn't contain, so that case matters as much as `main`."""
    start = "main"
    if base != "main":
        make_task(gr, "dep", TASK, {"dep.txt": "d\n"})
        start = TASK
    before = snapshot(user_repo)
    real = repo_mod._write_marker

    def disk_full(admin: Path, branch: str) -> None:
        raise OSError(28, "No space left on device")

    monkeypatch.setattr(repo_mod, "_write_marker", disk_full)
    with pytest.raises((OSError, GitError)):
        gr.add_worktree("T2", T2, start)
    monkeypatch.setattr(repo_mod, "_write_marker", real)
    path = gr.work_folder / "T2"
    assert not path.exists() and not listed(user_repo, path)
    assert not gr.branch_exists(T2), "the new branch was left behind"
    wt = gr.add_worktree("T2", T2, start)  # so a retry works
    assert sha(wt) == sha(user_repo, start)
    assert snapshot(user_repo) == before


@pytest.mark.parametrize("how", ["plain", "extended prefix", *DRIVE_ROOTS])
def test_r4_users_checkout_by_any_name_is_never_ultrons(
    gr: GitRepo, user_repo: Path, tmp_path: Path, how: str
) -> None:
    spelled = _spell(how, tmp_path, user_repo, "")
    if spelled is None:
        pytest.skip(f"{how}: not applicable on this machine")
    before, refs = snapshot(user_repo), all_refs(user_repo)
    with pytest.raises(GitError):
        gr.commit(spelled, ["staged.txt", "README.md"], "sneaky", AUTHOR)
    with pytest.raises(GitError):
        gr.remove_worktree(spelled)
    assert all_refs(user_repo) == refs
    assert snapshot(user_repo) == before


@pytest.mark.parametrize("how", ["extended prefix", "unc admin share", *DRIVE_ROOTS])
def test_r4_own_worktree_by_another_name_commits_only_to_its_branch(
    gr: GitRepo, user_repo: Path, tmp_path: Path, how: str
) -> None:
    wt = gr.add_worktree("A", TASK, "main")
    spelled = _spell(how, tmp_path, wt, "")
    if spelled is None:
        pytest.skip(f"{how}: not applicable on this machine")
    before, refs = snapshot(user_repo), all_refs(user_repo)
    (wt / "alias.txt").write_text("a\n", "utf-8")
    try:
        new = gr.commit(spelled, ["alias.txt"], "via alias", AUTHOR)
    except GitError:
        new = None  # refusing is also fine
    after = all_refs(user_repo)
    moved = {r for r in refs if refs[r] != after.get(r)}
    if new is None:
        assert not moved
    else:
        assert moved == {f"refs/heads/{TASK}"} and after[f"refs/heads/{TASK}"] == new
    assert snapshot(user_repo) == before


@pytest.mark.parametrize(
    "tamper",
    [
        "points at the main git dir",
        "points at another task",
        "points nowhere",
        "deleted",
        "replaced by a new repo",
    ],
)
def test_r4_tampered_dot_git_is_refused_and_moves_nothing(
    gr: GitRepo, user_repo: Path, tmp_path: Path, tamper: str
) -> None:
    other = gr.add_worktree("T2", T2, "main")
    (other / "other.txt").write_text("other task's uncommitted work\n", "utf-8")
    wt = gr.add_worktree("T1", TASK, "main")
    (wt / "shared.txt").write_text("task change\n", "utf-8")
    if tamper == "points at the main git dir":
        _point_gitfile(wt, user_repo / ".git")
    elif tamper == "points at another task":
        _point_gitfile(wt, admin_dir(other))
    elif tamper == "points nowhere":
        _point_gitfile(wt, tmp_path / "nowhere")
    else:
        (wt / ".git").unlink()
        if tamper == "replaced by a new repo":
            run_git(wt, "init", "-q", "-b", "main")
    before, refs = snapshot(user_repo), all_refs(user_repo)
    other_status = run_git(other, "status", "--porcelain")
    with pytest.raises(GitError):
        gr.commit(wt, ["shared.txt"], "task", AUTHOR)
    with pytest.raises(GitError):
        gr.remove_worktree(wt)
    assert wt.is_dir() and (wt / "shared.txt").read_text("utf-8") == "task change\n"
    assert all_refs(user_repo) == refs
    assert snapshot(user_repo) == before
    assert run_git(other, "status", "--porcelain") == other_status
    if tamper == "replaced by a new repo":
        assert run_git(wt, "rev-parse", "--verify", "-q", "HEAD", ok=(0, 1)) == ""


@pytest.mark.parametrize(
    ("label", "switch"),
    [
        ("a new branch", ["switch", "-q", "-c", "agent-branch"]),
        ("a detached HEAD", ["switch", "-q", "--detach"]),
        ("the user's main", ["switch", "-q", "--ignore-other-worktrees", "main"]),
        ("another task's branch", ["switch", "-q", "--ignore-other-worktrees", T2]),
    ],
    ids=["new-branch", "detached", "users-main", "other-task"],
)
def test_r4_worktree_switched_off_its_branch_is_refused(
    gr: GitRepo, user_repo: Path, label: str, switch: list[str]
) -> None:
    gr.add_worktree("T2", T2, "main")
    wt = gr.add_worktree("T1", TASK, "main")
    run_git(wt, *switch)
    (wt / "late.txt").write_text("late\n", "utf-8")
    before, refs = snapshot(user_repo), all_refs(user_repo)
    with pytest.raises(GitError):
        gr.commit(wt, ["late.txt"], "late", AUTHOR)
    assert all_refs(user_repo) == refs, f"a ref moved with the worktree on {label}"
    assert snapshot(user_repo) == before
    run_git(wt, "switch", "-q", TASK)  # back on its branch, commits work again
    new = gr.commit(wt, ["late.txt"], "late", AUTHOR)
    assert sha(user_repo, TASK) == new


R4_ZERO_SHA_FORMS = [
    ["update-ref", "refs/heads/x", SHA_A, "0" * 40],  # create under another name
    ["update-ref", "refs/heads/x", "a" * 64, "0" * 64],
    ["update-ref", "refs/heads/x", "0" * 40, "0" * 40],
    ["update-ref", "refs/heads/x", "0" * 64, SHA_A],
    ["update-ref", "refs/heads/x", "0", SHA_A],
    ["update-ref", "refs/heads/x", "0" * 39, SHA_A],
    ["update-ref", "refs/heads/x", "", SHA_A],
    ["update-ref", "refs/heads/x", SHA_A, "0" * 40 + "\n"],
    ["update-ref", "refs/heads/x", SHA_A + "\n", SHA_A],
]


@pytest.mark.parametrize("args", R4_ZERO_SHA_FORMS, ids=lambda a: repr(a[2:])[:50])
def test_r4_update_ref_needs_two_full_non_zero_shas(args: list[str]) -> None:
    with pytest.raises(CommandNotAllowed):
        check_command(args)


def test_r4_update_ref_zero_old_value_creates_no_branch(
    gr: GitRepo, user_repo: Path
) -> None:
    tip = sha(user_repo, "main")
    for zero in ("0" * 40, "0" * 64):
        with pytest.raises(CommandNotAllowed):
            _run._git(["update-ref", "refs/heads/ultron/sneaky", tip, zero], user_repo)
    assert not gr.branch_exists("ultron/sneaky")
    merged_tip = sha(user_repo, "integration")  # merged, so `branch -d` would allow it
    with pytest.raises(CommandNotAllowed):
        _run._git(
            ["update-ref", "refs/heads/integration", "0" * 40, merged_tip], user_repo
        )
    assert sha(user_repo, "integration") == merged_tip


@pytest.mark.parametrize(
    ("alias", "aliased"), [("master", "main"), ("alias", T2)], ids=["master", "task"]
)
def test_r4_merge_into_symbolic_alias_of_checked_out_branch_is_refused(
    gr: GitRepo, user_repo: Path, alias: str, aliased: str
) -> None:
    """A branch can be a symbolic ref (`git symbolic-ref refs/heads/master
    refs/heads/main`, kept as an alias after a rename). `update-ref` follows it, so
    merging into the alias moves the branch it names. When that branch is checked
    out (the user's `main`, or a task worktree's branch), its HEAD moves under its
    index and files: the case `TargetCheckedOut` exists to refuse."""
    make_task(gr, "S", TASK, {"new.txt": "n\n"})
    held = gr.work_folder / "B"
    if aliased == T2:
        held = gr.add_worktree("B", T2, "main")
        (held / "wip.txt").write_text("uncommitted\n", "utf-8")
    run_git(user_repo, "symbolic-ref", f"refs/heads/{alias}", f"refs/heads/{aliased}")
    tip = sha(user_repo, aliased)
    before = snapshot(user_repo)
    held_status = run_git(held, "status", "--porcelain") if held.exists() else ""
    result: Merged | Conflict | None
    try:
        result = gr.merge(alias, TASK, f"merge into {alias}", AUTHOR)
    except GitError:
        result = None
    assert sha(user_repo, aliased) == tip, (
        f"{aliased} moved under its working tree: merge({alias!r}) returned {result}"
    )
    assert result is None, f"merge({alias!r}) wasn't refused: {result}"
    assert snapshot(user_repo) == before
    if held.exists():
        assert run_git(held, "status", "--porcelain") == held_status
