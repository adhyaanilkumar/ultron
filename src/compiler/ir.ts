// Intermediate representation of compiled ultron classes and programs (spec 4, 5.1), with Zod schemas so the
// runtime can check a `.ultron/build/` file before it trusts it.
import { z } from "zod";
import type { JsonSchema } from "./schema.js";

export type { JsonSchema };

export type ExprIR =
  | { kind: "var"; name: string }
  | { kind: "lit"; value: string | number | boolean }
  | { kind: "list"; items: ExprIR[] }
  | { kind: "object"; entries: ArgIR[] }
  | { kind: "call"; receiver: ExprIR; method: string; args: ArgIR[] }
  | { kind: "access"; receiver: ExprIR; member: string }
  | { kind: "new"; class: string; factory?: string; args: ArgIR[]; id?: string }
  | { kind: "fn"; name: string; args: ArgIR[]; positional: ExprIR[] }
  | { kind: "exec"; args: ArgIR[] }
  | { kind: "unary"; op: string; operand: ExprIR }
  | { kind: "binary"; op: string; left: ExprIR; right: ExprIR };

export interface ArgIR {
  name: string;
  value: ExprIR;
}

export interface CaseIR {
  value?: string;
  default: boolean;
  body: StmtIR[];
}

export type StmtIR =
  | { kind: "let"; name: string; type?: string; value: ExprIR }
  | { kind: "assign"; target: string; value: ExprIR }
  | { kind: "if"; cond: ExprIR; body: StmtIR[]; else?: StmtIR[] }
  | { kind: "while"; cond: ExprIR; body: StmtIR[] }
  | { kind: "for"; parallel: boolean; item: string; coll: ExprIR; max?: number; body: StmtIR[] }
  | { kind: "match"; subject: ExprIR; cases: CaseIR[] }
  | { kind: "try"; rounds?: number; body: StmtIR[]; err: string; target: ExprIR; handler?: StmtIR[] }
  | { kind: "raise"; error: string; message: ExprIR }
  | { kind: "return"; value?: ExprIR }
  | { kind: "expr"; expr: ExprIR };

const jsonSchema = z.record(z.string(), z.unknown());

const arg: z.ZodType<ArgIR> = z.lazy(() => z.object({ name: z.string(), value: expr }));

export const ExprIRSchema: z.ZodType<ExprIR> = z.lazy(() =>
  z.discriminatedUnion("kind", [
    z.object({ kind: z.literal("var"), name: z.string() }),
    z.object({ kind: z.literal("lit"), value: z.union([z.string(), z.number(), z.boolean()]) }),
    z.object({ kind: z.literal("list"), items: z.array(expr) }),
    z.object({ kind: z.literal("object"), entries: z.array(arg) }),
    z.object({ kind: z.literal("call"), receiver: expr, method: z.string(), args: z.array(arg) }),
    z.object({ kind: z.literal("access"), receiver: expr, member: z.string() }),
    z.object({
      kind: z.literal("new"),
      class: z.string(),
      factory: z.string().optional(),
      args: z.array(arg),
      id: z.string().optional(),
    }),
    z.object({ kind: z.literal("fn"), name: z.string(), args: z.array(arg), positional: z.array(expr) }),
    z.object({ kind: z.literal("exec"), args: z.array(arg) }),
    z.object({ kind: z.literal("unary"), op: z.string(), operand: expr }),
    z.object({ kind: z.literal("binary"), op: z.string(), left: expr, right: expr }),
  ]),
);
const expr = ExprIRSchema;

export const StmtIRSchema: z.ZodType<StmtIR> = z.lazy(() =>
  z.discriminatedUnion("kind", [
    z.object({ kind: z.literal("let"), name: z.string(), type: z.string().optional(), value: expr }),
    z.object({ kind: z.literal("assign"), target: z.string(), value: expr }),
    z.object({ kind: z.literal("if"), cond: expr, body: z.array(stmt), else: z.array(stmt).optional() }),
    z.object({ kind: z.literal("while"), cond: expr, body: z.array(stmt) }),
    z.object({
      kind: z.literal("for"),
      parallel: z.boolean(),
      item: z.string(),
      coll: expr,
      max: z.number().int().positive().optional(),
      body: z.array(stmt),
    }),
    z.object({
      kind: z.literal("match"),
      subject: expr,
      cases: z.array(z.object({ value: z.string().optional(), default: z.boolean(), body: z.array(stmt) })),
    }),
    z.object({
      kind: z.literal("try"),
      rounds: z.number().int().positive().optional(),
      body: z.array(stmt),
      err: z.string(),
      target: expr,
      handler: z.array(stmt).optional(),
    }),
    z.object({ kind: z.literal("raise"), error: z.string(), message: expr }),
    z.object({ kind: z.literal("return"), value: expr.optional() }),
    z.object({ kind: z.literal("expr"), expr }),
  ]),
);
const stmt = StmtIRSchema;

