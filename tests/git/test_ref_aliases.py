"""A branch ultron writes is never one a worktree is using, under any of its names.

Git resolves a branch name further than its spelling. A symbolic ref (`master` kept
as an alias of `main` after a rename) is followed, chains and dangling ones included.
On a case-insensitive file system (Windows; macOS by default) loose refs are files, so
`refs/heads/MAIN` *is* `refs/heads/main`, and a new loose `MAIN` hides a packed `main`.
A branch being rebased or bisected is in use though HEAD is detached. Every write
(merge, delete, create, tag) must refuse all of these and move nothing. Each test
holds on every OS: where git itself wouldn't alias the names, ultron still refuses.
"""

import subprocess
from collections.abc import Callable
from pathlib import Path

import pytest

from ultron.git import (
    GitError,
    GitRepo,
    Identity,
    Merged,
    TargetCheckedOut,
    task_branch,
)

AUTHOR = Identity("ultron merge", "merge@example.com")
REQ = "R-20261110-a3f2"


def _refs(repo: Path, git: Callable[..., str]) -> dict[str, str]:
    """Every ref (symbolic ones by their own name) and the commit it ends at."""
    out = git(repo, "for-each-ref", "--format=%(refname) %(symref) %(objectname)")
    return {line.split(" ", 1)[0]: line for line in out.splitlines()}


def _task(gitrepo: GitRepo, name: str, task: str, files: dict[str, str]) -> str:
    """A task branch off `main` with one commit, its worktree removed again."""
    branch = task_branch(REQ, task)
    path = gitrepo.add_worktree(name, branch, "main")
    for rel, text in files.items():
        (path / rel).write_text(text, encoding="utf-8")
    gitrepo.commit(path, list(files), f"{task} change", AUTHOR)
    gitrepo.remove_worktree(path)
    return branch


def _stopping(cwd: Path, *args: str) -> None:
    """Run git where it stops part-way on purpose (a rebase whose exec fails)."""
    subprocess.run(["git", "-C", str(cwd), *args], capture_output=True, check=False)


def _commit(repo: Path, git: Callable[..., str], name: str) -> None:
    (repo / f"{name}.txt").write_text(f"{name}\n", encoding="utf-8")
    git(repo, "add", f"{name}.txt")
    git(repo, "commit", "-q", "-m", name)


# ----- symbolic refs -----


@pytest.mark.parametrize("chain", [["master"], ["older", "master"]])
def test_merge_into_an_alias_of_the_users_branch_is_refused(
    gitrepo: GitRepo, repo: Path, git: Callable[..., str], chain: list[str]
) -> None:
    """`master` -> `main` (and `older` -> `master` -> `main`): `update-ref` would
    follow the alias and move `main` under the user's files."""
    source = _task(gitrepo, "w-a", "T1", {"a.txt": "a\n"})
    points_at = "refs/heads/main"
    for alias in reversed(chain):
        git(repo, "symbolic-ref", f"refs/heads/{alias}", points_at)
        points_at = f"refs/heads/{alias}"
    refs = _refs(repo, git)
    with pytest.raises(TargetCheckedOut):
        gitrepo.merge(chain[0], source, "merge", AUTHOR)
    assert _refs(repo, git) == refs
    assert not (repo / "a.txt").exists()
    gitrepo.create_branch("integration", "main")  # other merges still work
    assert isinstance(gitrepo.merge("integration", source, "merge", AUTHOR), Merged)


def test_merge_into_an_alias_of_a_task_branch_is_refused(
    gitrepo: GitRepo, repo: Path, git: Callable[..., str]
) -> None:
    source = _task(gitrepo, "w-a", "T1", {"a.txt": "a\n"})
    held_branch = task_branch(REQ, "T2")
    held = gitrepo.add_worktree("w-held", held_branch, "main")
    (held / "wip.txt").write_text("uncommitted\n", encoding="utf-8")
    git(repo, "symbolic-ref", "refs/heads/alias", f"refs/heads/{held_branch}")
    refs = _refs(repo, git)
    with pytest.raises(TargetCheckedOut):
        gitrepo.merge("alias", source, "merge", AUTHOR)
    assert _refs(repo, git) == refs
    assert git(held, "status", "--porcelain") == "?? wip.txt\n"


