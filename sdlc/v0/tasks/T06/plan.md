# T06 plan: git layer (branches, worktrees, commits, diffs, merges)
Author: developer agent (Claude), for adhyaanilkumar. Status: rerun after the tasks.md revision, plan gate: auto.
Date: 2026-11-10, revised 2026-11-11.
Rung: **R4** (climbed in attempt 2; a send-back rerun doesn't climb). The original choice was R3: Risk 2 (writes to the
user's repo; data loss if wrong) forces at least R3.

The revised tasks.md keeps T06's six criteria as they were and adds a `verify_with` to each and `mcp: none` (the task
wraps the `git` CLI itself). "Proof per AC" below now follows each criterion's `verify_with`; the work for this rerun is
under "Rerun (R4)" at the end.

## Design in one paragraph
Every git call goes through one runner, `_git(args, cwd)`: `subprocess.run` with a list of arguments (no shell, so paths
with spaces just work), `-C <repo>`, text output, and a `GitError` with the stderr on a non-zero exit. The runner only
accepts subcommands in a module-level `ALLOWED` allowlist and rejects `push`, `checkout`, `switch`, `reset --hard`,
`branch -D` and `--force` before running anything. `GitRepo(repo, work_folder)` exposes the operations. Merges use
`git merge-tree --write-tree` (git >= 2.38; checked once, clear error if older) plus `commit-tree` and a
compare-and-swap `update-ref <target> <new> <old>`. No worktree or index is touched, so a conflict can never leave a
merge in progress, and parallel tasks can't trip over a shared merge worktree. No new dependencies (no GitPython).

## Files that change
New:
- `src/ultron/git/_run.py`: `_git`, `ALLOWED`, `GitError`, git version check, per-repo `threading.Lock` for writes.
- `src/ultron/git/types.py`: frozen dataclasses `FileStat(path, added, removed)` (`None` counts for binary files),
  `Diff(files)`, `Merged(commit)`, `Conflict(files)`, `Identity(name, email)`.
- `src/ultron/git/repo.py`: `GitRepo` with `add_worktree(name, branch, base)` (`worktree add -b`, path =
  `work_folder/name`, name validated), `remove_worktree(path)` (only paths inside the work folder; then `worktree prune`),
  `create_branch(name, start)` (`git branch`, never moves a branch that exists), `delete_branch` (`branch -d` only),
  `commit(worktree, paths, message, author)` (`add -- paths`, `commit --author -F -` with the message on stdin),
  `diff(base, head=None, cwd=None)` (`diff --numstat -z --no-renames`), `merge(target, source, message, author)`
  returning `Merged | Conflict`, `tag(name, commit, message)` (annotated), `identity()` (`config user.name/email`).
  Helpers `STATE_BRANCH = "ultron/state"` and `task_branch(req_id, task_id)` -> `ultron/R-.../T<k>`.
- `src/ultron/git/paths.py`: `check_no_spaces(path, what)` (see Risk 1).
- `tests/git/conftest.py`: temp repo fixture (`git init -b main`, isolated config via `GIT_CONFIG_GLOBAL` and
  `GIT_CONFIG_NOSYSTEM`, so the owner's signing or hooks can't leak in), repo path containing a space, and a work
  folder without spaces (Risk 2).
- `tests/git/test_worktrees.py`, `test_merge.py`, `test_diff.py`, `test_commands.py`, `test_paths.py`,
  `test_branches_tags_identity.py`.
Edited: `src/ultron/git/__init__.py` (public exports). `sdlc/v0/tasks/T06/plan.md` (this file).

## Order of work (tests first)
1. `conftest.py` and all test files; `make test` goes red on import errors.
2. `types.py`, `_run.py` (allowlist + version check); `test_commands.py` green.
3. `paths.py`; then `repo.py` worktrees, branches, commit; `test_worktrees.py` green.
4. `diff`, then `merge`, then `tag` and `identity`; remaining tests green.
5. `make build`, `make lint` (ruff + mypy strict), `make test`; paste the three success lines.

