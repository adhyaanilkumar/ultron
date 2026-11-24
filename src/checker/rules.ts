// The Vision checker's rules (spec 3.1-3.3, 4, 5.1). Plain TypeScript over the AST: cross-references are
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
const BASH = /^\s*bash\s*(?:$|[(:])/i;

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
    this.duplicates(decls, (d) => [str(d, "name"), propPos(d, "name")], "declaration");
    this.checkCycles(decls);
    for (const d of decls) {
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
      seen.add(c);
      out.push(c);
    }
    this.chains.set(a, out);
    return out;
  }

  /** True when following `extends` from the class leads back to it. */
  private onCycle(a: Node): boolean {
    const c = this.chain(a);
    const last = c[c.length - 1];
    return !!last && this.parentOf(last) === a;
  }

  private members(a: Node, type: string): Node[] {
    return arr(a, "members").filter((m) => m.$type === type);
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
    const out = new Set<Node>();
    for (const c of this.chain(a)) {
      for (const r of refs(c, "ifaces")) {
        const i = this.resolve(r, "Interface");
        if (i) for (const x of this.superClosure(i)) out.add(x);
      }
    }
    const list = [...out];
    this.ifaceMemo.set(a, list);
    return list;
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

  /** The `tools:` setting of a class and its string items (undefined items when the value is not a list). */
  private tools(a: Node): { setting: Node; items: Node[] | undefined } | undefined {
    const setting = this.members(a, "Setting").find((s) => str(s, "key") === "tools");
    if (!setting) return undefined;
    const value = obj(setting, "value");
    if (!is(value, "ListLit")) return { setting, items: undefined };
    return { setting, items: arr(value, "items") };
  }

  private toolName(item: Node): string | undefined {
    if (!is(item, "StringLit")) return undefined;
    const v = str(item, "value");
    return v?.startsWith('"') && v.endsWith('"') && v.length >= 2 ? v.slice(1, -1) : v;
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
    const own = this.tools(a);
    for (const item of own?.items ?? []) {
      if (BASH.test(this.toolName(item) ?? "")) {
        this.report("bash-forbidden", nodePos(item), `Class '${name}' lists Bash; no class may use Bash in V0.`);
      }
    }
    if (own?.items && parent) {
      let inherited: { setting: Node; items: Node[] | undefined } | undefined;
      for (const c of this.chain(parent)) {
        inherited = this.tools(c);
        if (inherited) break;
      }
      if (inherited?.items) {
        const allowed = new Set(inherited.items.map((i) => this.toolName(i)));
        const extra = own.items.map((i) => this.toolName(i)).filter((t) => t !== undefined && !allowed.has(t));
        if (extra.length > 0) {
          this.report(
            "tools-widened",
            propPos(own.setting, "key"),
            `Class '${name}' widens its parent's tools with ${extra.join(", ")}; a child may only narrow tools.`,
          );
        }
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
    const table = new Map<string, Node>();
    for (const c of [...this.chain(a)].reverse()) {
      for (const m of this.members(c, "Method")) {
        const mName = str(m, "name");
        if (mName) table.set(mName, m);
      }
    }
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
    for (const prm of this.params(p)) scope.define(str(prm, "name"), this.tyOf(obj(prm, "type")));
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
      for (const prm of this.params(f)) fnScope.define(str(prm, "name"), this.tyOf(obj(prm, "type")));
      this.checkTypeRef(obj(f, "result"));
      this.block(obj(f, "body"), { scope: fnScope, fns });
    }
    this.stmts(arr(p, "body"), { scope: new Scope(scope), fns });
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
        ctx.scope.define(str(s, "name"), declared ? this.tyOf(declared) : value);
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
        this.block(obj(s, "body"), ctx, (sc) => sc.define(str(s, "item"), item));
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
        this.block(obj(s, "handler"), ctx, (sc) => sc.define(str(s, "err"), errTy));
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
      for (const c of cases) {
        const v = str(c, "value");
        if (v === undefined) continue;
        if (!values.includes(v)) {
          this.report("unknown-name", propPos(c, "value"), `'${v}' is not a value of enum ${str(e, "name")}.`);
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
    return { k: "decl", decl: cls };
  }

  private fnCall(e: Node, ctx: Ctx): Ty {
    const name = str(e, "fn") ?? "";
    const positional = arr(e, "positional");
    for (const p of positional) this.expr(p, ctx);
    this.namedArgs(e, "args", ctx);
    if (PREDICATES.has(name)) return prim("bool");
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