def test_merge_into_a_symbolic_branch_nothing_uses_is_refused(
    gitrepo: GitRepo, repo: Path, git: Callable[..., str]
) -> None:
    """ultron writes branches only by their own name, never through an alias."""
    source = _task(gitrepo, "w-a", "T1", {"a.txt": "a\n"})
    gitrepo.create_branch("integration", "main")
    git(repo, "symbolic-ref", "refs/heads/alias", "refs/heads/integration")
    refs = _refs(repo, git)
    with pytest.raises(GitError, match="symbolic ref"):
        gitrepo.merge("alias", source, "merge", AUTHOR)
    assert _refs(repo, git) == refs


def test_a_symbolic_branch_is_not_deleted(
    gitrepo: GitRepo, repo: Path, git: Callable[..., str]
) -> None:
    """`branch -d` deletes an alias without any merged check; ultron refuses it."""
    git(repo, "symbolic-ref", "refs/heads/master", "refs/heads/main")
    refs = _refs(repo, git)
    with pytest.raises(GitError):
        gitrepo.delete_branch("master")
    assert _refs(repo, git) == refs


@pytest.mark.parametrize("how", ["create_branch", "add_worktree"])
def test_no_branch_is_created_through_a_dangling_alias(
    gitrepo: GitRepo, repo: Path, work_folder: Path, git: Callable[..., str], how: str
) -> None:
    """`git branch alias <sha>` follows a dangling `alias` and creates what it names."""
    git(repo, "symbolic-ref", "refs/heads/alias", "refs/heads/not-yet")
    with pytest.raises(GitError, match="symbolic ref"):
        if how == "create_branch":
            gitrepo.create_branch("alias", "main")
        else:
            gitrepo.add_worktree("w-x", "alias", "main")
    assert git(repo, "for-each-ref", "refs/heads/not-yet") == ""
    assert not (work_folder / "w-x").exists()


# ----- names that differ only in case -----


def test_merge_into_another_spelling_of_the_users_branch_is_refused(
    gitrepo: GitRepo, repo: Path, git: Callable[..., str]
) -> None:
    """On Windows `update-ref refs/heads/MAIN` moves the checked-out `main`."""
    source = _task(gitrepo, "w-a", "T1", {"a.txt": "a\n"})
    refs = _refs(repo, git)
    with pytest.raises(TargetCheckedOut):
        gitrepo.merge("MAIN", source, "merge", AUTHOR)
    assert _refs(repo, git) == refs


def test_the_users_branch_is_not_deleted_by_another_spelling(
    gitrepo: GitRepo, repo: Path, git: Callable[..., str]
) -> None:
    """On Windows `git branch -d MAIN` deletes the checked-out `main`."""
    refs = _refs(repo, git)
    with pytest.raises(TargetCheckedOut):
        gitrepo.delete_branch("MAIN")
    assert _refs(repo, git) == refs


def test_a_branch_is_not_deleted_by_another_spelling(
    gitrepo: GitRepo, repo: Path, git: Callable[..., str]
) -> None:
    gitrepo.create_branch("done", "main~1")
    refs = _refs(repo, git)
    with pytest.raises(GitError, match="only in case"):
        gitrepo.delete_branch("DONE")
    assert _refs(repo, git) == refs


