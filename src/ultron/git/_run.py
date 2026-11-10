"""The one place that runs git.

Every call goes through `_git`: a list of arguments (no shell, so paths with spaces
just work), `git -C <cwd>`, and a check against `ALLOWED` before anything runs.
`ALLOWED` maps each permitted subcommand to the options it may take. Anything else
(a subcommand that publishes, switches branches or rewrites history, or a forcing or
force-delete option) is refused with `CommandNotAllowed`. Arguments after `--` are
paths and aren't checked as options.
"""

import functools
import os
import re
import subprocess
import threading
from collections.abc import Collection, Mapping, Sequence
from pathlib import Path

from ultron.git.types import CommandNotAllowed, GitError, GitTooOld

ALLOWED: Mapping[str, frozenset[str]] = {
    "version": frozenset(),
    "rev-parse": frozenset(
        {"--verify", "--quiet", "--git-common-dir", "--absolute-git-dir"}
    ),
    "check-ref-format": frozenset({"--branch"}),
    "config": frozenset({"--get"}),
    "worktree": frozenset({"-b", "--porcelain", "-z"}),
    "branch": frozenset({"-d"}),
    "add": frozenset(),
    "commit": frozenset({"--author", "-F", "-q"}),
    "diff": frozenset(
        {"--numstat", "-z", "--no-renames", "--no-color", "--no-ext-diff"}
    ),
    "merge-tree": frozenset({"--write-tree", "--name-only", "--no-messages", "-z"}),
    "merge-base": frozenset({"--is-ancestor"}),
    "commit-tree": frozenset({"-p", "-F"}),
    "update-ref": frozenset(),
    "tag": frozenset({"-a", "-F"}),
}

WORKTREE_ACTIONS = frozenset({"add", "list", "prune", "remove"})

MIN_VERSION = (2, 38)

_locks: dict[str, threading.Lock] = {}
_locks_guard = threading.Lock()


def check_command(args: Sequence[str]) -> None:
    """Raise `CommandNotAllowed` unless `args` is on the allowlist."""
    if not args:
        raise CommandNotAllowed("empty git command", tuple(args))
    for arg in args:
        if not isinstance(arg, str) or "\0" in arg:
            raise CommandNotAllowed(f"bad git argument: {arg!r}", tuple(args))
    subcommand, rest = args[0], list(args[1:])
    allowed = ALLOWED.get(subcommand)
    if allowed is None:
        raise CommandNotAllowed(
            f"git {subcommand} isn't allowed in ultron's git layer", tuple(args)
        )
    if subcommand == "worktree":
        if not rest or rest[0] not in WORKTREE_ACTIONS:
            action = rest[0] if rest else ""
            raise CommandNotAllowed(
                f"git worktree {action} isn't allowed in ultron's git layer",
                tuple(args),
            )
        rest = rest[1:]
    for arg in rest:
        if arg == "--":
            break
        if arg == "-" or not arg.startswith("-"):
            continue
        option = arg.split("=", 1)[0]
        if option not in allowed:
            raise CommandNotAllowed(
                f"git {subcommand} {option} isn't allowed in ultron's git layer",
                tuple(args),
            )


def _git(
    args: Sequence[str],
    cwd: str | os.PathLike[str],
    *,
    input: str | None = None,
    ok: Collection[int] = (0,),
    env: Mapping[str, str] | None = None,
) -> subprocess.CompletedProcess[str]:
    """Run `git -C <cwd> <args>` after checking the allowlist.

    Raises `GitError` with git's stderr if the exit code isn't in `ok`.
    """
    check_command(args)
    full_env = None
    if env:
        full_env = dict(os.environ)
        full_env.update(env)
    command = ["git", "-C", os.fspath(cwd), *args]
    try:
        result = subprocess.run(
            command,
            capture_output=True,
            text=True,
            encoding="utf-8",
            errors="replace",
            input=input if input is not None else "",
            env=full_env,
            check=False,
        )
    except FileNotFoundError as exc:
        raise GitError("git isn't installed or isn't on PATH", tuple(args)) from exc
    if result.returncode not in ok:
        stderr = result.stderr.strip()
        raise GitError(
            f"git {' '.join(args)} failed ({result.returncode}): {stderr}",
            tuple(args),
            result.returncode,
        )
    return result


def parse_version(text: str) -> tuple[int, int]:
    """`git version 2.47.1.windows.2` -> (2, 47)."""
    match = re.search(r"(\d+)\.(\d+)", text)
    if not match:
        raise GitError(f"can't read the git version from {text!r}")
    return int(match.group(1)), int(match.group(2))


@functools.cache
def git_version() -> tuple[int, int]:
    return parse_version(_git(["version"], ".").stdout)


def check_git_version() -> None:
    """Raise `GitTooOld` if git can't do `merge-tree --write-tree`."""
    found = git_version()
    if found < MIN_VERSION:
        need = ".".join(map(str, MIN_VERSION))
        have = ".".join(map(str, found))
        raise GitTooOld(f"ultron needs git {need} or later; found {have}")


def repo_lock(common_dir: Path) -> threading.Lock:
    """One in-process lock per repository, for operations that write."""
    key = os.path.normcase(os.path.realpath(common_dir))
    with _locks_guard:
        return _locks.setdefault(key, threading.Lock())