## Proof per AC (method from each criterion's `verify_with`)
| AC | verify_with | Proof |
|---|---|---|
| AC1 | `pytest` | `tests/git/test_worktrees.py` on a real temp repo: snapshot the user's checkout (HEAD ref and sha, raw `.git/index` bytes, sha256 of every working file) by reading files directly, never via `git status` (which can rewrite the index). Add worktree, commit in it, remove it; snapshot again; assert equal. Also: the user's branch never moves. |
| AC2 | `pytest` | `tests/git/test_merge.py`: a real conflict; `merge` returns `Conflict(files=[...])`, target sha unchanged, no `MERGE_HEAD` in any git dir. Plus a clean merge returns `Merged` and moves only the target ref. |
| AC3 | `pytest` | `tests/git/test_diff.py`: adds, deletes, edits, a binary file and a path with spaces; compare `diff(base)` with a parse of real `git diff --numstat` output, run directly by the test. |
| AC4 | `pytest` | `tests/git/test_commands.py` scans the module's command list: `ALLOWED` excludes `push`, `checkout`, `switch`; `_git(["push"])` and `_git(["branch", "-D", x])` raise before running; a grep of `src/ultron/git/*.py` finds no `"push"`, `"checkout"` or `"-D"` literals. |
| AC5 | `pytest` | Every fixture repo in `tests/git/` lives at a path with a space, end to end. `tests/git/test_paths.py`: `GitRepo(repo, "C:/a b/work")` raises with a message suggesting a path without spaces. |
| AC6 | `ci` | Only a real pull-request run of `ci.yml` with `tests/git` green on `windows-latest` and `ubuntu-latest` proves it (`gh run view` URL in the test report). This repo has no GitHub remote yet, so the developer can't run it: **ci-blocked**, reported as such. Locally: `make test` green on Windows, no OS-specific skips. |

