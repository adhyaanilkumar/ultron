"""Branches, tags, identity and branch-name helpers."""

from collections.abc import Callable
from pathlib import Path

import pytest

from ultron.git import STATE_BRANCH, GitError, GitRepo, Identity, task_branch

AUTHOR = Identity("ultron developer", "ultron@example.com")


def test_branch_names() -> None:
    assert STATE_BRANCH == "ultron/state"
    assert task_branch("R-20261110-a3f2", "T1") == "ultron/R-20261110-a3f2/T1"
    with pytest.raises(ValueError):
        task_branch("R1", "T1")
    with pytest.raises(ValueError):
        task_branch("R-20261110-a3f2", "1")


def test_create_state_branch(
    gitrepo: GitRepo, head: Callable[..., str], repo: Path
) -> None:
    sha = gitrepo.create_branch(STATE_BRANCH, "main")
    assert sha == head(repo, "main")
    assert gitrepo.branch_exists(STATE_BRANCH)
    assert (repo / ".git" / "HEAD").read_text(encoding="utf-8").strip() == (
        "ref: refs/heads/main"
    )


def test_create_branch_never_moves_existing(
    gitrepo: GitRepo, head: Callable[..., str], repo: Path
) -> None:
    gitrepo.create_branch("feature", "main~1")
    before = head(repo, "feature")
    with pytest.raises(GitError, match="already exists"):
        gitrepo.create_branch("feature", "main")
    assert head(repo, "feature") == before


@pytest.mark.parametrize("name", ["-D", "a..b", "a b", "@{-1}", "x~1", ""])
def test_bad_branch_names(gitrepo: GitRepo, name: str) -> None:
    with pytest.raises(ValueError):
        gitrepo.create_branch(name, "main")


def test_delete_merged_branch(gitrepo: GitRepo) -> None:
    gitrepo.create_branch("done", "main~1")
    gitrepo.delete_branch("done")
    assert not gitrepo.branch_exists("done")


def test_delete_unmerged_branch_is_refused(gitrepo: GitRepo) -> None:
    branch = task_branch("R-20261110-a3f2", "T1")
    path = gitrepo.add_worktree("repo-T1", branch, "main")
    (path / "x.txt").write_text("x\n", encoding="utf-8")
    sha = gitrepo.commit(path, ["x.txt"], "unmerged", AUTHOR)
    gitrepo.remove_worktree(path)
    with pytest.raises(GitError):
        gitrepo.delete_branch(branch)
    assert gitrepo.resolve(branch) == sha


def test_annotated_tag(gitrepo: GitRepo, git: Callable[..., str], repo: Path) -> None:
    sha = gitrepo.resolve("main")
    gitrepo.tag("ultron/deploy-1", sha, "deployed R-20261110-a3f2")
    assert git(repo, "cat-file", "-t", "ultron/deploy-1").strip() == "tag"
    assert git(repo, "rev-parse", "ultron/deploy-1^{commit}").strip() == sha
    assert "deployed R-20261110-a3f2" in git(repo, "cat-file", "-p", "ultron/deploy-1")


def test_tag_is_never_moved(
    gitrepo: GitRepo, git: Callable[..., str], repo: Path
) -> None:
    gitrepo.tag("v1", "main~1", "first")
    with pytest.raises(GitError):
        gitrepo.tag("v1", "main", "again")
    assert git(repo, "rev-parse", "v1^{commit}") == git(repo, "rev-parse", "main~1")


def test_identity(gitrepo: GitRepo) -> None:
    assert gitrepo.identity() == Identity("Test User", "test@example.com")


def test_identity_missing(
    gitrepo: GitRepo, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    empty = tmp_path / "empty-gitconfig"
    empty.write_text("", encoding="utf-8")
    monkeypatch.setenv("GIT_CONFIG_GLOBAL", str(empty))
    assert gitrepo.identity() is None


def test_repo_config_identity_wins(
    gitrepo: GitRepo, git: Callable[..., str], repo: Path
) -> None:
    git(repo, "config", "user.name", "Repo Person")
    git(repo, "config", "user.email", "repo@example.com")
    assert gitrepo.identity() == Identity("Repo Person", "repo@example.com")


def test_not_a_repo(tmp_path: Path, work_folder: Path) -> None:
    plain = tmp_path / "plain dir"
    plain.mkdir()
    with pytest.raises(GitError):
        GitRepo(plain, work_folder)
