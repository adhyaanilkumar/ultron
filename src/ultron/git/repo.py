"""`GitRepo`: worktrees, branches, commits, diffs, merges and tags on a target repo.

Safety rules this module keeps:
- It never touches the user's own working tree, index or current branch. Worktrees
  live in the work folder, commits happen only there, and merges build the merge
  commit with `merge-tree --write-tree` + `commit-tree` and move the target ref with a
  compare-and-swap `update-ref`, so no index or worktree is involved and a conflict
  can never leave a merge in progress.
- "Inside the work folder" alone never makes a path ultron's. The work folder may not
  overlap the repo's checkout or git dir, and `commit` and `remove_worktree` act only
  on a linked worktree of this repo that git itself reports, sitting directly in the
  work folder (where `add_worktree` puts them). The user's main worktree never
  qualifies.
- A merge never moves a branch that is checked out in any worktree: that worktree's
  HEAD would move under its index and files.
- It never publishes to a remote, never moves an existing branch except by a merge,
  and deletes branches only with `branch -d` (which refuses unmerged work).
"""

import os
import re
import shutil
import tempfile
from collections.abc import Sequence
from pathlib import Path

from ultron.git._run import _git, check_git_version, repo_lock
from ultron.git.paths import WorkFolderOverlapsRepo, check_no_spaces
from ultron.git.types import (
    Conflict,
    Diff,
    FileStat,
    GitError,
    Identity,
    Merged,
    TargetCheckedOut,
)

STATE_BRANCH = "ultron/state"

_REQUIREMENT_ID = re.compile(r"R-\d{8}-[0-9a-f]{4}")
_TASK_ID = re.compile(r"T\d+")
_WORKTREE_NAME = re.compile(r"[A-Za-z0-9][A-Za-z0-9._-]*")
_REF_NAME = re.compile(r"[A-Za-z0-9][A-Za-z0-9._/-]*")


def task_branch(requirement_id: str, task_id: str) -> str:
    """`("R-20261110-a3f2", "T1")` -> `"ultron/R-20261110-a3f2/T1"`."""
    if not _REQUIREMENT_ID.fullmatch(requirement_id):
        raise ValueError(f"not a requirement id: {requirement_id!r}")
    if not _TASK_ID.fullmatch(task_id):
        raise ValueError(f"not a task id: {task_id!r}")
    return f"ultron/{requirement_id}/{task_id}"


def _canonical(path: str | os.PathLike[str]) -> str:
    return os.path.normcase(os.path.realpath(path))


def _is_inside(path: str | os.PathLike[str], folder: str | os.PathLike[str]) -> bool:
    """True if `path` is strictly inside `folder` (after resolving links/short names)."""
    child, parent = _canonical(path), _canonical(folder)
    if child == parent:
        return False
    try:
        return os.path.commonpath([child, parent]) == parent
    except ValueError:  # different drives
        return False


def _overlaps(a: str | os.PathLike[str], b: str | os.PathLike[str]) -> bool:
    """True if `a` and `b` are the same folder or one is inside the other."""
    return _canonical(a) == _canonical(b) or _is_inside(a, b) or _is_inside(b, a)


def _absolute(path: str, cwd: Path) -> Path:
    """A path printed by `git -C <cwd> rev-parse`, made absolute."""
    found = Path(path)
    return found if found.is_absolute() else cwd / found


def _check_identity(author: Identity) -> None:
    for part in (author.name, author.email):
        if not part or any(c in part for c in "<>\n\r\0"):
            raise ValueError(f"bad git identity: {author!s}")


