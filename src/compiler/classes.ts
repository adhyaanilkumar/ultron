// AST agents to ClassIR with inheritance resolved (spec 4): class chain, prompt chain (parent first), tools
// (the child's list wins, else inherited), skills/mcps/hooks union (parent first, no duplicates), state merge,
// constructors and the method table (vtable). Rule checks (narrowing, retyping, completeness) are T03's job.
import { GrammarUtils } from "langium";
import type {
  Agent,
  Constructor,
  Expr,
  Interface,
  Method,
  MethodSig,
  Module,
  Setting,
  StateDecl,
  Value,
} from "../language/generated/ast.js";
import type { ClassIR, ConstructorIR, MethodIR, StateIR } from "./ir.js";
import { type Diagnostics, Lowering, paramsOf, schemaOf, typeText } from "./program.js";

type Json = unknown;

export class ClassCompiler {
  private readonly agents = new Map<string, Agent>();
  private readonly interfaces = new Map<string, Interface>();
  private readonly docs = new Set<string>();
  private readonly done = new Map<string, ClassIR>();
  private readonly visiting = new Set<string>();

  constructor(
    private readonly module: Module,
    private readonly pkg: string,
    private readonly diags: Diagnostics,
  ) {
    const fileNames = new Map<string, string>();
    for (const decl of module.decls) {
      if (decl.$type === "Agent") {
        if (this.agents.has(decl.name)) {
          diags.error(
            "duplicate-class",
            `Class ${decl.name} is declared more than once; the first is used.`,
            decl.name,
          );
          continue;
        }
        // Build files are named after the class, and Windows file names ignore case.
        const other = fileNames.get(decl.name.toLowerCase());
        if (other !== undefined) {
          diags.error(
            "class-name-clash",
            `Classes ${other} and ${decl.name} differ only in case, so their build files would collide.`,
            decl.name,
          );
        }
        fileNames.set(decl.name.toLowerCase(), decl.name);
        this.agents.set(decl.name, decl);
      }
      if (decl.$type === "Interface" && !this.interfaces.has(decl.name)) this.interfaces.set(decl.name, decl);
      if (decl.$type === "DocDecl") this.docs.add(decl.name);
    }
  }

  /** One ClassIR per `agent`, in source order. */
  all(): ClassIR[] {
    const out: ClassIR[] = [];
    for (const decl of this.module.decls) {
      if (decl.$type === "Agent" && this.agents.get(decl.name) === decl) out.push(this.resolve(decl));
    }
    return out;
  }

  private resolve(agent: Agent): ClassIR {
    const cached = this.done.get(agent.name);
    if (cached) return cached;
    this.visiting.add(agent.name);
    try {
      const ir = this.build(agent, this.parentOf(agent));
      this.done.set(agent.name, ir);
      return ir;
    } finally {
      this.visiting.delete(agent.name);
    }
  }

  private parentOf(agent: Agent): ClassIR | undefined {
    const name = agent.parent?.$refText;
    if (name === undefined) return undefined;
    const parent = this.agents.get(name);
    if (!parent) {
      this.diags.error("unknown-class", `${agent.name} extends unknown class '${name}'.`, agent.name);
      return undefined;
    }
    if (this.visiting.has(name)) {
      this.diags.error("inheritance-cycle", `${agent.name} extends ${name}, which extends it back.`, agent.name);
      return undefined;
    }
    return this.resolve(parent);
  }