@pytest.mark.parametrize("how", ["create_branch", "add_worktree"])
@pytest.mark.parametrize("packed", ["integration", "main"])
def test_new_branch_spelled_like_a_packed_branch_is_refused(
    gitrepo: GitRepo,
    repo: Path,
    work_folder: Path,
    git: Callable[..., str],
    how: str,
    packed: str,
) -> None:
    """With `main` packed, a loose `MAIN` replaces it on Windows: the user's branch
    would move. `git branch` doesn't see the clash (packed names match exactly)."""
    if packed == "integration":
        gitrepo.create_branch("integration", "main~1")
    git(repo, "pack-refs", "--all")
    refs = _refs(repo, git)
    with pytest.raises(GitError):
        if how == "create_branch":
            gitrepo.create_branch(packed.upper(), "main~1")
        else:
            gitrepo.add_worktree("w-x", packed.upper(), "main~1")
    assert _refs(repo, git) == refs
    assert not (work_folder / "w-x").exists()


def test_tag_spelled_like_a_packed_tag_is_refused(
    gitrepo: GitRepo, repo: Path, git: Callable[..., str]
) -> None:
    """A loose `V1` would replace a packed `v1` on Windows: the tag would move."""
    gitrepo.tag("v1", "main~1", "first")
    git(repo, "pack-refs", "--all")
    refs = _refs(repo, git)
    with pytest.raises(GitError):
        gitrepo.tag("V1", "main", "second")
    assert _refs(repo, git) == refs


# ----- branches in use with HEAD detached, or not born yet -----


def test_merge_into_a_branch_being_rebased_is_refused(
    gitrepo: GitRepo, repo: Path, git: Callable[..., str]
) -> None:
    """The rebase ends by rewriting `main`, which would drop a merge made meanwhile."""
    source = _task(gitrepo, "w-a", "T1", {"a.txt": "a\n"})
    _stopping(repo, "rebase", "--exec", "exit 1", "HEAD~1")
    head_name = repo / ".git" / "rebase-merge" / "head-name"
    assert head_name.read_text(encoding="utf-8").strip() == "refs/heads/main"
    refs = _refs(repo, git)
    with pytest.raises(TargetCheckedOut):
        gitrepo.merge("main", source, "merge", AUTHOR)
    assert _refs(repo, git) == refs


def test_merge_into_a_branch_a_rebase_will_update_is_refused(
    gitrepo: GitRepo, repo: Path, git: Callable[..., str]
) -> None:
    """`rebase --update-refs` rewrites the other branches in its range when it ends."""
    source = _task(gitrepo, "w-a", "T1", {"a.txt": "a\n"})
    gitrepo.create_branch("stacked", "main")
    _commit(repo, git, "c3")
    _stopping(repo, "rebase", "--update-refs", "--exec", "exit 1", "HEAD~2")
    update_refs = repo / ".git" / "rebase-merge" / "update-refs"
    assert "refs/heads/stacked" in update_refs.read_text(encoding="utf-8")
    refs = _refs(repo, git)
    with pytest.raises(TargetCheckedOut):
        gitrepo.merge("stacked", source, "merge", AUTHOR)
    assert _refs(repo, git) == refs


def test_merge_into_a_branch_being_bisected_is_refused(
    gitrepo: GitRepo, repo: Path, git: Callable[..., str]
) -> None:
    source = _task(gitrepo, "w-a", "T1", {"a.txt": "a\n"})
    _commit(repo, git, "c3")
    _commit(repo, git, "c4")
    git(repo, "bisect", "start", "HEAD", "HEAD~3")  # checks out a midpoint
    assert not (repo / ".git" / "HEAD").read_text(encoding="utf-8").startswith("ref:")
    refs = _refs(repo, git)
    with pytest.raises(TargetCheckedOut):
        gitrepo.merge("main", source, "merge", AUTHOR)
    assert _refs(repo, git) == refs


def test_a_branch_unborn_in_a_worktree_is_not_created(
    gitrepo: GitRepo, repo: Path, work_root: Path, git: Callable[..., str]
) -> None:
    """A worktree on an unborn branch would find itself on ultron's commit."""
    users = work_root / "users-wt"
    git(repo, "worktree", "add", "-q", "--detach", str(users), "main")
    git(users, "symbolic-ref", "HEAD", "refs/heads/fresh")
    with pytest.raises(TargetCheckedOut):
        gitrepo.create_branch("fresh", "main")
    assert not gitrepo.branch_exists("fresh")
