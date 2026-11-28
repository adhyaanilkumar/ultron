// ultron: the agent language (spec 3.2). Departures from the sketch are listed in
// sdlc/v0/tasks/T02/plan.md under "Grammar departures from spec 3.2".
grammar Ultron

entry Module:
    ('package' pkg=QualifiedName)?
    imports+=Import*
    decls+=Decl*;

QualifiedName returns string: ID ('.' ID)*;

// Soft keywords: keywords that may also name a parameter, field, method, variable or argument.
Name returns string:
    ID | 'doc' | 'type' | 'text' | 'markdown' | 'code' | 'number' | 'bool' | 'signal' | 'embedding' | 'uri'
    | 'state' | 'max' | 'rounds' | 'approval' | 'model' | 'tools' | 'skills' | 'mcps' | 'hooks' | 'workspace'
    | 'commands' | 'maxTurns' | 'budget' | 'prompt' | 'to' | 'escalate' | 'main';

// A declaration name. `main` parses here so the checker can refuse it with a hint (T41: `main` is reserved).
DeclName returns string: ID | 'main';

Import: 'import' path=STRING;

Decl: Enum | TypeDecl | DocDecl | Interface | Agent | Program;

type Named = Enum | TypeDecl | DocDecl | Interface | Agent;

Enum:
    doc=DOC_COMMENT? 'enum' name=DeclName '{' values+=Name (',' values+=Name)* ','? '}';

TypeDecl:
    doc=DOC_COMMENT? 'type' name=DeclName '{' fields+=Field* '}';

DocDecl:
    doc=DOC_COMMENT? 'doc' name=DeclName '{' fields+=Field* ('body' ':' body=Primitive)? '}';

Field:
    doc=DOC_COMMENT? name=Name (optional?='?')? ':' type=TypeRef ('=' default=Literal)?;

TypeRef:
    (prim=Primitive
    | 'ref' '<' target=[Named:ID] '>'
    | 'blob' '<' mime=STRING '>'
    | named=[Named:ID])
    (list?='[' ']')?;

Primitive returns string:
    'text' | 'markdown' | 'code' | 'number' | 'bool' | 'signal' | 'embedding' | 'uri';

Interface:
    doc=DOC_COMMENT? 'interface' name=DeclName
    ('extends' supers+=[Interface:ID] (',' supers+=[Interface:ID])*)?
    '{' methods+=MethodSig* '}';

MethodSig:
    doc=DOC_COMMENT? name=Name '(' (params+=Param (',' params+=Param)*)? ')' '->' result=TypeRef;

Param:
    doc=DOC_COMMENT? name=Name (optional?='?')? ':' type=TypeRef;

Agent:
    doc=DOC_COMMENT? (abstract?='abstract')? 'agent' name=DeclName
    ('extends' parent=[Agent:ID])?
    ('implements' ifaces+=[Interface:ID] (',' ifaces+=[Interface:ID])*)?
    '{' members+=Member* '}';

Member: Setting | StateDecl | Constructor | Method;

Setting:
    key=('model' | 'tools' | 'skills' | 'mcps' | 'hooks' | 'workspace' | 'commands' | 'maxTurns' | 'budget' | 'prompt')
    ':' value=Value;

Value: Literal | ListLit | ObjectLit;

StateDecl:
    doc=DOC_COMMENT? access=('public' | 'protected' | 'private') 'state' name=Name ':' type=TypeRef
    ('at' path=STRING)? ('=' init=Literal)?;

Constructor:
    doc=DOC_COMMENT? 'constructor' name=Name? '(' (params+=Param (',' params+=Param)*)? ')' body=PROMPT?;

Method:
    doc=DOC_COMMENT? (abstract?='abstract' | native?='native' | override?='override')?
    name=Name '(' (params+=Param (',' params+=Param)*)? ')' '->' result=TypeRef
    ('ensures' ensures+=Expr (',' ensures+=Expr)*)?
    body=PROMPT?;

// The entry point (T41): `main(params) { ... }`, or the old form `program Name(params) { ... }`. A `main` entry's
// name is `main`; the checker allows one entry point per file.
Program:
    doc=DOC_COMMENT? ('program' name=ID | name='main') '(' (params+=Param (',' params+=Param)*)? ')'
    '{' binds+=Bind* fns+=Fn* body+=Stmt* '}';

Bind: 'bind' iface=[Interface:ID] 'to' cls=[Agent:ID];

Fn:
    'fn' name=Name '(' (params+=Param (',' params+=Param)*)? ')' ('->' result=TypeRef)? body=Block;

Block: '{' {infer Block} stmts+=Stmt* '}';

Stmt: Let | Assign | If | While | For | Match | Try | Raise | Return | ExprStmt;