export const ParamIRSchema = z.object({ name: z.string(), optional: z.boolean(), schema: jsonSchema });
export type ParamIR = z.infer<typeof ParamIRSchema>;

export const MethodIRSchema = z.object({
  name: z.string(),
  definedIn: z.string(),
  abstract: z.boolean(),
  native: z.boolean(),
  doc: z.string().optional(),
  prompt: z.string().optional(),
  params: z.array(ParamIRSchema),
  input: jsonSchema,
  output: jsonSchema,
  ensures: z.array(ExprIRSchema),
});
export type MethodIR = z.infer<typeof MethodIRSchema>;

export const ConstructorIRSchema = z.object({
  name: z.string().optional(),
  doc: z.string().optional(),
  params: z.array(ParamIRSchema),
  input: jsonSchema,
  prompt: z.string().optional(),
});
export type ConstructorIR = z.infer<typeof ConstructorIRSchema>;

export const StateIRSchema = z.object({
  name: z.string(),
  access: z.enum(["public", "protected", "private"]),
  path: z.string(),
  declaredIn: z.string(),
  type: z.string(),
  schema: jsonSchema,
  init: z.union([z.string(), z.number(), z.boolean()]).optional(),
});
export type StateIR = z.infer<typeof StateIRSchema>;

export const ClassIRSchema = z.object({
  name: z.string(),
  package: z.string(),
  doc: z.string().optional(),
  abstract: z.boolean(),
  instantiable: z.boolean(),
  extends: z.string().optional(),
  chain: z.array(z.string()),
  implements: z.array(z.string()),
  model: z.string().optional(),
  tools: z.array(z.string()),
  skills: z.array(z.string()),
  mcps: z.array(z.string()),
  hooks: z.array(z.unknown()),
  workspace: z.unknown().optional(),
  commands: z.record(z.string(), z.string()).optional(),
  maxTurns: z.number().optional(),
  budget: z.number().optional(),
  promptChain: z.array(z.object({ class: z.string(), text: z.string() })),
  prompt: z.string(),
  state: z.array(StateIRSchema),
  constructors: z.array(ConstructorIRSchema),
  methods: z.record(z.string(), MethodIRSchema),
});
export type ClassIR = z.infer<typeof ClassIRSchema>;

export const FnIRSchema = z.object({
  name: z.string(),
  params: z.array(ParamIRSchema),
  result: z.string().optional(),
  body: z.array(StmtIRSchema),
});
export type FnIR = z.infer<typeof FnIRSchema>;

export const ProgramIRSchema = z.object({
  name: z.string(),
  params: z.array(ParamIRSchema),
  input: jsonSchema,
  binds: z.array(z.object({ interface: z.string(), class: z.string() })),
  fns: z.array(FnIRSchema),
  body: z.array(StmtIRSchema),
});
export type ProgramIR = z.infer<typeof ProgramIRSchema>;

export interface Contract {
  class: string;
  tools: string[];
  methods: Record<string, { input: JsonSchema; output: JsonSchema; errors: string[] }>;
}

export interface AgentSkill {
  id: string;
  name: string;
  description: string;
  tags: string[];
  inputModes: string[];
  outputModes: string[];
  /** ultron extension: A2A has no standard schema field. */
  inputSchema: JsonSchema;
  outputSchema: JsonSchema;
}

export interface AgentCard {
  name: string;
  description: string;
  version: string;
  capabilities: { streaming: boolean; pushNotifications: boolean };
  defaultInputModes: string[];
  defaultOutputModes: string[];
  skills: AgentSkill[];
}

export interface CompileDiagnostic {
  severity: "error" | "warning";
  code: string;
  message: string;
  /** The class, method or program the diagnostic is about. */
  name?: string;
}