  private build(agent: Agent, parent: ClassIR | undefined): ClassIR {
    const name = agent.name;
    // A private copy: nothing in a child's IR may alias its parent's.
    const base = parent ? structuredClone(parent) : undefined;
    const settings = this.settings(agent);
    const own = (key: string) => settings.get(key);

    const ir: ClassIR = {
      name,
      package: this.pkg,
      abstract: agent.abstract,
      instantiable: !agent.abstract,
      chain: [...(base?.chain ?? []), name],
      implements: union(
        base?.implements ?? [],
        this.expandInterfaces(
          agent.ifaces.map((i) => i.$refText),
          name,
        ),
      ),
      tools: [],
      skills: [],
      mcps: [],
      hooks: [],
      promptChain: [],
      prompt: "",
      state: [],
      constructors: [],
      methods: {},
    };
    if (agent.doc) ir.doc = agent.doc;
    if (base) ir.extends = base.name;

    const model = own("model") ?? base?.model;
    if (typeof model === "string") ir.model = model;
    ir.tools = strings(own("tools") ?? base?.tools ?? [], name, "tools", this.diags);
    ir.skills = union(base?.skills ?? [], strings(own("skills") ?? [], name, "skills", this.diags));
    ir.mcps = union(base?.mcps ?? [], strings(own("mcps") ?? [], name, "mcps", this.diags));
    ir.hooks = union(base?.hooks ?? [], asList(own("hooks")));
    const workspace = own("workspace") ?? base?.workspace;
    if (workspace !== undefined) ir.workspace = workspace;
    const commands = own("commands") ?? base?.commands;
    if (commands !== undefined) ir.commands = stringRecord(commands, name, this.diags);
    for (const key of ["maxTurns", "budget"] as const) {
      const value = own(key) ?? base?.[key];
      if (typeof value === "number") ir[key] = value;
      else if (value !== undefined) this.diags.error("bad-setting", `${name}: ${key} must be a number.`, name);
    }

    const prompt = own("prompt");
    ir.promptChain = [...(base?.promptChain ?? [])];
    if (typeof prompt === "string") ir.promptChain.push({ class: name, text: prompt });
    ir.prompt = ir.promptChain.map((p) => p.text).join("\n\n");

    ir.state = [...(base?.state ?? [])];
    for (const m of agent.members) {
      if (m.$type === "StateDecl" && !ir.state.some((s) => s.name === m.name)) ir.state.push(this.state(m, name));
    }
    this.checkStateFiles(ir.state, name);

    const ctors = agent.members.filter((m): m is Constructor => m.$type === "Constructor");
    if (ctors.length > 0) ir.constructors = ctors.map((c) => this.ctor(c, name));
    else if (base) ir.constructors = structuredClone(base.constructors);
    else ir.constructors = [this.implicitCtor(name)];

    const methods: Record<string, MethodIR> = {};
    for (const [key, m] of Object.entries(base?.methods ?? {})) put(methods, key, m);
    for (const m of agent.members) {
      if (m.$type === "Method") put(methods, m.name, this.method(m, name));
    }
    for (const iface of ir.implements) {
      for (const sig of this.interfaces.get(iface)?.methods ?? []) {
        if (!Object.hasOwn(methods, sig.name)) put(methods, sig.name, this.method(sig, iface));
      }
    }
    ir.methods = methods;
    const missing = Object.values(methods).filter((m) => m.abstract);
    if (!agent.abstract && missing.length > 0) {
      ir.instantiable = false;
      const names = missing.map((m) => `${m.name} (from ${m.definedIn})`).join(", ");
      this.diags.error(
        "missing-implementation",
        `${name} is not abstract but does not implement: ${names}. Implement them or mark ${name} abstract.`,
        name,
      );
    }
    return ir;
  }

  /** Interface names plus their super-interfaces (each once, declared order, supers after their child). */
  private expandInterfaces(names: string[], owner: string): string[] {
    const out: string[] = [];
    const visit = (n: string) => {
      if (out.includes(n)) return;
      const iface = this.interfaces.get(n);
      if (!iface) {
        this.diags.error("unknown-interface", `${owner} implements unknown interface '${n}'.`, owner);
        return;
      }
      out.push(n);
      for (const s of iface.supers) visit(s.$refText);
    };
    for (const n of names) visit(n);
    return out;
  }

