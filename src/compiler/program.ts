// AST statements and expressions to StmtIR / ExprIR (spec 3.2, 4). Desugars gates:
// `await approval(s, by: g, ask: q)` becomes `g.approve(subject: s, ask: q)`.
import type {
  Approval,
  Block,
  Expr,
  Fn,
  If,
  Module,
  NamedArgs,
  Param,
  Program,
  Stmt,
  TypeRef,
} from "../language/generated/ast.js";
import type { ArgIR, CompileDiagnostic, ExprIR, FnIR, JsonSchema, ParamIR, ProgramIR, StmtIR } from "./ir.js";
import { SchemaError, typeRefSchema } from "./schema.js";

/** Collects diagnostics for one compile; `where` names the class, method or program being compiled. */
export class Diagnostics {
  readonly list: CompileDiagnostic[] = [];

  warn(code: string, message: string, name?: string): void {
    this.list.push(
      name === undefined ? { severity: "warning", code, message } : { severity: "warning", code, message, name },
    );
  }

  error(code: string, message: string, name?: string): void {
    this.list.push(
      name === undefined ? { severity: "error", code, message } : { severity: "error", code, message, name },
    );
  }
}

/** `text`, `ref<Doc>`, `blob<"image/png">`, `Summary[]`: the source spelling of a type. */
export function typeText(ref: TypeRef): string {
  let base: string;
  if (ref.prim !== undefined) base = ref.prim;
  else if (ref.target !== undefined) base = `ref<${ref.target.$refText}>`;
  else if (ref.mime !== undefined) base = `blob<${JSON.stringify(ref.mime)}>`;
  else base = ref.named?.$refText ?? "?";
  return ref.list ? `${base}[]` : base;
}

/** A standalone T04 validate-mode schema, or `{}` plus a diagnostic when the type is bad. */
export function schemaOf(ref: TypeRef, module: Module, diags: Diagnostics, where: string): JsonSchema {
  try {
    return typeRefSchema(ref, module);
  } catch (err) {
    if (!(err instanceof SchemaError)) throw err;
    diags.error(err.code, `${where}: ${err.message}`, where);
    return {};
  }
}

/** Param IRs plus a closed object schema of them, with every `$defs` entry hoisted to its root. */
export function paramsOf(
  params: Param[],
  module: Module,
  diags: Diagnostics,
  where: string,
): { params: ParamIR[]; input: JsonSchema } {
  const out: ParamIR[] = [];
  const properties: Record<string, JsonSchema> = {};
  const required: string[] = [];
  const defs: Record<string, JsonSchema> = {};
  let dialect: unknown;
  for (const p of params) {
    const schema = schemaOf(p.type, module, diags, `${where}(${p.name})`);
    out.push({ name: p.name, optional: p.optional, schema });
    const { $schema, $defs, ...rest } = structuredClone(schema);
    dialect ??= $schema;
    for (const [name, def] of Object.entries(($defs ?? {}) as Record<string, JsonSchema>)) defs[name] = def;
    if (p.doc) rest.description = p.doc;
    Object.defineProperty(properties, p.name, { value: rest, enumerable: true, writable: true, configurable: true });
    if (!p.optional) required.push(p.name);
  }
  const input: JsonSchema = {};
  input.$schema = dialect ?? "https://json-schema.org/draft/2020-12/schema";
  input.type = "object";
  input.properties = properties;
  input.required = required;
  input.additionalProperties = false;
  const names = Object.keys(defs).sort();
  if (names.length > 0) input.$defs = Object.fromEntries(names.map((n) => [n, defs[n]]));
  return { params: out, input };
}

export function compileProgram(program: Program, module: Module, diags: Diagnostics): ProgramIR {
  const where = program.name;
  const lower = new Lowering(diags, where);
  const { params, input } = paramsOf(program.params, module, diags, where);
  return {
    name: program.name,
    params,
    input,
    binds: program.binds.map((b) => ({ interface: b.iface.$refText, class: b.cls.$refText })),
    fns: program.fns.map((fn) => compileFn(fn, module, diags, lower, where)),
    body: lower.stmts(program.body),
  };
}

function compileFn(fn: Fn, module: Module, diags: Diagnostics, lower: Lowering, where: string): FnIR {
  return {
    name: fn.name,
    params: paramsOf(fn.params, module, diags, `${where}.${fn.name}`).params,
    ...(fn.result ? { result: typeText(fn.result) } : {}),
    body: lower.block(fn.body),
  };
}

/** Lowers expressions and statements; unknown node kinds become diagnostics, never throws. */
export class Lowering {
  constructor(
    private readonly diags: Diagnostics,
    private readonly where: string,
  ) {}

  block(block: Block | undefined): StmtIR[] {
    return this.stmts(block?.stmts ?? []);
  }

  stmts(stmts: Stmt[]): StmtIR[] {
    const out: StmtIR[] = [];
    for (const s of stmts) {
      const ir = this.stmt(s);
      if (ir) out.push(ir);
    }
    return out;
  }

