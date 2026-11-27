// The ultron checker's rules (spec 3.1-3.3, 4, 5.1). Plain TypeScript over the AST: cross-references are
// resolved by their text against the checker's own scope; the Langium linker is never used.
import type { ModuleInfo } from "./modules.js";
import {
  arr,
  flag,
  is,
  keywordPos,
  type Node,
  nodePos,
  obj,
  type Position,
  propPos,
  type RefInfo,
  ref,
  refs,
  str,
  strs,
} from "./pos.js";
import type { Diagnostic } from "./types.js";

const NAMED = ["Enum", "TypeDecl", "DocDecl", "Interface", "Agent"];
const STRINGY = new Set(["text", "markdown", "code", "uri", "embedding", "blob"]);
const COMPARE = new Set(["==", "!=", "<", "<=", ">", ">="]);
/** Free functions that take positional args (spec 3.2 notes). */
const PREDICATES = new Set(["exists", "valid"]);
/** Bash in any spelling the SDK would accept: `Bash`, `bash`, `Bash(npm test)`, `Bash:*`, padded. */
/** Settings whose value must be a flat list of strings. */
const LIST_SETTINGS = new Set(["tools", "skills", "mcps", "hooks"]);
const BASH = /^\s*bash\s*(?:$|[(:])/i;
/** The entry point's name (T41): reserved for it, so no other name in a file may be `main`. */
const MAIN = "main";

type Ty =
  | { k: "unknown" }
  | { k: "prim"; name: string }
  | { k: "decl"; decl: Node }
  | { k: "ref"; decl: Node | undefined }
  | { k: "list"; of: Ty }
  | { k: "enumval"; enums: Node[] };

const UNKNOWN: Ty = { k: "unknown" };
const prim = (name: string): Ty => ({ k: "prim", name });

class Scope {
  private readonly vars = new Map<string, Ty>();
  constructor(private readonly parent?: Scope) {}
  define(name: string | undefined, ty: Ty): void {
    if (name) this.vars.set(name, ty);
  }
  lookup(name: string): Ty | undefined {
    return this.vars.get(name) ?? this.parent?.lookup(name);
  }
}

interface Ctx {
  scope: Scope;
  /** Program `fn`s by name (empty inside agents). */
  fns: Map<string, Node>;
  /** The class whose `ensures` is being checked, if any. */
  agent?: Node;
  /** The program's `bind I to C` pairs (interface -> class), used by `new I(...)`. */
  binds?: Map<Node, Node>;
}

type Kind = { t: "p"; name: string } | { t: "e"; enums: Node[] };

export class Checker {
  readonly diagnostics: Diagnostic[] = [];
  /** Every visible `Named` declaration; the main module's own shadow imported ones. */
  private readonly names = new Map<string, Node>();
  private readonly enumValues = new Map<string, Node[]>();
  private readonly moduleOf = new Map<Node, ModuleInfo>();
  private readonly chains = new Map<Node, Node[]>();
  private readonly closures = new Map<Node, Set<Node>>();
  private readonly ifaceMemo = new Map<Node, Node[]>();
  private readonly memberMemo = new Map<Node, Map<string, Node[]>>();
  private readonly tableMemo = new Map<Node, Map<string, Node>>();

  constructor(
    private readonly main: ModuleInfo,
    imported: ModuleInfo[],
  ) {
    for (const mod of [...imported, main]) {
      for (const d of arr(mod.ast, "decls")) {
        this.moduleOf.set(d, mod);
        const name = str(d, "name");
        if (!name || !is(d, ...NAMED)) continue;
        if (mod === main || !this.names.has(name)) this.names.set(name, d);
      }
    }
    for (const d of this.names.values()) {
      if (!is(d, "Enum")) continue;
      for (const v of strs(d, "values")) {
        const list = this.enumValues.get(v) ?? [];
        if (!list.includes(d)) list.push(d);
        this.enumValues.set(v, list);
      }
    }
  }

  run(): Diagnostic[] {
    const decls = arr(this.main.ast, "decls");
    // A second `main` entry point is reported by entryPoints, not as a duplicate declaration.
    const entry = (d: Node) => is(d, "Program") && str(d, "name") === MAIN;
    this.duplicates(
      decls.filter((d) => !entry(d)),
      (d) => [str(d, "name"), propPos(d, "name")],
      "declaration",
    );
    this.entryPoints(decls);
    this.checkCycles(decls);
    for (const d of decls) {
      if (is(d, ...NAMED)) this.reserved(d, "name", d.$type === "Agent" ? "class" : "type");
      switch (d.$type) {
        case "Enum":
          this.checkEnum(d);
          break;
        case "TypeDecl":
        case "DocDecl":
          this.checkFields(d);
          break;
        case "Interface":
          this.checkInterface(d);
          break;
        case "Agent":
          this.checkAgent(d);
          break;
        case "Program":
          this.checkProgram(d);
          break;
      }
    }
    return this.diagnostics;
  }

  // ---------------------------------------------------------------- reporting and resolution

  private report(code: string, pos: Position, message: string): void {
    this.diagnostics.push({ code, message, line: pos.line, column: pos.column, severity: "error" });
  }

  /** T41: a name `main` other than the entry point is refused, with a one-line hint, at the name's position. */
  private reserved(n: Node | undefined, prop: string, what: string, index?: number): void {
    const v = index === undefined ? str(n, prop) : strs(n, prop)[index];
    if (v !== MAIN) return;
    this.report(
      "reserved-name",
      propPos(n, prop, index),
      `${/^[aeiou]/.test(what) ? "An" : "A"} ${what} may not be named 'main': 'main' is reserved for the entry point; pick another name.`,
    );
  }

  /**
   * T41: the one way a program-scope name is bound (a parameter of the entry point or of a `fn`, `let`, a `for`
   * variable, an `escalate (name)` error variable). The name is judged by the reserved-name rule, then defined.
   * Program code never calls `Scope.define` for a name the user wrote; plan.md lists every binding position.
   */
  private bind(scope: Scope, n: Node, prop: string, what: string, ty: Ty): void {
    this.reserved(n, prop, what);
    scope.define(str(n, prop), ty);
  }

  /** T41: one entry point per file (`main(...)` or `program Name(...)`); a second one names both lines. */
  private entryPoints(decls: Node[]): void {
    const entries = decls.filter((d) => is(d, "Program"));
    const first = entries[0];
    if (!first) return;
    const label = (d: Node) => (str(d, "name") === MAIN ? "'main'" : `'program ${str(d, "name") ?? "?"}'`);
    const at = nodePos(first);
    for (const other of entries.slice(1)) {
      const pos = nodePos(other);
      this.report(
        "multiple-entry-points",
        pos,
        `A file has exactly one entry point, but ${label(first)} is on line ${at.line} and ${label(other)} on line ${pos.line}; keep one (main or program).`,
      );
    }
  }

  private resolve(r: RefInfo | undefined, ...types: string[]): Node | undefined {
    if (!r) return undefined;
    const d = this.names.get(r.text);
    return d && is(d, ...types) ? d : undefined;
  }

  /** Reports `unknown-type` when the reference names no declaration of the given kinds. */
  private resolveOrReport(r: RefInfo | undefined, what: string, ...types: string[]): Node | undefined {
    if (!r) return undefined;
    const d = this.resolve(r, ...types);
    if (!d) this.report("unknown-type", r.pos, `Unknown ${what} '${r.text}'.`);
    return d;
  }

  /** Reports later duplicates of a name among `items`. */
  private duplicates(items: Node[], key: (n: Node) => [string | undefined, Position], what: string): void {
    const seen = new Set<string>();
    for (const it of items) {
      const [name, pos] = key(it);
      if (!name) continue;
      if (seen.has(name)) this.report("duplicate-name", pos, `Duplicate ${what} '${name}'.`);
      seen.add(name);
    }
  }

  private params(owner: Node): Node[] {
    const ps = arr(owner, "params");
    this.duplicates(ps, (p) => [str(p, "name"), propPos(p, "name")], "parameter");
    for (const p of ps) this.checkTypeRef(obj(p, "type"));
    return ps;
  }

  // ---------------------------------------------------------------- types

  private checkTypeRef(tr: Node | undefined): void {
    if (!tr) return;
    this.resolveOrReport(ref(tr, "target"), "type", ...NAMED);
    this.resolveOrReport(ref(tr, "named"), "type", ...NAMED);
  }

  private tyOf(tr: Node | undefined): Ty {
    if (!tr) return UNKNOWN;
    let t: Ty = UNKNOWN;
    const p = str(tr, "prim");
    if (p) t = prim(p);
    else if (str(tr, "mime") !== undefined) t = prim("blob");
    else if (ref(tr, "target")) t = { k: "ref", decl: this.resolve(ref(tr, "target"), ...NAMED) };
    else {
      const d = this.resolve(ref(tr, "named"), ...NAMED);
      if (d) t = { k: "decl", decl: d };
    }
    return flag(tr, "list") ? { k: "list", of: t } : t;
  }

  private typeStr(tr: Node | undefined): string {
    if (!tr) return "?";
    const base =
      str(tr, "prim") ??
      (str(tr, "mime") !== undefined
        ? `blob<${str(tr, "mime")}>`
        : ref(tr, "target")
          ? `ref<${ref(tr, "target")?.text}>`
          : (ref(tr, "named")?.text ?? "?"));
    return flag(tr, "list") ? `${base}[]` : base;
  }

  private signature(m: Node): string {
    const ps = arr(m, "params").map(
      (p) => `${str(p, "name") ?? "?"}${flag(p, "optional") ? "?" : ""}: ${this.typeStr(obj(p, "type"))}`,
    );
    return `(${ps.join(", ")}) -> ${this.typeStr(obj(m, "result"))}`;
  }

  // ---------------------------------------------------------------- declarations

  private checkEnum(e: Node): void {
    const values = strs(e, "values");
    const seen = new Set<string>();
    values.forEach((v, i) => {
      this.reserved(e, "values", "enum value", i);
      if (seen.has(v)) this.report("duplicate-name", propPos(e, "values", i), `Duplicate enum value '${v}'.`);
      seen.add(v);
    });
  }

  private checkFields(d: Node): void {
    const fields = arr(d, "fields");
    this.duplicates(fields, (f) => [str(f, "name"), propPos(f, "name")], "field");
    for (const f of fields) this.checkTypeRef(obj(f, "type"));
  }

  private checkInterface(i: Node): void {
    for (const s of refs(i, "supers")) this.resolveOrReport(s, "interface", "Interface");
    const methods = arr(i, "methods");
    this.duplicates(methods, (m) => [str(m, "name"), propPos(m, "name")], "method");
    for (const m of methods) {
      this.params(m);
      this.checkTypeRef(obj(m, "result"));
    }
  }

  // ---------------------------------------------------------------- classes

  private parentOf(a: Node): Node | undefined {
    return this.resolve(ref(a, "parent"), "Agent");
  }

  /**
   * The class and its ancestors, nearest first; stops before a class already in the chain (a cycle) or at an
   * unknown parent. Iterative and memoized; callers must not mutate the result.
   */
  private chain(a: Node): readonly Node[] {
    const hit = this.chains.get(a);
    if (hit) return hit;
    const out: Node[] = [];
    const seen = new Set<Node>();
    for (let c: Node | undefined = a; c && !seen.has(c); c = this.parentOf(c)) {
      // An ancestor whose chain is known and ends at a root (no cycle) completes this chain in one step.
      const known = this.chains.get(c);
      if (known && this.rooted(known)) {
        out.push(...known);
        break;
      }
      seen.add(c);
      out.push(c);
    }
    this.chains.set(a, out);
    return out;
  }

  /** True when a chain ends at a class with no (known) parent, i.e. it has no cycle. */
  private rooted(chain: readonly Node[]): boolean {
    const last = chain[chain.length - 1];
    return !last || !this.parentOf(last);
  }

  /** True when following `extends` from the class leads back to it. */
  private onCycle(a: Node): boolean {
    const c = this.chain(a);
    const last = c[c.length - 1];
    return !!last && this.parentOf(last) === a;
  }

  private members(a: Node, type: string): Node[] {
    const key = `${type}`;
    let byType = this.memberMemo.get(a);
    if (!byType) {
      byType = new Map();
      this.memberMemo.set(a, byType);
    }
    let list = byType.get(key);
    if (!list) {
      list = arr(a, "members").filter((m) => m.$type === type);
      byType.set(key, list);
    }
    return list;
  }

  /** The interfaces a class declares itself, with their super-interfaces. */
  private ownInterfaces(c: Node, into: Set<Node>): void {
    for (const r of refs(c, "ifaces")) {
      const i = this.resolve(r, "Interface");
      if (i) for (const x of this.superClosure(i)) into.add(x);
    }
  }

  /** Name -> method, root first so overrides win (the class's effective method table). */
  private methodTable(a: Node): ReadonlyMap<string, Node> {
    const hit = this.tableMemo.get(a);
    if (hit) return hit;
    const chain = this.chain(a);
    const rooted = this.rooted(chain);
    let table = new Map<string, Node>();
    for (const c of [...chain].reverse()) {
      if (rooted && this.tableMemo.has(c)) continue;
      const parent = this.parentOf(c);
      const base = rooted && parent ? this.tableMemo.get(parent) : undefined;
      if (base) table = new Map(base);
      for (const m of this.members(c, "Method")) {
        const mName = str(m, "name");
        if (mName) table.set(mName, m);
      }
      if (rooted) this.tableMemo.set(c, table);
    }
    this.tableMemo.set(a, table);
    return table;
  }

  /** The interface and every interface reachable through `extends` (iterative, memoized, cycle-safe). */
  private superClosure(i: Node): ReadonlySet<Node> {
    const hit = this.closures.get(i);
    if (hit) return hit;
    const out = new Set<Node>([i]);
    const stack = [i];
    while (stack.length > 0) {
      const x = stack.pop() as Node;
      for (const s of refs(x, "supers")) {
        const t = this.resolve(s, "Interface");
        if (t && !out.has(t)) {
          out.add(t);
          stack.push(t);
        }
      }
    }
    this.closures.set(i, out);
    return out;
  }

  /** Interfaces implemented by the class or its ancestors, with their super-interfaces. */
  private interfacesOf(a: Node): Node[] {
    const hit = this.ifaceMemo.get(a);
    if (hit) return hit;
    const chain = this.chain(a);
    if (!this.rooted(chain)) {
      // A chain into a cycle: compute directly, memoize only this class.
      const out = new Set<Node>();
      for (const c of chain) this.ownInterfaces(c, out);
      const list = [...out];
      this.ifaceMemo.set(a, list);
      return list;
    }
    // Rooted chain: build each class's list from its parent's, root first (linear in the chain length).
    for (const c of [...chain].reverse()) {
      if (this.ifaceMemo.has(c)) continue;
      const parent = this.parentOf(c);
      const out = new Set<Node>(parent ? this.ifaceMemo.get(parent) : []);
      this.ownInterfaces(c, out);
      this.ifaceMemo.set(c, [...out]);
    }
    return this.ifaceMemo.get(a) ?? [];
  }

  private interfaceMethods(i: Node): Node[] {
    return [...this.superClosure(i)].flatMap((x) => arr(x, "methods"));
  }

  /** `inheritance-cycle`, once per cycle, at the `extends` target of the main module's first class in it. */
  private checkCycles(decls: Node[]): void {
    const covered = new Set<Node>();
    for (const d of decls) {
      if (covered.has(d)) continue;
      if (is(d, "Agent") && this.onCycle(d)) {
        for (const c of this.chain(d)) covered.add(c);
        const target = ref(d, "parent");
        this.report(
          "inheritance-cycle",
          target?.pos ?? propPos(d, "name"),
          `Class '${str(d, "name")}' inherits from itself through ${this.chain(d)
            .map((c) => str(c, "name"))
            .join(" -> ")}.`,
        );
      } else if (is(d, "Interface")) {
        const back = refs(d, "supers").find((s) => {
          const t = this.resolve(s, "Interface");
          return !!t && this.superClosure(t).has(d);
        });
        if (!back) continue;
        for (const x of this.superClosure(d)) if (this.superClosure(x).has(d)) covered.add(x);
        this.report(
          "inheritance-cycle",
          back.pos,
          `Interface '${str(d, "name")}' extends itself through '${back.text}'.`,
        );
      }
    }
  }

  /**
   * Every `tools:` setting of a class, in source order, with its names (undefined names when the value is not
   * a flat string list). A class should have at most one (`duplicate-setting`), but every rule about tools
   * reads all of them, so no line escapes the checks whichever one a later stage keeps (ESC-11).
   */
  private tools(a: Node): { setting: Node; names: string[] | undefined }[] {
    return this.members(a, "Setting")
      .filter((s) => str(s, "key") === "tools")
      .map((setting) => ({ setting, names: this.stringList(obj(setting, "value")) }));
  }

  /**
   * The tools a child of `a` may use: those of the nearest class up the chain that has a `tools:` setting.
   * If that class wrote `tools:` more than once, only the tools every flat list allows (the strictest
   * reading). Undefined when no class up the chain sets tools, or none of the nearest one's lists is flat.
   */
  private allowedTools(a: Node): Set<string> | undefined {
    for (const c of this.chain(a)) {
      const all = this.tools(c);
      if (all.length === 0) continue;
      let allowed: Set<string> | undefined;
      for (const { names } of all) {
        if (!names) continue;
        const prev: Set<string> | undefined = allowed;
        allowed = prev ? new Set(names.filter((n) => prev.has(n))) : new Set(names);
      }
      return allowed;
    }
    return undefined;
  }

  /** The strings of a flat list of string literals, else undefined. */
  private stringList(value: Node | undefined): string[] | undefined {
    if (!is(value, "ListLit")) return undefined;
    const items = arr(value, "items");
    const names = items.map((i) => this.toolName(i));
    return names.every((n): n is string => n !== undefined) ? names : undefined;
  }

  private toolName(item: Node): string | undefined {
    if (!is(item, "StringLit")) return undefined;
    const v = str(item, "value");
    return v?.startsWith('"') && v.endsWith('"') && v.length >= 2 ? v.slice(1, -1) : v;
  }

  /** Every string literal anywhere inside a setting value (lists and objects at any depth; iterative). */
  private stringsIn(value: Node | undefined): Node[] {
    const out: Node[] = [];
    const stack = value ? [value] : [];
    while (stack.length > 0) {
      const n = stack.pop() as Node;
      if (is(n, "StringLit")) out.push(n);
      else if (is(n, "ListLit")) stack.push(...[...arr(n, "items")].reverse());
      else if (is(n, "ObjectLit"))
        stack.push(
          ...arr(n, "entries")
            .map((e) => obj(e, "value"))
            .filter((v): v is Node => !!v)
            .reverse(),
        );
    }
    return out;
  }

  /**
   * Every setting is single-valued: a key written again in the same class body is `duplicate-setting` at the
   * later key. `tools`, `skills`, `mcps`, `hooks` must each be a flat list of strings (every occurrence).
   */
  private checkSettings(a: Node): void {
    const settings = this.members(a, "Setting");
    const seen = new Set<string>();
    for (const setting of settings) {
      const key = str(setting, "key");
      if (!key) continue;
      if (seen.has(key)) {
        this.report(
          "duplicate-setting",
          propPos(setting, "key"),
          `Class '${str(a, "name") ?? "?"}' sets '${key}' more than once; a setting may be written once per class.`,
        );
      }
      seen.add(key);
    }
    for (const setting of settings) {
      const key = str(setting, "key");
      if (!key || !LIST_SETTINGS.has(key)) continue;
      const value = obj(setting, "value");
      if (!this.stringList(value)) {
        this.report(
          "bad-setting",
          nodePos(value ?? setting),
          `'${key}' must be a flat list of strings, e.g. ["Read"].`,
        );
      }
    }
  }

  private findState(a: Node, name: string, from = 0): { state: Node; owner: Node } | undefined {
    for (const c of this.chain(a).slice(from)) {
      const state = this.members(c, "StateDecl").find((s) => str(s, "name") === name);
      if (state) return { state, owner: c };
    }
    return undefined;
  }

  private findMethod(t: Node, name: string): Node | undefined {
    if (is(t, "Agent")) {
      for (const c of this.chain(t)) {
        const m = this.members(c, "Method").find((x) => str(x, "name") === name);
        if (m) return m;
      }
      for (const i of this.interfacesOf(t)) {
        const m = this.interfaceMethods(i).find((x) => str(x, "name") === name);
        if (m) return m;
      }
      return undefined;
    }
    if (is(t, "Interface")) return this.interfaceMethods(t).find((x) => str(x, "name") === name);
    return undefined;
  }

  private checkAgent(a: Node): void {
    const name = str(a, "name") ?? "?";
    const parentRef = ref(a, "parent");
    if (parentRef) this.resolveOrReport(parentRef, "class", "Agent");
    for (const r of refs(a, "ifaces")) this.resolveOrReport(r, "interface", "Interface");
    // In a cycle the inheritance rules have no root to compare against; inheritance-cycle reports it.
    const parent = this.onCycle(a) ? undefined : this.parentOf(a);

    // Bash (decision 20) and tool narrowing (spec 4).
    this.checkSettings(a);
    const allowed = parent ? this.allowedTools(parent) : undefined;
    for (const own of this.tools(a)) {
      for (const item of this.stringsIn(obj(own.setting, "value"))) {
        if (BASH.test(this.toolName(item) ?? "")) {
          this.report("bash-forbidden", nodePos(item), `Class '${name}' lists Bash; no class may use Bash in V0.`);
        }
      }
      if (!own.names || !allowed) continue;
      const extra = own.names.filter((t) => !allowed.has(t));
      if (extra.length > 0) {
        this.report(
          "tools-widened",
          propPos(own.setting, "key"),
          `Class '${name}' widens its parent's tools with ${extra.join(", ")}; a child may only narrow tools.`,
        );
      }
    }

    // State: no duplicates; same name as an inherited field means same type and access.
    const states = this.members(a, "StateDecl");
    this.duplicates(states, (s) => [str(s, "name"), propPos(s, "name")], "state field");
    for (const s of states) {
      this.checkTypeRef(obj(s, "type"));
      const sName = str(s, "name");
      const inherited = sName && parent ? this.findState(parent, sName) : undefined;
      if (!sName || !inherited) continue;
      const pos = propPos(s, "name");
      const [mine, theirs] = [this.typeStr(obj(s, "type")), this.typeStr(obj(inherited.state, "type"))];
      if (mine !== theirs) {
        this.report("state-retyped", pos, `State '${sName}' is ${theirs} in a parent class; it cannot become ${mine}.`);
      }
      const [acc, parentAcc] = [str(s, "access"), str(inherited.state, "access")];
      if (acc !== parentAcc) {
        this.report(
          "state-access-changed",
          pos,
          `State '${sName}' is ${parentAcc} in a parent class; it cannot become ${acc}.`,
        );
      }
    }

    // Constructors: duplicate factory names; two overloads with the same required-name set are ambiguous.
    const ctors = this.members(a, "Constructor");
    this.duplicates(ctors, (c) => [str(c, "name"), propPos(c, "name")], "constructor");
    const shapes = new Map<string, Node>();
    for (const c of ctors) {
      const ps = this.params(c);
      const required = ps
        .filter((p) => !flag(p, "optional"))
        .map((p) => str(p, "name") ?? "")
        .sort()
        .join(",");
      const earlier = shapes.get(required);
      if (earlier) {
        const pos = str(c, "name") ? propPos(c, "name") : keywordPos(c, "constructor");
        this.report(
          "ambiguous-overload",
          pos,
          `Constructor has the same required parameters (${required || "none"}) as an earlier one.`,
        );
      } else shapes.set(required, c);
    }

    // Methods: duplicates, types, overrides and interface signatures.
    const methods = this.members(a, "Method");
    this.duplicates(methods, (m) => [str(m, "name"), propPos(m, "name")], "method");
    const ifaces = this.interfacesOf(a);
    for (const m of methods) {
      this.params(m);
      this.checkTypeRef(obj(m, "result"));
      this.checkEnsures(a, m);
      const mName = str(m, "name");
      if (!mName) continue;
      const sig = this.signature(m);
      let base: Node | undefined;
      for (const c of parent ? this.chain(parent) : []) {
        base = this.members(c, "Method").find((x) => str(x, "name") === mName);
        if (base) break;
      }
      const expected = [
        ...(base ? [base] : []),
        ...ifaces.flatMap((i) => this.interfaceMethods(i).filter((x) => str(x, "name") === mName)),
      ];
      const differs = expected.find((e) => this.signature(e) !== sig);
      if (flag(m, "override") && expected.length === 0) {
        this.report(
          "override-without-parent",
          propPos(m, "name"),
          `Method '${mName}' is marked override, but no parent class or interface declares it.`,
        );
      } else if (differs) {
        this.report(
          "signature-mismatch",
          propPos(m, "name"),
          `Method '${mName}${sig}' must keep the signature ${this.signature(differs)}.`,
        );
      }
    }

    if (flag(a, "abstract")) return;
    // A concrete class implements every inherited abstract method and every interface method.
    const table = this.methodTable(a);
    const abstract = [...table].filter(([, m]) => flag(m, "abstract")).map(([n]) => n);
    if (abstract.length > 0) {
      this.report(
        "missing-abstract-method",
        propPos(a, "name"),
        `Class '${name}' is not abstract but does not implement ${abstract.join(", ")}.`,
      );
    }
    const missing = new Set<string>();
    for (const i of ifaces) {
      for (const m of this.interfaceMethods(i)) {
        const mName = str(m, "name");
        if (mName && !table.has(mName)) missing.add(mName);
      }
    }
    if (missing.size > 0) {
      this.report(
        "missing-interface-method",
        propPos(a, "name"),
        `Class '${name}' does not implement interface method(s) ${[...missing].join(", ")}.`,
      );
    }
  }

  /** `ensures` sees the method's params and the class's (inherited) state. */
  private checkEnsures(a: Node, m: Node): void {
    const ensures = arr(m, "ensures");
    if (ensures.length === 0) return;
    const scope = new Scope();
    for (const c of [...this.chain(a)].reverse()) {
      for (const s of this.members(c, "StateDecl")) scope.define(str(s, "name"), this.tyOf(obj(s, "type")));
    }
    for (const p of arr(m, "params")) scope.define(str(p, "name"), this.tyOf(obj(p, "type")));
    const ctx: Ctx = { scope, fns: new Map(), agent: a };
    for (const e of ensures) this.expr(e, ctx);
  }

  // ---------------------------------------------------------------- programs

  private checkProgram(p: Node): void {
    const scope = new Scope();
    for (const prm of this.params(p)) this.bind(scope, prm, "name", "parameter", this.tyOf(obj(prm, "type")));
    const binds = new Map<Node, Node>();
    for (const b of arr(p, "binds")) {
      const iface = this.resolveOrReport(ref(b, "iface"), "interface", "Interface");
      const clsRef = ref(b, "cls");
      const cls = this.resolveOrReport(clsRef, "class", "Agent");
      if (iface && cls && clsRef && !this.interfacesOf(cls).includes(iface)) {
        this.report(
          "bind-not-implemented",
          clsRef.pos,
          `Class '${clsRef.text}' does not implement interface '${str(iface, "name")}', so it cannot be bound to it.`,
        );
      }
      if (iface && cls) binds.set(iface, cls);
    }
    const fns = new Map<string, Node>();
    const fnList = arr(p, "fns");
    this.duplicates(fnList, (f) => [str(f, "name"), propPos(f, "name")], "function");
    for (const f of fnList) {
      const fName = str(f, "name");
      if (fName && !fns.has(fName)) fns.set(fName, f);
    }
    for (const f of fnList) {
      const fnScope = new Scope(scope);
      this.reserved(f, "name", "function");
      for (const prm of this.params(f)) this.bind(fnScope, prm, "name", "parameter", this.tyOf(obj(prm, "type")));
      this.checkTypeRef(obj(f, "result"));
      this.block(obj(f, "body"), { scope: fnScope, fns, binds });
    }
    this.stmts(arr(p, "body"), { scope: new Scope(scope), fns, binds });
  }

  private block(b: Node | undefined, ctx: Ctx, extra?: (s: Scope) => void): void {
    const scope = new Scope(ctx.scope);
    extra?.(scope);
    this.stmts(arr(b, "stmts"), { ...ctx, scope });
  }

  private stmts(list: Node[], ctx: Ctx): void {
    for (const s of list) this.stmt(s, ctx);
  }

  private stmt(s: Node, ctx: Ctx): void {
    switch (s.$type) {
      case "Let": {
        const value = this.expr(obj(s, "value"), ctx);
        const declared = obj(s, "type");
        this.checkTypeRef(declared);
        this.bind(ctx.scope, s, "name", "variable", declared ? this.tyOf(declared) : value);
        return;
      }
      case "Assign": {
        const target = str(s, "target");
        if (target && !ctx.scope.lookup(target)) {
          this.report("unknown-name", nodePos(s), `Unknown variable '${target}'.`);
        }
        this.expr(obj(s, "value"), ctx);
        return;
      }
      case "If": {
        this.expr(obj(s, "cond"), ctx);
        this.block(obj(s, "then"), ctx);
        const other = obj(s, "otherwise");
        if (is(other, "If")) this.stmt(other, ctx);
        else this.block(other, ctx);
        return;
      }
      case "While":
        this.expr(obj(s, "cond"), ctx);
        this.block(obj(s, "body"), ctx);
        return;
      case "For": {
        const coll = this.expr(obj(s, "coll"), ctx);
        const item = coll.k === "list" ? coll.of : UNKNOWN;
        this.block(obj(s, "body"), ctx, (sc) => this.bind(sc, s, "item", "loop variable", item));
        return;
      }
      case "Match":
        this.match(s, ctx);
        return;
      case "Try": {
        this.block(obj(s, "body"), ctx, (sc) => {
          sc.define("lastError", prim("text"));
          sc.define("round", prim("number"));
        });
        this.expr(obj(s, "target"), ctx);
        const escalation = this.names.get("Escalation");
        const errTy: Ty = escalation ? { k: "decl", decl: escalation } : UNKNOWN;
        // `block` runs the binder even when there is no handler block, so the error variable is always judged.
        this.block(obj(s, "handler"), ctx, (sc) => this.bind(sc, s, "err", "error variable", errTy));
        return;
      }
      case "Raise":
        this.expr(obj(s, "message"), ctx);
        return;
      case "Return":
        this.expr(obj(s, "value"), ctx);
        return;
      case "ExprStmt":
        this.expr(obj(s, "expr"), ctx);
        return;
    }
  }

  private match(s: Node, ctx: Ctx): void {
    const subject = this.expr(obj(s, "subject"), ctx);
    const cases = arr(s, "cases");
    const e = subject.k === "decl" && is(subject.decl, "Enum") ? subject.decl : undefined;
    if (e) {
      const values = strs(e, "values");
      const covered = new Set<string>();
      const prefix = `${str(e, "name")}.`;
      for (const c of cases) {
        const label = str(c, "value");
        if (label === undefined) continue;
        // A label may be qualified with the subject's enum (`Verdict.approve`, decision 38).
        const v = label.startsWith(prefix) ? label.slice(prefix.length) : label;
        if (!values.includes(v)) {
          this.report("unknown-name", propPos(c, "value"), `'${label}' is not a value of enum ${str(e, "name")}.`);
        }
        covered.add(v);
      }
      const missing = values.filter((v) => !covered.has(v));
      if (!cases.some((c) => flag(c, "default")) && missing.length > 0) {
        this.report(
          "match-not-exhaustive",
          nodePos(s),
          `match on ${str(e, "name")} misses ${missing.join(", ")}; cover them or add '_'.`,
        );
      }
    }
    for (const c of cases) this.block(obj(c, "body"), ctx);
  }

  // ---------------------------------------------------------------- expressions

  private namedArgs(n: Node, key: string, ctx: Ctx): void {
    for (const a of arr(obj(n, key), "args")) this.expr(obj(a, "value"), ctx);
  }

  private expr(e: Node | undefined, ctx: Ctx): Ty {
    if (!e) return UNKNOWN;
    switch (e.$type) {
      case "StringLit":
      case "PromptLit":
        return prim("text");
      case "NumberLit":
        return prim("number");
      case "BoolLit":
        return prim("bool");
      case "ListLit":
        for (const i of arr(e, "items")) this.expr(i, ctx);
        return { k: "list", of: UNKNOWN };
      case "ObjectLit":
        for (const en of arr(e, "entries")) this.expr(obj(en, "value"), ctx);
        return UNKNOWN;
      case "VarRef":
        return this.varRef(e, ctx);
      case "Unary":
        this.expr(obj(e, "operand"), ctx);
        return str(e, "op") === "-" ? prim("number") : prim("bool");
      case "Binary":
        return this.binary(e, ctx);
      case "New":
        return this.newExpr(e, ctx);
      case "Approval": {
        this.expr(obj(e, "subject"), ctx);
        this.namedArgs(e, "args", ctx);
        const decision = this.names.get("Decision");
        return decision ? { k: "decl", decl: decision } : UNKNOWN;
      }
      case "Exec":
        this.namedArgs(e, "args", ctx);
        return UNKNOWN;
      case "FnCall":
        return this.fnCall(e, ctx);
      case "Call": {
        const recv = this.expr(obj(e, "receiver"), ctx);
        this.namedArgs(e, "args", ctx);
        const t = this.target(recv);
        const name = str(e, "method");
        const m = t && name ? this.findMethod(t, name) : undefined;
        return m ? this.tyOf(obj(m, "result")) : UNKNOWN;
      }
      case "Access":
        return this.access(e, ctx);
      default:
        return UNKNOWN;
    }
  }

  private varRef(e: Node, ctx: Ctx): Ty {
    const name = str(e, "name");
    if (!name) return UNKNOWN;
    const local = ctx.scope.lookup(name);
    if (local) return local;
    const enums = this.enumValues.get(name);
    if (enums) return { k: "enumval", enums };
    this.report("unknown-name", nodePos(e), `Unknown name '${name}'.`);
    return UNKNOWN;
  }

  private binary(e: Node, ctx: Ctx): Ty {
    const left = obj(e, "left");
    const l = this.expr(left, ctx);
    const r = this.expr(obj(e, "right"), ctx);
    const op = str(e, "op") ?? "";
    if (COMPARE.has(op) && this.mismatch(this.kind(l), this.kind(r))) {
      this.report(
        "type-mismatch",
        nodePos(left),
        `Cannot compare ${this.describe(l)} with ${this.describe(r)} using '${op}'.`,
      );
    }
    return prim("bool");
  }

  private kind(t: Ty): Kind | undefined {
    if (t.k === "prim") {
      if (t.name === "number" || t.name === "bool") return { t: "p", name: t.name };
      if (STRINGY.has(t.name)) return { t: "p", name: "string" };
      return undefined;
    }
    if (t.k === "decl" && is(t.decl, "Enum")) return { t: "e", enums: [t.decl] };
    if (t.k === "enumval") return { t: "e", enums: t.enums };
    return undefined;
  }

  private mismatch(a: Kind | undefined, b: Kind | undefined): boolean {
    if (!a || !b) return false;
    if (a.t === "p" && b.t === "p") return a.name !== b.name;
    if (a.t === "e" && b.t === "e") return !a.enums.some((x) => b.enums.includes(x));
    return true;
  }

  private describe(t: Ty): string {
    switch (t.k) {
      case "prim":
        return t.name;
      case "decl":
        return str(t.decl, "name") ?? "?";
      case "enumval":
        return `a value of ${t.enums.map((x) => str(x, "name")).join(" or ")}`;
      default:
        return t.k;
    }
  }

  private newExpr(e: Node, ctx: Ctx): Ty {
    this.namedArgs(e, "args", ctx);
    const cls = this.resolveOrReport(ref(e, "cls"), "type", ...NAMED);
    if (!cls) return UNKNOWN;
    if (is(cls, "Agent") && flag(cls, "abstract")) {
      this.report("abstract-new", nodePos(e), `Cannot create an object of abstract class '${str(cls, "name")}'.`);
    }
    // `new I(...)` constructs the class bound to I in this program (spec 4), so the same rule applies to it.
    const bound = is(cls, "Interface") ? ctx.binds?.get(cls) : undefined;
    if (bound && flag(bound, "abstract")) {
      this.report(
        "abstract-new",
        nodePos(e),
        `'new ${str(cls, "name")}' creates the bound class '${str(bound, "name")}', which is abstract.`,
      );
    }
    return { k: "decl", decl: cls };
  }

  private fnCall(e: Node, ctx: Ctx): Ty {
    const name = str(e, "fn") ?? "";
    const positional = arr(e, "positional");
    for (const p of positional) this.expr(p, ctx);
    this.namedArgs(e, "args", ctx);
    if (PREDICATES.has(name)) return prim("bool");
    if (name === MAIN) {
      this.report(
        "reserved-name",
        propPos(e, "fn"),
        "The entry point 'main' cannot be called: 'main' is reserved for the entry point.",
      );
      return UNKNOWN;
    }
    const fn = ctx.fns.get(name);
    if (!fn) {
      if (name) this.report("unknown-name", propPos(e, "fn"), `Unknown function '${name}'.`);
      return UNKNOWN;
    }
    if (positional.length > 0) {
      this.report(
        "positional-args",
        propPos(e, "fn"),
        `Call '${name}' with named arguments; only ${[...PREDICATES].join(" and ")} take positional ones.`,
      );
    }
    return this.tyOf(obj(fn, "result"));
  }

  /** The declaration whose members a value of type `t` exposes. */
  private target(t: Ty): Node | undefined {
    if (t.k === "decl") return t.decl;
    if (t.k === "ref") return t.decl;
    return undefined;
  }

  private access(e: Node, ctx: Ctx): Ty {
    const recv = this.expr(obj(e, "receiver"), ctx);
    const member = str(e, "member");
    const t = this.target(recv);
    if (!t || !member) return UNKNOWN;
    if (is(t, "Agent")) {
      const found = this.findState(t, member);
      if (!found) return UNKNOWN;
      if (!this.mayRead(found.state, found.owner, ctx)) {
        this.report(
          "access-denied",
          nodePos(e),
          `State '${member}' of class '${str(found.owner, "name")}' is ${str(found.state, "access")} and not readable here.`,
        );
      }
      return this.tyOf(obj(found.state, "type"));
    }
    if (is(t, "TypeDecl", "DocDecl")) {
      const field = arr(t, "fields").find((f) => str(f, "name") === member);
      return field ? this.tyOf(obj(field, "type")) : UNKNOWN;
    }
    return UNKNOWN;
  }

  /** Decision 19: private is the owner's only; protected is readable by subclasses and the same package. */
  private mayRead(state: Node, owner: Node, ctx: Ctx): boolean {
    const access = str(state, "access");
    if (access === "public" || access === undefined) return true;
    const reader = ctx.agent;
    if (access === "private") return reader === owner;
    if (reader && this.chain(reader).includes(owner)) return true;
    const readerPkg = reader ? this.moduleOf.get(reader)?.pkg : this.main.pkg;
    return readerPkg !== undefined && readerPkg === this.moduleOf.get(owner)?.pkg;
  }
}
