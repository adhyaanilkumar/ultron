# Agent relationships: association, aggregation, dependency (composition dropped)

**Status:** parked
**Added:** 2026-11-27, owner ("Agent relationships we will keep in backlog as of now")

## Problem
The OOP page the owner compared ultron against (algomaster.io "15 must-know OOP concepts") lists four class relationships as items 12-15: association, aggregation, composition and dependency. V0 has none of them as language features. What V0 has today: dependency, which works through typed parameters (a method or `fn` receives the object or a `ref<T>`, see `examples/`); and plain references held by the `program`, which creates every object and makes every call.

## Decisions already taken
- **Composition is dropped** from the language (owner, 2026-11-26): an agent never owns another agent. A researcher on 2026-11-26 agreed it buys nothing here: the frameworks it checked offer delegation and packaging, not lifecycle ownership; only the actor model owns children, and the ultron runtime already does restart. One narrower idea was parked in the researcher's report: a "composite class" whose methods are runtime-run bodies that call private member agents (no nested model calls). It is not filed as an item.
- SDK subagents are not the way to nest agents: they run inside the parent's session, where the runtime cannot enforce contracts, state, encapsulation or the journal.

## What would be left to design (v0.1 or later)
1. **Association and aggregation:** `has:` references between objects (a field holding another object by reference, stored in `object.json`, surviving independently). Needs a rule for what the reference names (an object id, not a copy) and for what happens when the other object is gone.
2. **Dependency:** already works through typed parameters; a language-level form is not needed unless the checker should enforce "depends on an interface, not a class".
3. **Code methods** (agent methods with code bodies that call the object's own prompt methods) would be the natural place for any of the above to be used; they are on the owner's v0.1 list.

## Open questions
- Is aggregation (`has:`) worth a field syntax, or is passing objects through the `program` enough?
- Should the checker warn when a program creates a concrete class where an interface would do (the page's dependency pitfall)?
