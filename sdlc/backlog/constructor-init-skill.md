# Constructor as an `init` skill

**Status:** parked
**Added:** 2026-11-26, owner ("lets keep this in backlog")

## Problem
Two documents disagree on what a constructor runs.
- `CLAUDE.md`, language table, row "Constructor": args validated against a schema, then dirs and template md files created, then an `init` skill.
- `sdlc/v0/spec.md` (what V0 builds): the constructor's prompt runs as the first turn of the object's new session, for example `constructor(tone: Tone) """Remember the tone {{tone}} for all summaries."""`. No skill is involved.

V0 cannot run an `init` skill: skills are compiled into the class but are not passed to the SDK.

## Idea
Once skills are wired to the SDK, let a constructor name a skill to run at init, next to or in place of its prompt.

## Open questions
1. Does the skill replace the constructor prompt, or run with it (and in which order)?
2. How does a constructor name the skill, and how do its args reach the skill?
3. Is the skill inherited or overridden like other class members?
4. Until this is built, should the `CLAUDE.md` row be changed to say "constructor prompt"? (Not changed yet; the owner has not asked for the edit.)

## Depends on
Skills wiring (skills, MCPs and hooks passed to the SDK), which the owner has deferred to v0.1.