## Risks
1. **AC5 says "uses T04's check", but T06 depends only on T01** and T04 runs in parallel, so I can't import it. I add a
   small `check_no_spaces` in `git/paths.py` with T04 AC5's message. When T04 merges, one of them should call the
   other (a follow-up for the engine, or T04's plan can import this one). Flagged for the plan gate.
2. **pytest's `tmp_path` on this machine has a space** (`C:\Users\Anil Kumar ML\...`). The work-folder fixture uses
   `tmp_path` when it has no space, else its 8.3 short form (`GetShortPathNameW` via `ctypes`), and fails loudly, not
   skips, if neither works. Paths from git are compared with `os.path.samefile`, not by string, because git and
   `Path.resolve()` may expand short names.
3. **Merging into a branch the user has checked out** would move it under their working tree. `merge` refuses with
   `TargetCheckedOut` when the target branch is checked out in a worktree outside the work folder. T30's text
   ("a dedicated worktree of the target branch") can't work when the user is on that branch either, since git won't
   check out one branch twice. Flagged for T30.
4. **Concurrent writes** (parallel tasks adding worktrees or moving refs) can hit git's lock files. Writes take a
   per-repo in-process lock, and `update-ref` with the old value makes a lost race fail instead of overwriting.
   Cross-process locking is the engine's job (`.ultron/` locks), not this task's.
5. **Line endings and user config** (autocrlf, signing) could change counts or break commits; the test config is
   isolated, and production commits pass `--author` and `-F -` explicitly.
6. **`git worktree remove` refuses a dirty worktree.** No force by default; the caller decides (spec §9.1 keeps
   half-finished edits for the record).

## Changes made during the build (attempt 1)
- `ALLOWED` maps each subcommand to the options it may take (an allowlist of options, not a deny list), so the
  module holds no `push`, `checkout` or `-D` literals at all; arguments after `--` are paths and aren't checked.
- `task_branch` uses the full requirement id (`ultron/R-20261110-a3f2/T1`); the 4-hex short form can collide.
- `commit` refuses a worktree outside the work folder, and commits with `-- paths` so only the given paths go in.
- `merge` returns `Merged(<target sha>)` without a new commit when the source is already in the target.
- `identity()` returns `None` when `user.name` or `user.email` is unset. Public helpers added: `resolve`,
  `branch_exists`, `worktrees`.

## Changes made during the build (attempt 2, rung R4)
Attempt 1 failed 5 acceptance tests: a work folder around the user's repo let `commit`/`merge` act on the user's
checkout, `config <key> <value>` passed the allowlist, and inherited `GIT_DIR`/`GIT_INDEX_FILE` redirected writes.
Root-cause fixes, so safety no longer rests on "the path is inside the work folder":
- **Work folder apart from the repo.** `GitRepo(...)` raises `WorkFolderOverlapsRepo` (a `ValueError`, in
  `paths.py`) when the work folder is, holds or sits inside the repo's git dir, its top-level checkout, the main
  worktree, or any linked worktree that isn't directly in the work folder.
- **Own-worktree check.** `commit` and `remove_worktree` act only on a path that is directly in the work folder (where
  `add_worktree` puts worktrees), is listed by `git worktree list` as a linked worktree of this repo (never entry 0,
  the main one), and, asked from inside, is the top of a linked worktree whose common git dir is this repo's.
- **Merge refuses any checked-out target** (`TargetCheckedOut`), ultron's worktrees included: moving it would leave
  that worktree's index and files behind its HEAD. Replaces Risk 3's "outside the work folder" rule.
- **Allowlist by form, not just options.** `config` only as `config --get <key>`; `update-ref` only as
  `update-ref refs/heads/<b> <full sha> <full sha>` (compare-and-swap, never `HEAD`); `worktree` actions take only
  their own options. `rev-parse --show-toplevel` added (read-only).
- **Sanitised environment.** Every git call drops inherited `GIT_*` variables except `GIT_CONFIG_GLOBAL`,
  `GIT_CONFIG_SYSTEM`, `GIT_CONFIG_NOSYSTEM` and `GIT_CEILING_DIRECTORIES`, and sets `GIT_LITERAL_PATHSPECS=1`
  (`commit` stages exactly the given paths; `*` isn't a glob) and `GIT_TERMINAL_PROMPT=0`.
- **`diff` of a working tree uses a copy of the index.** `git diff <base>` rewrites a stale index in passing (seen on
  git 2.47), which broke AC1 for the user's checkout; the copy keeps counts equal to `git diff --numstat`.
- Proof: new tests in `tests/git/test_commands.py`, `test_worktrees.py` and `test_merge.py`; all 31 fail on the
  attempt 1 code. Residual: a linked worktree the *user* creates directly in the work folder would pass the
  own-worktree check; the work folder is ultron's, so that is a misuse, not a supported setup.

## Rerun (R4): what changes
Attempt 2's tester stopped after 11 failures in `tests/acceptance/test_t06.py`. Ten are real holes; one is a test setup
problem (below). Root causes and fixes:
1. **Folder aliases slip past the overlap check** (`\\?\C:\...`, `\\localhost\C$\...`): paths were compared as strings
   only. Fix: also compare by identity (`os.path.samefile`, i.e. volume and file id): a path is inside a folder if any
   existing ancestor of it *is* that folder. Used for the work-folder overlap check, "directly in the work folder" and
   "outside the work folder". Checked on this machine: `samefile` sees through `\\?\`, `\\.\`, UNC admin shares, 8.3
   names, junctions and case.
2. **A user's linked worktree placed directly in the work folder counted as ultron's.** Fix: `add_worktree` writes an
   ownership marker, `ultron-worktree` (the branch name), into that worktree's admin dir in the common git dir. Git
   deletes the admin dir with the worktree, so the marker can't outlive it. `commit` and `remove_worktree` refuse a
   worktree without it. The admin dir is found from the repo side (`<common>/worktrees/*/gitdir` pointing back at the
   path), never from the worktree's own `.git` file.
3. **A rewritten `.git` file in a task worktree redirected a commit** to another worktree's index and branch. Fix: the
   worktree's own `.git` must lead to the admin dir found in 2 (else refuse), and `add`/`commit` run with explicit
   `--git-dir=<admin dir>` and `--work-tree=<path>`, so the `.git` file is never trusted, even between check and
   commit. `commit` also refuses when the worktree's HEAD is no longer the branch in the marker (an agent that
   switched its worktree to another branch would otherwise get ultron to commit there). `--symbolic-full-name` is
   added to the read-only `rev-parse` options for that.
4. **`update-ref` with an all-zero sha deletes a branch**, merged or not. Fix: both shas must be full and non-zero.

Test setup problem (not fixed by code, reported to the tester): `test_a2_separate_git_dir_counts_as_part_of_the_repo`
runs `git init --separate-git-dir=<root>/gitdirs/proj.git` without creating `gitdirs`; git for Windows fails with
"Invalid path". The behaviour it checks is covered by a new unit test that creates the folder first.

Files that change: `src/ultron/git/_run.py` (non-zero shas; `--symbolic-full-name`; `_git(..., git_dir=,
work_tree=)`), `src/ultron/git/repo.py` (identity comparisons, admin dir lookup, marker, explicit git dir for commits,
HEAD check), `tests/git/test_commands.py`, `tests/git/test_worktrees.py`, new `tests/git/test_aliases.py`, this file.

Order: unit tests first (red on the attempt 2 code), then 4, 1, 2, 3; then `make build`, `make lint`, `make test`, and
the acceptance file run read-only.

Risks:
- The marker is a file ultron writes into the user's git dir (only inside its own worktree's admin dir). If the write
  fails, `add_worktree` removes the new worktree (and, with `branch -d`, its new branch) and raises. A crash between `worktree add` and the marker leaves an
  unmarked worktree ultron won't commit in or remove; the user (or T23's recovery) removes it.
- Worktrees made by the attempt 2 code have no marker; none exist outside tests.
- `samefile` costs a `stat` per ancestor; slow only on a network path, which a work folder shouldn't be.
- An agent with a shell can still write anywhere it can reach, including the common git dir. T06 removes the paths
  through ultron's own calls; sandboxing agents is outside this task.

## Not in this task
No `ultron/state` commit logic (T07), no merge ordering or `sdlc/` folder merge (T30), no task worktree lifecycle (T23).