  private settings(agent: Agent): Map<string, Json> {
    const out = new Map<string, Json>();
    for (const m of agent.members) {
      if (m.$type !== "Setting") continue;
      const s = m as Setting;
      out.set(s.key, valueJson(s.value, agent.name, this.diags));
    }
    return out;
  }

  /**
   * Two fields of one class (inherited ones included) must not share a file, or have one's file be a folder
   * on the other's path, compared case-insensitively (Windows). A clash between two inherited fields was
   * already reported on the parent, so only fields declared in `owner` are reported.
   */
  private checkStateFiles(state: StateIR[], owner: string): void {
    const taken: { key: string; field: StateIR }[] = [];
    for (const field of state) {
      const key = `${field.access}/${field.path.toLowerCase()}`;
      const hit = taken.find((t) => t.key === key || t.key.startsWith(`${key}/`) || key.startsWith(`${t.key}/`));
      if (hit && field.declaredIn === owner) {
        const where = `${owner}.${field.name}`;
        this.diags.error(
          "state-path-clash",
          `${where}: its file ${field.access}/${field.path} clashes with ${hit.field.declaredIn}.${hit.field.name} (${hit.field.access}/${hit.field.path}); paths are compared ignoring case.`,
          where,
        );
      }
      taken.push({ key, field });
    }
  }

  private state(decl: StateDecl, owner: string): StateIR {
    const where = `${owner}.${decl.name}`;
    const t = decl.type;
    const md = !t.list && (t.prim === "markdown" || t.prim === "text" || this.docs.has(t.named?.$refText ?? ""));
    const fallback = `${decl.name}${md ? ".md" : ".json"}`;
    const ir: StateIR = {
      name: decl.name,
      access: decl.access as StateIR["access"],
      path: fallback,
      declaredIn: owner,
      type: typeText(t),
      schema: schemaOf(t, this.module, this.diags, where),
    };
    if (decl.path !== undefined) {
      // The parser turns an escape such as backslash-u-0001 into plain letters, so the source text is checked too.
      const raw = GrammarUtils.findNodeForProperty(decl.$cstNode, "path")?.text;
      const escaped = raw?.includes("\\") === true;
      const problem = escaped
        ? "has an escape sequence (a backslash); write the path plainly"
        : statePathProblem(decl.path);
      if (problem) this.diags.error("bad-state-path", `${where}: at ${JSON.stringify(decl.path)} ${problem}.`, where);
      else ir.path = decl.path;
    }
    if (decl.path === undefined || ir.path === fallback) {
      const problem = statePathProblem(fallback);
      if (problem) {
        this.diags.error("bad-state-path", `${where}: its file ${fallback} ${problem}; give it an \`at\` path.`, where);
      }
    }
    const init = decl.init ? valueJson(decl.init, owner, this.diags) : undefined;
    if (typeof init === "string" || typeof init === "number" || typeof init === "boolean") ir.init = init;
    return ir;
  }

  private ctor(c: Constructor, owner: string): ConstructorIR {
    const where = `${owner}.constructor${c.name ? ` ${c.name}` : ""}`;
    const { params, input } = paramsOf(c.params, this.module, this.diags, where);
    return {
      ...(c.name !== undefined ? { name: c.name } : {}),
      ...(c.doc ? { doc: c.doc } : {}),
      params,
      input,
      ...(c.body !== undefined ? { prompt: c.body } : {}),
    };
  }

  private implicitCtor(owner: string): ConstructorIR {
    return { params: [], input: paramsOf([], this.module, this.diags, owner).input };
  }

  private method(m: Method | MethodSig, owner: string): MethodIR {
    const where = `${owner}.${m.name}`;
    const isMethod = m.$type === "Method";
    const abstract = !isMethod || m.abstract;
    const native = isMethod && m.native;
    const prompt = isMethod && !abstract && !native ? m.body : undefined;
    const { params, input } = paramsOf(m.params, this.module, this.diags, where);
    const lower = new Lowering(this.diags, where);
    return {
      name: m.name,
      definedIn: owner,
      abstract,
      native,
      ...(m.doc ? { doc: m.doc } : {}),
      ...(prompt !== undefined ? { prompt } : {}),
      params,
      input,
      output: schemaOf(m.result, this.module, this.diags, `${where} result`),
      ensures: isMethod ? m.ensures.map((e) => lower.expr(e)) : [],
    };
  }
}

