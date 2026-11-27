# T29 file identity on ReFS drives

**Status:** parked
**Added:** 2026-11-27, owner (wave 10 review)

## Problem
T29 decides that a user's file is the prelude `std/core.ult` by real file identity: the same device and inode, or the same real path. The code only guards an inode of 0. On ReFS (Windows 11 Dev Drive) a 64-bit file id is not guaranteed to be unique, and FAT has no stable ids. A clash would make a different file count as core, so a copy's duplicate declarations would be hidden. Not measurable on the owner's machine (NTFS `C:` only). The spec is silent.

## Idea
Require more than the id to match: compare size and a content hash (or the real path) as well, only when the ids match. Needs a failing unit test with a fake `stat` that returns equal ids for two different files.

## Open questions
1. Is anyone going to run ultron on a Dev Drive or a FAT or network volume? If not, this stays parked.
