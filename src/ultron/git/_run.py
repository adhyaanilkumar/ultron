"""The one place that runs git.

Every call goes through `_git`: a list of arguments (no shell, so paths with spaces
just work), `git -C <cwd>`, and a check against `ALLOWED` before anything runs.
`ALLOWED` maps each permitted subcommand to the options it may take. Anything else
(a subcommand that publishes, switches branches or rewrites history, or a forcing or
force-delete option) is refused with `CommandNotAllowed`. Arguments after `--` are
paths and aren't checked as options.

Options alone don't make a command safe: `config <key> <value>` writes config without
any option, `symbolic-ref <ref> <target>` writes a symbolic ref, and `update-ref HEAD
<sha>` moves the user's current branch. So the subcommands whose positional arguments
can write are held to exact forms (`config --get <key>`, `symbolic-ref -q <ref>`, and
`update-ref --no-deref` as a compare-and-swap or compare-and-delete of one branch), and
`worktree` takes only the options of its own action.

The environment is sanitised as well. Inherited `GIT_*` variables (`GIT_DIR`,
`GIT_INDEX_FILE`, `GIT_WORK_TREE`, `GIT_CONFIG_PARAMETERS`, ...) would send a call to
another repo or index, or inject config, whatever `-C` says; ultron may be started
from a git hook, where some of them are set. Only the ones that pick the user's config
files and stop repo discovery are passed on.

`diff` against a working tree can rewrite that tree's index (git refreshes stale stat
data in passing), so `GitRepo.diff` runs it on a copy of the index.
"""

import functools
import os
import re
import subprocess
import threading
from collections.abc import Collection, Mapping, Sequence
from pathlib import Path

from ultron.git.types import CommandNotAllowed, GitError, GitTooOld

# `git worktree <action>`: each action takes only its own options.
WORKTREE_ACTIONS: Mapping[str, frozenset[str]] = {
    "add": frozenset({"-b"}),
    "list": frozenset({"--porcelain", "-z"}),
    "prune": frozenset(),
    "remove": frozenset(),
}

ALLOWED: Mapping[str, frozenset[str]] = {
    "version": frozenset(),
    "rev-parse": frozenset(
        {
            "--verify",
            "--quiet",
            "--git-common-dir",
            "--absolute-git-dir",
            "--show-toplevel",
            "--symbolic-full-name",
        }
    ),
    "check-ref-format": frozenset({"--branch"}),
    "symbolic-ref": frozenset({"-q"}),
    "for-each-ref": frozenset({"--format"}),
    "config": frozenset({"--get"}),
    "worktree": frozenset().union(*WORKTREE_ACTIONS.values()),
    "branch": frozenset({"-d"}),
    "add": frozenset(),
    "commit": frozenset({"--author", "-F", "-q"}),
    "diff": frozenset(
        {"--numstat", "-z", "--no-renames", "--no-color", "--no-ext-diff"}
    ),
    "merge-tree": frozenset({"--write-tree", "--name-only", "--no-messages", "-z"}),
    "merge-base": frozenset({"--is-ancestor"}),
    "commit-tree": frozenset({"-p", "-F"}),
    "update-ref": frozenset({"--no-deref", "-d"}),
    "tag": frozenset({"-a", "-F"}),
}

_FULL_SHA = re.compile(r"[0-9a-f]{40}(?:[0-9a-f]{24})?")

# Inherited GIT_* variables that may reach git: they choose the user's config files and
# where repo discovery stops, as the user's own shell would. Every other GIT_* variable
# is dropped (see the module docstring).
_KEPT_GIT_ENV = frozenset(
    {
        "GIT_CONFIG_GLOBAL",
        "GIT_CONFIG_SYSTEM",
        "GIT_CONFIG_NOSYSTEM",
        "GIT_CEILING_DIRECTORIES",
    }
)

