"""Result types and errors for the git layer."""

from dataclasses import dataclass


@dataclass(frozen=True)
class FileStat:
    """Lines added and removed in one file. Both are `None` for a binary file."""

    path: str
    added: int | None
    removed: int | None


@dataclass(frozen=True)
class Diff:
    """Per-file counts, in git's order."""

    files: tuple[FileStat, ...]

    @property
    def added(self) -> int:
        return sum(f.added or 0 for f in self.files)

    @property
    def removed(self) -> int:
        return sum(f.removed or 0 for f in self.files)


@dataclass(frozen=True)
class Merged:
    """The merge succeeded; the target branch now points at `commit`."""

    commit: str


@dataclass(frozen=True)
class Conflict:
    """The merge conflicted; nothing moved and no merge is in progress."""

    files: tuple[str, ...]


@dataclass(frozen=True)
class Identity:
    """The configured git `user.name` and `user.email`."""

    name: str
    email: str

    def __str__(self) -> str:
        return f"{self.name} <{self.email}>"


class GitError(RuntimeError):
    """A git command failed, or was refused before it ran."""

    def __init__(
        self, message: str, args: tuple[str, ...] = (), returncode: int | None = None
    ) -> None:
        super().__init__(message)
        self.command = args
        self.returncode = returncode


class CommandNotAllowed(GitError):
    """The command or one of its options isn't on the allowlist."""


class GitTooOld(GitError):
    """The installed git lacks `merge-tree --write-tree` (needs 2.38 or later)."""


class TargetCheckedOut(GitError):
    """The branch is in use by a worktree, the user's or ultron's, under some name.

    Checked out there (an unborn branch too), or being rebased or bisected there, as
    git itself counts it. Moving, creating or deleting it would change that working
    tree's branch under its index and files, or be undone when the rebase ends.
    """