Let: 'let' name=Name (':' type=TypeRef)? '=' value=Expr;
Assign: target=Name '=' value=Expr;
If: 'if' cond=Expr then=Block ('else' otherwise=(Block | If))?;
While: 'while' cond=Expr body=Block;
For:
    (parallel?='parallel')? 'for' item=Name 'in' coll=Path
    ('(' 'max' ':' max=INT ')')? body=Block;
Match: 'match' subject=Expr '{' cases+=Case+ '}';
Case: (value=CaseLabel | default?='_') '=>' body=Block;
// A case label is a bare enum value or a qualified one (`Verdict.approve`, decision 38).
CaseLabel returns string: Name ('.' Name)?;
Try:
    'try' ('(' 'rounds' ':' rounds=INT ')')? body=Block
    'escalate' '(' err=Name ')' 'to' target=Expr handler=Block?;
Raise: 'raise' kind=ID '(' message=Expr ')';
Return: 'return' {infer Return} value=Expr?;
ExprStmt: expr=Expr;

// Expressions (decision 23). Precedence low to high: or, and, not, comparisons (one level), unary minus,
// member/call. Binary operators loop, so they are left-associative. `and`, `or`, `not` are reserved words.
// `Expr` inlines the head of every level and runs the operator loops from high to low precedence, so the
// common path (no operator) is two rule calls deep: `Expr` then `Postfix`. Each nesting level of
// `new X(a: new X(...))` costs the parser stack, and the nesting limit (parse.ts) must still fit.
// The level rules below parse right operands only.
Expr:
    ({infer Unary} op='not' operand=Not | {infer Unary} op='-' operand=Postfix | Postfix)
    ({infer Binary.left=current} op=CompareOp right=Neg)*
    ({infer Binary.left=current} op='and' right=Not)*
    ({infer Binary.left=current} op='or' right=And)*;

And infers Expr:
    Not ({infer Binary.left=current} op='and' right=Not)*;

// `not` stacks (`not not a`); its operand is a comparison or another `not`.
Not infers Expr:
    {infer Unary} op='not' operand=Not | Compare;

Compare infers Expr:
    Neg ({infer Binary.left=current} op=CompareOp right=Neg)*;

CompareOp returns string: '==' | '!=' | '<' | '<=' | '>' | '>=';

// Unary minus does not stack: `--1` is an error, `-(-1)` is fine.
Neg infers Expr:
    {infer Unary} op='-' operand=Postfix | Postfix;

// Primary alternatives are inlined (one rule call less per nesting level). `( Expr )` is transparent.
Postfix infers Expr:
    ('(' Expr ')' | New | Approval | Exec | FnCall | Literal | ObjectLit | ListLit | VarRef) (
        {infer Call.receiver=current} '.' method=Name '(' args=NamedArgs? ')'
        | {infer Access.receiver=current} '.' member=Name
    )*;

// A `for` collection is a variable or member path only, so `(max: n)` after it is never call args.
Path infers Expr:
    VarRef ({infer Access.receiver=current} '.' member=Name)*;

New: 'new' cls=[Named:ID] ('.' factory=Name)? '(' args=NamedArgs? ')' ('as' id=STRING)?;
Approval: 'await' 'approval' '(' subject=Expr (',' args=NamedArgs)? ')';
Exec: 'exec' '(' args=NamedArgs ')';
// Free function call: a program `fn` (named args) or a predicate such as exists(x) / valid(x) (positional).
FnCall: fn=Name '(' (args=NamedArgs | positional+=Expr (',' positional+=Expr)*)? ')';
NamedArgs: args+=NamedArg (',' args+=NamedArg)*;
NamedArg: name=Name ':' value=Expr;
VarRef: name=Name;

Literal: StringLit | PromptLit | NumberLit | BoolLit;
StringLit: value=STRING;
PromptLit: value=PROMPT;
NumberLit: value=(DECIMAL | INT);
BoolLit: value?='true' | {infer BoolLit} 'false';
ListLit: '[' {infer ListLit} (items+=Expr (',' items+=Expr)* ','?)? ']';
ObjectLit: '{' {infer ObjectLit} (entries+=Entry (',' entries+=Entry)* ','?)? '}';
Entry: name=Name ':' value=Expr;

// Terminals: order matters (first match wins), so PROMPT precedes STRING and DOC_COMMENT precedes SL_COMMENT.
hidden terminal WS: /\s+/;
terminal PROMPT: /"""[\s\S]*?"""/;
terminal DOC_COMMENT: /\/\/\/[^\n\r]*(\r?\n[ \t]*\/\/\/[^\n\r]*)*/;
hidden terminal SL_COMMENT: /\/\/[^\n\r]*/;
terminal ID: /[_a-zA-Z][\w]*/;
terminal DECIMAL returns number: /[0-9]+\.[0-9]+/;
terminal INT returns number: /[0-9]+/;
terminal STRING: /"(\\.|[^"\\\r\n])*"/;