class GitRepo:
    """Git operations on one target repo, with worktrees under `work_folder`.

    Raises `PathHasSpaces` if the work folder path has a space, and
    `WorkFolderOverlapsRepo` if it is, holds or sits inside the repo's checkout, git
    dir or any worktree that isn't ultron's.
    """

    def __init__(
        self, repo: str | os.PathLike[str], work_folder: str | os.PathLike[str]
    ) -> None:
        check_no_spaces(work_folder, "work folder")
        check_git_version()
        self.repo = Path(repo)
        self.work_folder = Path(work_folder)
        common = _git(["rev-parse", "--git-common-dir"], self.repo).stdout.strip()
        self.common_dir = _absolute(common, self.repo)
        self._lock = repo_lock(self.common_dir)
        self._check_work_folder()

    def _check_work_folder(self) -> None:
        """Refuse a work folder that overlaps any part of the repo that isn't ultron's.

        A work folder around the user's checkout would make it look like one of
        ultron's worktrees; one inside a checkout would put task worktrees into it.
        """
        parts = [self.common_dir]
        top = _git(["rev-parse", "--show-toplevel"], self.repo, ok=(0, 128))
        if top.returncode == 0 and top.stdout.strip():  # 128: a bare repo
            parts.append(Path(top.stdout.strip()))
        for index, (path, _branch) in enumerate(self.worktrees()):
            if index == 0 or not self._in_slot(path):  # entry 0 is the main worktree
                parts.append(path)
        for part in parts:
            if _overlaps(self.work_folder, part):
                raise WorkFolderOverlapsRepo(self.work_folder, part)

    def _in_slot(self, path: str | os.PathLike[str]) -> bool:
        """True if `path` sits directly in the work folder, where worktrees go."""
        return os.path.dirname(_canonical(path)) == _canonical(self.work_folder)

    def _own_worktree(self, path: str | os.PathLike[str], action: str) -> None:
        """Raise `GitError` unless `path` is one of ultron's worktrees of this repo.

        That is: directly in the work folder, registered with this repo as a linked
        worktree (never the main one), and, asked from inside, the top of a linked
        worktree whose common git dir is this repo's.
        """
        if not _is_inside(path, self.work_folder):
            raise GitError(f"refusing to {action} outside the work folder: {path}")
        refusal = f"refusing to {action}: {path} isn't one of ultron's worktrees"
        if not self._in_slot(path):
            raise GitError(refusal)
        listed = [_canonical(p) for p, _branch in self.worktrees()]
        if _canonical(path) not in listed[1:]:
            raise GitError(f"{refusal} (not a linked worktree of {self.repo})")
        found = _git(
            ["rev-parse", "--show-toplevel", "--absolute-git-dir", "--git-common-dir"],
            path,
            ok=(0, 128),
        )
        lines = found.stdout.splitlines()
        if found.returncode != 0 or len(lines) != 3:
            raise GitError(f"{refusal} ({found.stderr.strip() or 'not a worktree'})")
        top, git_dir, common = lines[0], lines[1], _absolute(lines[2], Path(path))
        if (
            _canonical(top) != _canonical(path)
            or _canonical(common) != _canonical(self.common_dir)
            or _canonical(git_dir) == _canonical(self.common_dir)
        ):
            raise GitError(f"{refusal} (it belongs to another checkout)")

    # ----- reading -----

    def resolve(self, rev: str, cwd: str | os.PathLike[str] | None = None) -> str:
        """The commit sha `rev` points at. Raises `GitError` if there isn't one."""
        if not rev or rev.startswith("-"):
            raise GitError(f"bad revision: {rev!r}")
        result = _git(
            ["rev-parse", "--verify", "--quiet", f"{rev}^{{commit}}"],
            cwd or self.repo,
            ok=(0, 1),
        )
        sha = result.stdout.strip()
        if result.returncode != 0 or not sha:
            raise GitError(f"unknown revision: {rev}")
        return sha

    def branch_exists(self, name: str) -> bool:
        self._check_branch_name(name)
        result = _git(
            ["rev-parse", "--verify", "--quiet", f"refs/heads/{name}"],
            self.repo,
            ok=(0, 1),
        )
        return result.returncode == 0

    def identity(self) -> Identity | None:
        """The configured `user.name` and `user.email`, or `None` if either is unset."""
        values: list[str] = []
        for key in ("user.name", "user.email"):
            result = _git(["config", "--get", key], self.repo, ok=(0, 1))
            value = result.stdout.strip()
            if result.returncode != 0 or not value:
                return None
            values.append(value)
        return Identity(values[0], values[1])

    def diff(
        self,
        base: str,
        head: str | None = None,
        cwd: str | os.PathLike[str] | None = None,
    ) -> Diff:
        """Per-file +/- counts from `base` to `head`, or to the working tree of `cwd`.

        `cwd` defaults to the repo; pass a task worktree to diff its uncommitted work.
        Counts match `git diff --numstat`; binary files have `None` counts. A working
        tree diff runs on a copy of that tree's index, because git refreshes stale
        stat data in the index as it goes, and the user's index must stay as it is.
        """
        where = cwd or self.repo
        revs = [self.resolve(base, where)]
        if head is not None:
            revs.append(self.resolve(head, where))
        args = ["diff", "--numstat", "-z", "--no-renames", "--no-color", *revs, "--"]
        if head is not None:
            out = _git(args, where).stdout
        else:
            git_dir = _git(["rev-parse", "--absolute-git-dir"], where).stdout.strip()
            with tempfile.TemporaryDirectory(prefix="ultron-index-") as scratch:
                index = Path(scratch) / "index"
                if (Path(git_dir) / "index").is_file():
                    shutil.copyfile(Path(git_dir) / "index", index)
                out = _git(args, where, env={"GIT_INDEX_FILE": str(index)}).stdout
        files: list[FileStat] = []
        for record in out.split("\0"):
            if not record:
                continue
            added, removed, path = record.split("\t", 2)
            files.append(
                FileStat(
                    path=path,
                    added=None if added == "-" else int(added),
                    removed=None if removed == "-" else int(removed),
                )
            )
        return Diff(tuple(files))

    def worktrees(self) -> list[tuple[Path, str | None]]:
        """Every worktree of the repo, main one first, with its branch (or `None`)."""
        out = _git(["worktree", "list", "--porcelain", "-z"], self.repo).stdout
        found: list[tuple[Path, str | None]] = []
        path: Path | None = None
        branch: str | None = None
        for line in [*out.split("\0"), ""]:
            if line.startswith("worktree "):
                path = Path(line[len("worktree ") :])
            elif line.startswith("branch refs/heads/"):
                branch = line[len("branch refs/heads/") :]
            elif not line and path is not None:
                found.append((path, branch))
                path, branch = None, None
        return found

    # ----- worktrees -----

    def add_worktree(self, name: str, branch: str, base: str) -> Path:
        """Create branch `branch` at `base` and check it out at `work_folder/name`.

        Fails if the branch already exists (an existing branch is never moved).
        """
        if not _WORKTREE_NAME.fullmatch(name) or name in {".", ".."}:
            raise ValueError(f"bad worktree name: {name!r}")
        self._check_branch_name(branch)
        sha = self.resolve(base)
        path = self.work_folder / name
        with self._lock:
            if path.exists():
                raise GitError(f"worktree path already exists: {path}")
            if self.branch_exists(branch):
                raise GitError(f"branch {branch} already exists")
            self.work_folder.mkdir(parents=True, exist_ok=True)
            _git(["worktree", "add", "-b", branch, os.fspath(path), sha], self.repo)
        return path

    def remove_worktree(self, path: str | os.PathLike[str]) -> None:
        """Remove one of ultron's worktrees. Refuses one with local changes."""
        with self._lock:
            self._own_worktree(path, "remove a worktree")
            _git(["worktree", "remove", os.fspath(path)], self.repo)
            _git(["worktree", "prune"], self.repo)

    # ----- branches -----

    def create_branch(self, name: str, start: str) -> str:
        """Create branch `name` at `start` and return its sha. Never moves an existing one."""
        self._check_branch_name(name)
        sha = self.resolve(start)
        with self._lock:
            if self.branch_exists(name):
                raise GitError(f"branch {name} already exists")
            _git(["branch", name, sha], self.repo)
        return sha

    def delete_branch(self, name: str) -> None:
        """Delete a fully merged branch (`branch -d`; unmerged work is refused by git)."""
        self._check_branch_name(name)
        with self._lock:
            _git(["branch", "-d", name], self.repo)

    # ----- commits -----

    def commit(
        self,
        worktree: str | os.PathLike[str],
        paths: Sequence[str],
        message: str,
        author: Identity,
    ) -> str:
        """Stage and commit exactly `paths` in one of ultron's worktrees; return the sha."""
        if not paths:
            raise ValueError("commit needs at least one path")
        if not message.strip():
            raise ValueError("commit needs a message")
        _check_identity(author)
        with self._lock:
            self._own_worktree(worktree, "commit")
            _git(["add", "--", *paths], worktree)
            _git(
                ["commit", "-q", f"--author={author}", "-F", "-", "--", *paths],
                worktree,
                input=message,
            )
        return self.resolve("HEAD", worktree)

    def tag(self, name: str, commit: str, message: str) -> None:
        """Create an annotated tag. Fails if the tag exists (never moved)."""
        if not _REF_NAME.fullmatch(name):
            raise ValueError(f"bad tag name: {name!r}")
        _git(["check-ref-format", f"refs/tags/{name}"], self.repo)
        if not message.strip():
            raise ValueError("tag needs a message")
        sha = self.resolve(commit)
        with self._lock:
            _git(["tag", "-a", name, sha, "-F", "-"], self.repo, input=message)

    # ----- merges -----

    def merge(
        self, target: str, source: str, message: str, author: Identity
    ) -> Merged | Conflict:
        """Merge `source` into branch `target` without touching any worktree.

        Returns `Merged(commit)` with the target's new sha, or `Conflict(files)` with
        the target unchanged. Refuses (`TargetCheckedOut`) when the target branch is
        checked out in any worktree, the user's or ultron's: moving it would leave that
        worktree's index and files behind its HEAD.
        """
        self._check_branch_name(target)
        if not message.strip():
            raise ValueError("merge needs a message")
        _check_identity(author)
        target_ref = f"refs/heads/{target}"
        with self._lock:
            for path, branch in self.worktrees():
                if branch == target:
                    raise TargetCheckedOut(
                        f"branch {target} is checked out at {path}; "
                        "merging would move it under that working tree"
                    )
            old = self.resolve(target_ref)
            src = self.resolve(source)
            already = _git(
                ["merge-base", "--is-ancestor", src, old], self.repo, ok=(0, 1)
            )
            if already.returncode == 0:
                return Merged(old)
            result = _git(
                [
                    "merge-tree",
                    "--write-tree",
                    "--name-only",
                    "--no-messages",
                    "-z",
                    old,
                    src,
                ],
                self.repo,
                ok=(0, 1),
            )
            parts = result.stdout.split("\0")
            if result.returncode == 1:
                files = tuple(dict.fromkeys(p for p in parts[1:] if p))
                return Conflict(files)
            tree = parts[0].strip()
            new = _git(
                ["commit-tree", tree, "-p", old, "-p", src, "-F", "-"],
                self.repo,
                input=message,
                env={"GIT_AUTHOR_NAME": author.name, "GIT_AUTHOR_EMAIL": author.email},
            ).stdout.strip()
            _git(["update-ref", target_ref, new, old], self.repo)
        return Merged(new)

    # ----- helpers -----

    def _check_branch_name(self, name: str) -> None:
        if not _REF_NAME.fullmatch(name) or "@{" in name:
            raise ValueError(f"bad branch name: {name!r}")
        result = _git(["check-ref-format", "--branch", name], self.repo, ok=(0, 1, 128))
        if result.returncode != 0:
            raise ValueError(f"bad branch name: {name!r}")
