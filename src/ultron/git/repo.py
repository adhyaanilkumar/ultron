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
  work folder (where `add_worktree` puts them), and carrying the marker
  `add_worktree` leaves in its admin dir. The user's worktrees never qualify.
- Folders are compared by identity as well as by spelling: `\\\\?\\C:\\x`,
  `\\\\localhost\\C$\\x`, a link or an 8.3 name are all the folder `C:\\x`.
- A commit runs with the worktree's admin dir pinned (`--git-dir`), found from the
  repo's side, so a rewritten `.git` file can't send it to another index or branch,
  and only while the worktree is still on the branch it was created for.
- A merge never moves a branch that is checked out in any worktree: that worktree's
  HEAD would move under its index and files.
- It never publishes to a remote, never moves an existing branch except by a merge,
  and deletes branches only with `branch -d` (which refuses unmerged work).
"""

import os
import re
import shutil
import subprocess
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


def _same_dir(a: str | os.PathLike[str], b: str | os.PathLike[str]) -> bool:
    """True if `a` and `b` are one existing folder (same volume and file id)."""
    try:
        return os.path.samefile(a, b)
    except (OSError, ValueError):
        return False


def _same_path(a: str | os.PathLike[str], b: str | os.PathLike[str]) -> bool:
    """True if `a` and `b` name one folder, by resolved spelling or by identity."""
    return _canonical(a) == _canonical(b) or _same_dir(a, b)


def _parents(path: str) -> list[str]:
    """Every parent of `path`, nearest first, up to its root."""
    found: list[str] = []
    parent = os.path.dirname(path)
    while parent != path:
        found.append(parent)
        path, parent = parent, os.path.dirname(parent)
    return found


def _is_inside(path: str | os.PathLike[str], folder: str | os.PathLike[str]) -> bool:
    """True if `path` is strictly inside `folder`.

    First by resolved spelling (links and 8.3 names resolved), then by identity: a
    folder written another way (`\\\\?\\` or `\\\\.\\` prefix, a UNC admin share) holds
    `path` when one of `path`'s existing parents is that folder.
    """
    if _same_path(path, folder):
        return False
    child, parent = _canonical(path), _canonical(folder)
    try:
        if os.path.commonpath([child, parent]) == parent:
            return True
    except ValueError:  # different drives or spellings
        pass
    return any(_same_dir(p, folder) for p in _parents(os.path.realpath(path)))


def _overlaps(a: str | os.PathLike[str], b: str | os.PathLike[str]) -> bool:
    """True if `a` and `b` are the same folder or one is inside the other."""
    return _same_path(a, b) or _is_inside(a, b) or _is_inside(b, a)


# The file `add_worktree` leaves in a new worktree's admin dir
# (`<common git dir>/worktrees/<id>/`), holding the branch it was created for. Git
# deletes the admin dir with the worktree, so the marker can't outlive it.
MARKER = "ultron-worktree"


def _write_marker(admin: Path, branch: str) -> None:
    (admin / MARKER).write_text(branch + "\n", encoding="utf-8")


def _read_marker(admin: Path) -> str | None:
    try:
        return (admin / MARKER).read_text(encoding="utf-8").strip() or None
    except OSError:
        return None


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
    dir or any linked worktree outside the work folder's own slots. A worktree the
    user put directly in the work folder is tolerated here but never treated as
    ultron's (it has no marker).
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
        """Refuse a work folder that overlaps any part of the repo outside its slots.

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
        return _same_path(os.path.dirname(os.path.realpath(path)), self.work_folder)

    def _admin_dir(self, path: str | os.PathLike[str]) -> Path | None:
        """The admin dir git keeps for the linked worktree at `path`, or `None`.

        Found from the repo's side, never from `path/.git`: the one directory under
        `<common git dir>/worktrees/` whose `gitdir` file points back at `path`.
        """
        found: list[Path] = []
        try:
            admins = sorted((self.common_dir / "worktrees").iterdir())
        except OSError:
            return None
        for admin in admins:
            try:
                pointer = Path((admin / "gitdir").read_text(encoding="utf-8").strip())
            except OSError:
                continue
            dot_git = pointer if pointer.is_absolute() else admin / pointer
            if _same_path(dot_git.parent, path):
                found.append(admin)
        return found[0] if len(found) == 1 else None

    def _own_worktree(
        self, path: str | os.PathLike[str], action: str
    ) -> tuple[Path, str]:
        """The admin dir and branch of one of ultron's worktrees of this repo.

        Raises `GitError` unless `path` is directly in the work folder, registered
        with this repo as a linked worktree (never the main one), marked as ultron's
        by `add_worktree`, and, asked from inside, the top of that same worktree: its
        `.git` file leads to the admin dir the repo has for it.
        """
        if not _is_inside(path, self.work_folder):
            raise GitError(f"refusing to {action} outside the work folder: {path}")
        refusal = f"refusing to {action}: {path} isn't one of ultron's worktrees"
        if not self._in_slot(path):
            raise GitError(refusal)
        listed = [p for p, _branch in self.worktrees()[1:]]
        if not any(_same_path(path, p) for p in listed):
            raise GitError(f"{refusal} (not a linked worktree of {self.repo})")
        admin = self._admin_dir(path)
        branch = _read_marker(admin) if admin is not None else None
        if admin is None or branch is None:
            raise GitError(f"{refusal} (ultron didn't create it)")
        found = _git(
            ["rev-parse", "--show-toplevel", "--absolute-git-dir", "--git-common-dir"],
            path,
            ok=(0, 128),
        )
        lines = found.stdout.splitlines()
        if found.returncode != 0 or len(lines) != 3:
            raise GitError(f"{refusal} ({found.stderr.strip() or 'not a worktree'})")
        top, git_dir, common = lines[0], lines[1], _absolute(lines[2], Path(path))
        if not _same_path(top, path) or not _same_path(common, self.common_dir):
            raise GitError(f"{refusal} (it belongs to another checkout)")
        if not _same_path(git_dir, admin):
            raise GitError(f"{refusal} (its .git file points at {git_dir})")
        return admin, branch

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
            try:
                admin = self._admin_dir(path)
                if admin is None:
                    raise GitError(f"can't find git's admin dir for {path}")
                _write_marker(admin, branch)
            except BaseException:
                self._undo_add(path, branch)
                raise
        return path

    def _undo_add(self, path: Path, branch: str) -> None:
        """Best effort: take back a worktree `add_worktree` couldn't mark as ultron's.

        The checkout is fresh, so a plain `worktree remove` works, and `branch -d`
        drops the new branch (it holds no commits of its own).
        """
        for args in (
            ["worktree", "remove", os.fspath(path)],
            ["worktree", "prune"],
            ["branch", "-d", branch],
        ):
            try:
                _git(args, self.repo)
            except GitError:
                pass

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
        """Stage and commit exactly `paths` in one of ultron's worktrees; return the sha.

        Git runs with that worktree's admin dir pinned, and only while the worktree is
        on the branch `add_worktree` created it for.
        """
        if not paths:
            raise ValueError("commit needs at least one path")
        if not message.strip():
            raise ValueError("commit needs a message")
        _check_identity(author)
        with self._lock:
            admin, branch = self._own_worktree(worktree, "commit")

            def pinned(
                args: list[str], input: str | None = None
            ) -> subprocess.CompletedProcess[str]:
                return _git(
                    args, worktree, input=input, git_dir=admin, work_tree=worktree
                )

            head = pinned(["rev-parse", "--symbolic-full-name", "HEAD"]).stdout.strip()
            if head != f"refs/heads/{branch}":
                on = head if head.startswith("refs/") else "a detached HEAD"
                raise GitError(
                    f"refusing to commit: {worktree} is on {on}, "
                    f"not refs/heads/{branch}, the branch ultron created it for"
                )
            pinned(["add", "--", *paths])
            pinned(
                ["commit", "-q", f"--author={author}", "-F", "-", "--", *paths],
                input=message,
            )
            return self.resolve(f"refs/heads/{branch}")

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
