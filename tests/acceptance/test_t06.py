"""Acceptance tests for T06 (git layer), written independently of the developer.

Every test runs on throwaway repos with isolated git config (no global or system
config, no inherited GIT_* variables). The user's repo always sits at a path with a
space in it.
"""

import hashlib
import re
import subprocess
import sys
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