  private stmt(s: Stmt): StmtIR | undefined {
    switch (s.$type) {
      case "Let":
        return s.type
          ? { kind: "let", name: s.name, type: typeText(s.type), value: this.expr(s.value) }
          : { kind: "let", name: s.name, value: this.expr(s.value) };
      case "Assign":
        return { kind: "assign", target: s.target, value: this.expr(s.value) };
      case "If":
        return this.ifStmt(s);
      case "While":
        return { kind: "while", cond: this.expr(s.cond), body: this.block(s.body) };
      case "For":
        return {
          kind: "for",
          parallel: s.parallel,
          item: s.item,
          coll: this.expr(s.coll),
          ...(s.max !== undefined ? { max: s.max } : {}),
          body: this.block(s.body),
        };
      case "Match":
        return {
          kind: "match",
          subject: this.expr(s.subject),
          cases: s.cases.map((c) => ({
            ...(c.value !== undefined ? { value: c.value } : {}),
            default: c.default,
            body: this.block(c.body),
          })),
        };
      case "Try":
        return {
          kind: "try",
          ...(s.rounds !== undefined ? { rounds: s.rounds } : {}),
          body: this.block(s.body),
          err: s.err,
          target: this.expr(s.target),
          ...(s.handler ? { handler: this.block(s.handler) } : {}),
        };
      case "Raise":
        return { kind: "raise", error: s.kind, message: this.expr(s.message) };
      case "Return":
        return s.value ? { kind: "return", value: this.expr(s.value) } : { kind: "return" };
      case "ExprStmt":
        return { kind: "expr", expr: this.expr(s.expr) };
      default:
        this.diags.error("unknown-node", `Unsupported statement '${(s as { $type: string }).$type}'.`, this.where);
        return undefined;
    }
  }

  private ifStmt(s: If): StmtIR {
    const ir: StmtIR = { kind: "if", cond: this.expr(s.cond), body: this.block(s.then) };
    if (s.otherwise) {
      ir.else = s.otherwise.$type === "If" ? [this.ifStmt(s.otherwise)] : this.block(s.otherwise);
    }
    return ir;
  }

  expr(e: Expr): ExprIR {
    const node = e as unknown as { $type: string };
    switch (node.$type) {
      case "VarRef":
        return { kind: "var", name: (node as unknown as { name: string }).name };
      case "StringLit":
      case "PromptLit":
      case "NumberLit":
      case "BoolLit": {
        const value = (node as unknown as { value?: string | number | boolean }).value;
        return { kind: "lit", value: node.$type === "BoolLit" ? value === true : (value ?? "") };
      }
      case "ListLit":
        return { kind: "list", items: (node as unknown as { items: Expr[] }).items.map((i) => this.expr(i)) };
      case "ObjectLit":
        return {
          kind: "object",
          entries: (node as unknown as { entries: { name: string; value: Expr }[] }).entries.map((en) => ({
            name: en.name,
            value: this.expr(en.value),
          })),
        };
      case "Call": {
        const call = node as unknown as { receiver: Expr; method: string; args?: NamedArgs };
        return { kind: "call", receiver: this.expr(call.receiver), method: call.method, args: this.args(call.args) };
      }
      case "Access": {
        const acc = node as unknown as { receiver: Expr; member: string };
        return { kind: "access", receiver: this.expr(acc.receiver), member: acc.member };
      }
      case "New": {
        const n = node as unknown as { cls: { $refText: string }; factory?: string; args?: NamedArgs; id?: string };
        return {
          kind: "new",
          class: n.cls.$refText,
          ...(n.factory !== undefined ? { factory: n.factory } : {}),
          args: this.args(n.args),
          ...(n.id !== undefined ? { id: n.id } : {}),
        };
      }
      case "Approval":
        return this.approval(node as unknown as Approval);
      case "Exec":
        return { kind: "exec", args: this.args((node as unknown as { args: NamedArgs }).args) };
      case "FnCall": {
        const f = node as unknown as { fn: string; args?: NamedArgs; positional: Expr[] };
        return { kind: "fn", name: f.fn, args: this.args(f.args), positional: f.positional.map((p) => this.expr(p)) };
      }
      case "Unary": {
        const u = node as unknown as { op: string; operand: Expr };
        return { kind: "unary", op: u.op, operand: this.expr(u.operand) };
      }
      case "Binary": {
        const b = node as unknown as { op: string; left: Expr; right: Expr };
        return { kind: "binary", op: b.op, left: this.expr(b.left), right: this.expr(b.right) };
      }
      default:
        this.diags.error("unknown-node", `Unsupported expression '${node.$type}'.`, this.where);
        return { kind: "lit", value: "" };
    }
  }

  private args(args: NamedArgs | undefined): ArgIR[] {
    return (args?.args ?? []).map((a) => ({ name: a.name, value: this.expr(a.value) }));
  }

  /** `await approval(s, by: g, ...rest)` → `g.approve(subject: s, ...rest)`. */
  private approval(node: Approval): ExprIR {
    const named = this.args(node.args);
    const by = named.find((a) => a.name === "by");
    const rest = named.filter((a) => a.name !== "by");
    if (!by) {
      this.diags.error("approval-without-gate", "await approval(...) needs a gate: add `by: <gate>`.", this.where);
    }
    return {
      kind: "call",
      receiver: by?.value ?? { kind: "var", name: "gate" },
      method: "approve",
      args: [{ name: "subject", value: this.expr(node.subject) }, ...rest],
    };
  }
}
