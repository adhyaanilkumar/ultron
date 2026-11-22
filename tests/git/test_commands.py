"""AC4: no code path publishes, switches the user's branch or force-deletes a branch."""

import os
import re
from collections.abc import Callable
from pathlib import Path

import pytest

from ultron.git import ALLOWED, CommandNotAllowed, GitTooOld, _run
from ultron.git._run import _git, check_command, git_env, parse_version

GIT_SRC = Path(_run.__file__).parent


@pytest.mark.parametrize(
    "subcommand",
    [
        "push",
        "checkout",
        "switch",
        "reset",
        "rebase",
        "restore",
        "clean",
        "merge",
        "pull",
    ],
)
def test_dangerous_subcommands_are_not_allowed(subcommand: str) -> None:
    assert subcommand not in ALLOWED


@pytest.mark.parametrize(
    "args",
    [
        ["push"],
        ["push", "origin", "main"],
        ["checkout", "main"],
        ["switch", "main"],
        ["reset", "--hard"],
        ["branch", "-D", "x"],
        ["branch", "--delete", "--force", "x"],
        ["branch", "-f", "main", "HEAD~1"],
        ["branch", "-M", "a", "b"],
        ["worktree", "remove", "--force", "p"],
        ["worktree", "remove", "-f", "p"],
        ["worktree", "move", "a", "b"],
        ["worktree"],
        ["tag", "-f", "v1"],
        ["update-ref", "-d", "refs/heads/main"],
        ["add", "-f", "x"],
        [],
    ],
)
def test_refused_before_running(
    args: list[str], tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    def boom(*a: object, **k: object) -> None:
        raise AssertionError("subprocess must not run")

    monkeypatch.setattr(_run.subprocess, "run", boom)
    with pytest.raises(CommandNotAllowed):
        _git(args, tmp_path)


def test_paths_after_double_dash_are_not_options() -> None:
    check_command(["add", "--", "-D", "--force"])


SHA = "a" * 40
SHA2 = "b" * 40


@pytest.mark.parametrize(
    "args",
    [
        # config: only `--get <key>`; every other form can write config.
        ["config", "core.hooksPath", "/tmp/hooks"],
        ["config", "user.name"],
        ["config", "set", "user.name", "x"],
        ["config", "--get"],
        ["config", "--get", "user.name", "x"],
        ["config", "--get", "--", "user.name"],
        # update-ref: only branch compare-and-swap (or compare-and-delete) with full
        # shas, and always --no-deref, so a symbolic branch is never followed.
        ["update-ref", "HEAD", SHA],
        ["update-ref", "HEAD", SHA, SHA2],
        ["update-ref", "refs/heads/main", SHA],
        ["update-ref", "refs/tags/v1", SHA, SHA2],
        ["update-ref", "refs/heads/main", "main", SHA],
        ["update-ref", "refs/heads/main", SHA, SHA2, "extra"],
        ["update-ref", "refs/heads/main", SHA, SHA2],
        ["update-ref", "--no-deref", "HEAD", SHA, SHA2],
        ["update-ref", "--no-deref", "refs/tags/v1", SHA, SHA2],
        ["update-ref", "--no-deref", "refs/heads/main", SHA],
        ["update-ref", "--no-deref", "refs/heads/main", SHA, SHA2, "extra"],
        ["update-ref", "--no-deref", "refs/heads/main", "-d", SHA],
        ["update-ref", "-d", "--no-deref", "refs/heads/main", SHA],
        ["update-ref", "-d", "refs/heads/main", SHA],
        ["update-ref", "--no-deref", "-d", "refs/heads/main"],
        ["update-ref", "--no-deref", "-d", "HEAD", SHA],
        ["update-ref", "--no-deref", "-d", "refs/tags/v1", SHA],
        ["update-ref", "--no-deref", "-d", "refs/heads/main", SHA, SHA2],
        ["update-ref", "--no-deref", "-d", "refs/heads/main", "main"],
        ["update-ref", "--no-deref", "--", "refs/heads/main", SHA, SHA2],
        # An all-zero sha deletes the branch (new) or creates it (old): `branch -D`
        # and `branch` by another name.
        ["update-ref", "refs/heads/main", "0" * 40, SHA],
        ["update-ref", "refs/heads/main", "0" * 64, "a" * 64],
        ["update-ref", "refs/heads/main", SHA, "0" * 40],
        ["update-ref", "--no-deref", "refs/heads/main", "0" * 40, SHA],
        ["update-ref", "--no-deref", "refs/heads/main", SHA, "0" * 40],
        ["update-ref", "--no-deref", "-d", "refs/heads/main", "0" * 40],
        # symbolic-ref: only to read one ref. With two operands it writes.
        ["symbolic-ref", "refs/heads/master", "refs/heads/main"],
        ["symbolic-ref", "-q", "HEAD", "refs/heads/x"],
        ["symbolic-ref", "-q"],
        ["symbolic-ref", "refs/heads/master"],
        ["symbolic-ref", "-d", "refs/heads/master"],
        ["symbolic-ref", "--delete", "-q", "refs/heads/master"],
        ["symbolic-ref", "-q", "-m", "x", "HEAD", "refs/heads/x"],
        # for-each-ref: read-only, and only --format.
        ["for-each-ref", "--stdin"],
        ["for-each-ref", "--sort=refname"],
        # worktree: each action only takes its own options.
        ["worktree", "list", "-b", "x"],
        ["worktree", "add", "--porcelain", "p"],
        ["worktree", "remove", "-z", "p"],
        ["worktree", "prune", "-b", "x"],
        # prune is repo-wide: it would delete a user's moved worktree's admin dir.
        ["worktree", "prune"],
    ],
)
def test_write_forms_of_allowed_subcommands_are_refused(args: list[str]) -> None:
    with pytest.raises(CommandNotAllowed):
        check_command(args)


def test_read_and_compare_and_swap_forms_are_allowed() -> None:
    check_command(["config", "--get", "user.name"])
    check_command(["update-ref", "--no-deref", "refs/heads/ultron/state", SHA, SHA2])
    check_command(["update-ref", "--no-deref", "refs/heads/x", "c" * 64, "d" * 64])
    check_command(["update-ref", "--no-deref", "-d", "refs/heads/ultron/x", SHA])
    check_command(["symbolic-ref", "-q", "refs/heads/master"])
    check_command(["for-each-ref", "--format=%(refname)"])
    check_command(["worktree", "add", "-b", "b", "p", SHA])
    check_command(["worktree", "list", "--porcelain", "-z"])
    check_command(["worktree", "remove", "p"])
    check_command(["rev-parse", "--symbolic-full-name", "HEAD"])


REDIRECTING = (
    "GIT_DIR",
    "GIT_WORK_TREE",
    "GIT_INDEX_FILE",
    "GIT_OBJECT_DIRECTORY",
    "GIT_COMMON_DIR",
    "GIT_NAMESPACE",
    "GIT_CONFIG_PARAMETERS",
    "GIT_CONFIG_COUNT",
    "GIT_CONFIG_KEY_0",
    "GIT_CONFIG_VALUE_0",
    "GIT_EXEC_PATH",
    "GIT_COMMITTER_NAME",
)


def test_inherited_git_variables_are_dropped(monkeypatch: pytest.MonkeyPatch) -> None:
    for name in REDIRECTING:
        monkeypatch.setenv(name, "x")
    env = git_env({"GIT_AUTHOR_NAME": "ultron"})
    assert not set(REDIRECTING) & set(env)
    # The user's own config choice and the discovery ceiling stay.
    assert env["GIT_CONFIG_GLOBAL"] == os.environ["GIT_CONFIG_GLOBAL"]
    assert env["GIT_CEILING_DIRECTORIES"] == os.environ["GIT_CEILING_DIRECTORIES"]
    assert env["GIT_AUTHOR_NAME"] == "ultron"
    assert env["GIT_LITERAL_PATHSPECS"] == "1"
    assert env["PATH"] == os.environ["PATH"]


def test_inherited_git_dir_cannot_redirect_a_call(
    repo: Path, tmp_path: Path, git: Callable[..., str], monkeypatch: pytest.MonkeyPatch
) -> None:
    other = tmp_path / "other"
    other.mkdir()
    git(other, "init", "-q")
    monkeypatch.setenv("GIT_DIR", str(other / ".git"))
    found = _git(["rev-parse", "--absolute-git-dir"], repo).stdout.strip()
    assert os.path.samefile(found, repo / ".git")


def test_allowed_command_runs(tmp_path: Path) -> None:
    assert _git(["version"], tmp_path).stdout.startswith("git version")


def test_explicit_git_dir_wins_over_the_dot_git_file(
    repo: Path, tmp_path: Path, git: Callable[..., str]
) -> None:
    """`git_dir`/`work_tree` pin the repo a call acts on, whatever `.git` says."""
    other = tmp_path / "other"
    other.mkdir()
    git(other, "init", "-q")
    found = _git(
        ["rev-parse", "--absolute-git-dir", "--show-toplevel"],
        other,
        git_dir=repo / ".git",
        work_tree=other,
    ).stdout.splitlines()
    assert os.path.samefile(found[0], repo / ".git")
    assert os.path.samefile(found[1], other)


def test_global_options_are_not_taken_from_args() -> None:
    with pytest.raises(CommandNotAllowed):
        check_command(["--git-dir=x", "rev-parse"])
    with pytest.raises(CommandNotAllowed):
        check_command(["rev-parse", "--git-dir"])


def test_source_has_no_forbidden_literals() -> None:
    forbidden = re.compile(r"""["'](push|checkout|switch|-D|--force|-f)["']""")
    hits = []
    for source in sorted(GIT_SRC.glob("*.py")):
        for number, line in enumerate(
            source.read_text(encoding="utf-8").splitlines(), 1
        ):
            if forbidden.search(line):
                hits.append(f"{source.name}:{number}: {line.strip()}")
    assert hits == []


def test_command_list_has_no_forbidden_options() -> None:
    for subcommand, options in ALLOWED.items():
        assert not {"-D", "-f", "--force", "--hard", "-M", "-C"} & options, subcommand


@pytest.mark.parametrize(
    ("text", "version"),
    [
        ("git version 2.47.1.windows.2", (2, 47)),
        ("git version 2.38.0", (2, 38)),
        ("git version 2.34.1\n", (2, 34)),
    ],
)
def test_parse_version(text: str, version: tuple[int, int]) -> None:
    assert parse_version(text) == version


def test_old_git_is_refused(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(_run, "git_version", lambda: (2, 37))
    with pytest.raises(GitTooOld, match="2.38"):
        _run.check_git_version()
