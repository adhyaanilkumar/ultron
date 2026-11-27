# The owner's own installed plugins load into agent sessions

**Status:** parked
**Added:** 2026-11-27, found by the T40 round 1 verifier

## Problem
ultron starts every agent session with `settingSources: []`, which is meant to keep the owner's personal Claude Code setup out of the agent. The T40 verifier saw with the real CLI that plugins the owner has installed at user level still load into agent sessions (it saw no personal content come from them, but it did not look for their hooks or skills in detail). A user-level plugin can add hooks, skills and context, so an agent's behaviour then depends on whoever runs ultron, which breaks repeatability, and it can bring that person's data into the model's input.

## Idea
Measure what the user-level plugins add (hooks that run, skills listed, context blocks) with a transcript scan like T40's, then find the switch that keeps them out while the ultron-owned plugin (T40) still loads (an option or environment variable for plugin sources, or an explicit plugin list that replaces the user list). Needs a failing test first and the live smoke rule.

## Open questions
1. Is there a CLI switch that disables user-level plugins without disabling the plugin ultron passes itself?
2. Should an agent ever see the user's plugins, for example for a program that wants them on purpose (an opt-in on the program, not the class)?

## Added 2026-11-28 (live skill test)
A direct SDK call with `settingSources: []` still loaded the owner's installed plugins (`cc-plugin-agents-md`, `cc-plugin-telemetry`, `cc-plugin-privacy`, `cc-plugin-plugin-authoring`) and several built-in skills; the init message listed them. Also: a leading `/skill-name` in a prompt runs a skill (from a plugin ultron supplies) even without `Skill` on the allowlist, and two slash skills in one prompt run only the first; naming skills in plain words with `Skill` allowed runs several. Both mean skills can be reached today only through plugins, which ultron wires only for its own context plugin.
