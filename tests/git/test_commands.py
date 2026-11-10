"""AC4: no code path publishes, switches the user's branch or force-deletes a branch."""

import re
from pathlib import Path

import pytest

from ultron.git import ALLOWED, CommandNotAllowed, GitTooOld, _run
from ultron.git._run import _git, check_command, parse_version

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


def test_allowed_command_runs(tmp_path: Path) -> None:
    assert _git(["version"], tmp_path).stdout.startswith("git version")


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
