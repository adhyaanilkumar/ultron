"""Path checks (NFR3: work folders have no spaces in their paths).

T04 has the same check for `ultron.toml`; once both land, one should call the other.
"""

import os
import sys


class PathHasSpaces(ValueError):
    """A path that must not contain spaces does."""


def _example(what: str) -> str:
    if sys.platform == "win32":
        return r"C:\git\.ultron-work" if "work" in what else r"C:\git\.ultron"
    return "~/.ultron-work" if "work" in what else "~/.ultron"


def check_no_spaces(path: str | os.PathLike[str], what: str) -> None:
    """Raise `PathHasSpaces` if `path` contains whitespace.

    `what` names the setting in the message, for example "work folder".
    """
    text = os.fspath(path)
    if any(ch.isspace() for ch in text):
        raise PathHasSpaces(
            f"The {what} path {text!r} contains a space, which some tools can't handle. "
            f"Choose a path without spaces, such as {_example(what)}."
        )