/**
 * One path segment: ASCII letters, digits, `_` and `-`, in dot-separated runs. An allowlist, so no
 * whitespace, `%`, `\`, `:`, control characters, leading or trailing dots (Windows strips those), `.` or `..`.
 * Every match also matches a segment of T04's REF_PATTERN, so a vis:// ref can always name the file.
 */
const SAFE_SEGMENT = /^[A-Za-z0-9_-]+(\.[A-Za-z0-9_-]+)*$/;

/** Windows device names: `NUL`, `con.md` and `Aux.tar.gz` all open the device, not a file. */
const DEVICE = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i;

/**
 * Why a state file path is unsafe, or undefined when it is a relative path inside the access dir made of
 * SAFE_SEGMENTs joined by "/", none of them a Windows device name.
 */
export function statePathProblem(path: string): string | undefined {
  if (path.length === 0) return "is empty";
  for (const seg of path.split("/")) {
    if (!SAFE_SEGMENT.test(seg)) {
      return `has the segment ${JSON.stringify(seg)}; segments may use only A-Z, a-z, 0-9, '_', '-' and inner dots`;
    }
    if (DEVICE.test(seg.split(".")[0] ?? "")) return `has the segment "${seg}", a Windows device name`;
  }
  return undefined;
}

function put<T>(record: Record<string, T>, key: string, value: T): void {
  Object.defineProperty(record, key, { value, enumerable: true, writable: true, configurable: true });
}

/** `a` then the items of `b` not already present (compared as JSON), each once. */
function union<T>(a: readonly T[], b: readonly T[]): T[] {
  const out: T[] = [];
  const seen = new Set<string>();
  for (const item of [...a, ...b]) {
    const key = JSON.stringify(item);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(item);
  }
  return out;
}

function asList(value: Json): Json[] {
  if (value === undefined) return [];
  return Array.isArray(value) ? value : [value];
}

function strings(value: Json, owner: string, key: string, diags: Diagnostics): string[] {
  const list = asList(value);
  const out = list.filter((v): v is string => typeof v === "string");
  if (out.length !== list.length) diags.error("bad-setting", `${owner}: ${key} must be a list of strings.`, owner);
  return out;
}

function stringRecord(value: Json, owner: string, diags: Diagnostics): Record<string, string> {
  const out: Record<string, string> = {};
  if (value && typeof value === "object" && !Array.isArray(value)) {
    for (const [k, v] of Object.entries(value)) {
      if (typeof v === "string") put(out, k, v);
      else diags.error("bad-setting", `${owner}: command '${k}' must be a string.`, owner);
    }
  } else {
    diags.error("bad-setting", `${owner}: commands must be an object of name: "command line".`, owner);
  }
  return out;
}

/** A setting value as plain JSON. Variables in a setting read as their name (`workspace: read`). */
function valueJson(value: Value | Expr, owner: string, diags: Diagnostics): Json {
  const node = value as unknown as { $type: string } & Record<string, unknown>;
  switch (node.$type) {
    case "StringLit":
    case "PromptLit":
    case "NumberLit":
      return node.value;
    case "BoolLit":
      return node.value === true;
    case "VarRef":
      return node.name;
    case "ListLit":
      return (node.items as Expr[]).map((i) => valueJson(i, owner, diags));
    case "ObjectLit": {
      const out: Record<string, Json> = {};
      for (const e of node.entries as { name: string; value: Expr }[])
        put(out, e.name, valueJson(e.value, owner, diags));
      return out;
    }
    default:
      diags.error("bad-setting", `${owner}: settings must be literals, lists or objects (got ${node.$type}).`, owner);
      return null;
  }
}