# Set on every call. Pathspecs are literal paths: `commit` stages exactly the paths it
# is given, and a path named `*` must not sweep in every file. Git never prompts.
_FIXED_ENV: Mapping[str, str] = {
    "GIT_LITERAL_PATHSPECS": "1",
    "GIT_TERMINAL_PROMPT": "0",
}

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
        action = rest[0] if rest else ""
        if action not in WORKTREE_ACTIONS:
            raise CommandNotAllowed(
                f"git worktree {action} isn't allowed in ultron's git layer",
                tuple(args),
            )
        allowed = WORKTREE_ACTIONS[action]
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
    _check_form(subcommand, rest, args)


def _check_form(subcommand: str, rest: Sequence[str], args: Sequence[str]) -> None:
    """Hold the subcommands whose positional arguments can write to exact forms."""
    if subcommand == "config":
        # Read one key. `config <key> <value>`, `config set ...` and the like write.
        ok = len(rest) == 2 and rest[0] == "--get" and _is_operand(rest[1])
    elif subcommand == "symbolic-ref":
        # Read where one ref points. With a second operand it writes a symbolic ref.
        ok = len(rest) == 2 and rest[0] == "-q" and _is_operand(rest[1])
    elif subcommand == "update-ref":
        # Move a branch from a known commit to another (compare-and-swap), or delete
        # one that still points at a known commit (compare-and-delete). Always
        # `--no-deref`: a branch that is a symbolic ref is rewritten itself, never the
        # branch it names. Never `HEAD` or another non-branch ref, never a form
        # without the old value, and never an all-zero sha: as the new value it
        # deletes the branch, merged or not; as the old one it creates a branch.
        ref, shas = "", list(rest[2:])
        if len(rest) == 4 and list(rest[:2]) == ["--no-deref", "-d"]:
            ref, shas = rest[2], list(rest[3:])
        elif len(rest) == 4 and rest[0] == "--no-deref":
            ref = rest[1]
        ok = (
            ref.startswith("refs/heads/")
            and _is_operand(ref)
            and all(_FULL_SHA.fullmatch(sha) and sha.strip("0") for sha in shas)
        )
    else:
        return
    if not ok:
        raise CommandNotAllowed(
            f"this form of git {subcommand} isn't allowed in ultron's git layer",
            tuple(args),
        )


def _is_operand(arg: str) -> bool:
    return bool(arg) and not arg.startswith("-") and not any(c.isspace() for c in arg)


def git_env(extra: Mapping[str, str] | None = None) -> dict[str, str]:
    """The environment for a git call: ours, without inherited `GIT_*` redirections."""
    env = {
        name: value
        for name, value in os.environ.items()
        if not name.upper().startswith("GIT_") or name.upper() in _KEPT_GIT_ENV
    }
    env.update(_FIXED_ENV)
    if extra:
        env.update(extra)
    return env


def _git(
    args: Sequence[str],
    cwd: str | os.PathLike[str],
    *,
    input: str | None = None,
    ok: Collection[int] = (0,),
    env: Mapping[str, str] | None = None,
    git_dir: str | os.PathLike[str] | None = None,
    work_tree: str | os.PathLike[str] | None = None,
) -> subprocess.CompletedProcess[str]:
    """Run `git -C <cwd> <args>` after checking the allowlist.

    `git_dir` and `work_tree` pin the repository and working tree (`--git-dir`,
    `--work-tree`), so a `.git` file in `cwd` isn't trusted. The environment is
    `git_env(env)`. Raises `GitError` with git's stderr if the exit code isn't in `ok`.
    """
    check_command(args)
    command = ["git", "-C", os.fspath(cwd)]
    if git_dir is not None:
        command.append(f"--git-dir={os.fspath(git_dir)}")
    if work_tree is not None:
        command.append(f"--work-tree={os.fspath(work_tree)}")
    command.extend(args)
    try:
        result = subprocess.run(
            command,
            capture_output=True,
            text=True,
            encoding="utf-8",
            errors="replace",
            input=input if input is not None else "",
            env=git_env(env),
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
