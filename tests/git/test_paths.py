"""AC5: repo paths with spaces work; work folder paths with spaces are refused."""

from pathlib import Path

import pytest

from ultron.git import GitRepo, PathHasSpaces, check_no_spaces


def test_work_folder_with_space_is_refused(repo: Path) -> None:
    with pytest.raises(PathHasSpaces, match="without spaces"):
        GitRepo(repo, "C:/a b/work")


def test_message_names_the_setting() -> None:
    with pytest.raises(PathHasSpaces, match="work folder"):
        check_no_spaces("/home/x y/work", "work folder")


def test_tab_counts_as_space() -> None:
    with pytest.raises(PathHasSpaces):
        check_no_spaces("/tmp/a\tb", "work folder")


def test_path_without_space_passes(work_folder: Path) -> None:
    check_no_spaces(work_folder, "work folder")


def test_repo_path_with_space_works(gitrepo: GitRepo, repo: Path) -> None:
    assert " " in str(repo)
    assert len(gitrepo.resolve("main")) == 40
