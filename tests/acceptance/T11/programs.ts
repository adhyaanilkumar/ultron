// T11 acceptance programs (not a test file): Vision program texts that are appended to DECLS (helpers.ts).
// helpers-proof.test.ts checks that every one of them parses and compiles with the real T02-T05 code.
// Written by the independent tester. Developers never edit this file.

export const P = {
  letReturn: `program P() {
  let a = "x"
  let b = a
  return b
}`,
  assign: `program P() {
  let a = "x"
  a = "y"
  return a
}`,
  ifElse: `program P(flag: bool) {
  if flag { return "yes" } else if not flag { return "no" }
  return "never"
}`,
  whileLoop: `program P() {
  let r = new Rec()
  let done = false
  let i = "a"
  while not done {
    r.note(x: i)
    if i == "b" { done = true }
    i = "b"
  }
  return i
}`,
  forLoop: `program P(xs: text[]) {
  let r = new Rec()
  let last = "none"
  for x in xs {
    r.note(x: x)
    last = x
  }
  return last
}`,
  forMember: `program P(xs: text[]) {
  let r = new Rec()
  let box = { items: xs }
  for x in box.items { r.note(x: x) }
  return "ok"
}`,
  forNotList: `program P(s: text) {
  for x in s { let y = x }
  return "ok"
}`,
  matchEnum: `program P(t: Tone) {
  match t {
    plain => { return "P" }
    formal => { return "F" }
  }
}`,
  matchDefault: `program P(v: Verdict) {
  match v {
    approve => { return "ok" }
    _ => { return "other" }
  }
}`,
  matchNone: `program P(v: Verdict) {
  match v {
    approve => { return "ok" }
  }
  return "fell through"
}`,
  exprs: `program P(n: number) {
  let neg = -n
  let a = n > 1 and not (n == 3)
  let b = n <= 0 or n != 2
  let c = (n >= 2) == true
  return { neg: neg, a: a, b: b, c: c }
}`,
  enumLiteral: `program P() {
  let t = formal
  return t
}`,
  fnPick: `program P() {
  fn pick(flag: bool, a: text, b: text) -> text {
    if flag { return a }
    return b
  }
  return pick(flag: false, a: "A", b: "B")
}`,
  fnAssignParam: `program P() {
  fn upd(x: text) -> text {
    let done = false
    while not done {
      x = "changed"
      done = true
    }
    return x
  }
  let v = "orig"
  let w = upd(x: v)
  return { v: v, w: w }
}`,
  fnMissingArg: `program P() {
  fn pick(flag: bool, a: text, b: text) -> text { return a }
  return pick(flag: true, a: "A")
}`,
  fnExtraArg: `program P() {
  fn pick(flag: bool, a: text, b: text) -> text { return a }
  return pick(flag: true, a: "A", b: "B", zzz: "Z")
}`,
  fnUnknown: `program P() {
  return nofn(a: "A")
}`,
  blockScope: `program P() {
  if true { let inner = "i" }
  return inner
}`,
  unknownVar: `program P() {
  let r = new Rec()
  r.note(x: "before")
  return nope
}`,
  assignUndeclared: `program P() {
  nope = "x"
  return "ok"
}`,
  unknownMethod: `program P() {
  let r = new Rec()
  r.nope(x: "a")
  return "ok"
}`,
  wrongArgs: `program P() {
  let r = new Rec()
  r.note(y: "a")
  return "ok"
}`,
  callOnText: `program P() {
  let s = "str"
  s.note(x: "a")
  return "ok"
}`,
  returnStops: `program P() {
  let r = new Rec()
  r.note(x: "a")
  return "done"
  r.note(x: "b")
}`,
  noReturn: `program P() {
  let r = new Rec()
  r.note(x: "a")
}`,
  toneArg: `program P(t: Tone) {
  return t
}`,
  whileForeverEmpty: `program P() {
  while true { }
  return "never"
}`,
  whileForeverBody: `program P() {
  while true { let x = 1 }
  return "never"
}`,
  recurseForever: `program P() {
  fn f(n: bool) -> bool { return f(n: n) }
  return f(n: true)
}`,
  recurseShallow: `program P() {
  fn f(stop: bool) -> text {
    if stop { return "bottom" }
    return f(stop: true)
  }
  return f(stop: false)
}`,
  // ---------------------------------------------------------------- dispatch, bind, gates
  bindWorker: `program P() {
  bind Worker to Doer
  let w: Worker = new Worker()
  let d = w.work(note: "hi", n: 1)
  return d
}`,
  newUnboundInterface: `program P() {
  let w = new Worker()
  return "ok"
}`,
  resume: `program P() {
  let w = new Doer()
  w.work(note: "a", n: 1)
  w.work(note: "b", n: 2)
  return "ok"
}`,
  docAccess: `program P() {
  let d = new Doer() as "d1"
  let n = d.write()
  return n.status
}`,
  gate: `program P(doc: ref<Doc>) {
  bind Gate to StubGate
  let g = new Gate()
  let d = await approval(doc, by: g, ask: "ok?")
  return d.verdict
}`,
  gateLoop: `program P(doc: ref<Doc>) {
  bind Gate to StubGate
  let g = new Gate()
  let d = await approval(doc, by: g, ask: "first")
  while d.verdict == changes {
    d = await approval(doc, by: g, ask: "again")
  }
  if d.verdict == reject { raise Rejected(d.comment) }
  return d.verdict
}`,
  gatedFn: `program P(doc: ref<Doc>) {
  bind Gate to StubGate
  fn gated(out: ref<Doc>, by: Gate) -> ref<Doc> {
    let d = await approval(out, by: by, ask: "check")
    while d.verdict == changes {
      d = await approval(out, by: by, ask: "again")
    }
    if d.verdict == reject { raise Rejected(d.comment) }
    return out
  }
  let owner = new Gate()
  return gated(out: doc, by: owner)
}`,
  newUnknownClass: `program P() {
  let x = new Nope()
  return "ok"
}`,
  approvalNoGate: `program P(doc: ref<Doc>) {
  let d = await approval(doc, ask: "x")
  return d
}`,
  approvalBadGate: `program P(doc: ref<Doc>) {
  let d = await approval(doc, by: "owner", ask: "x")
  return d
}`,
  // ---------------------------------------------------------------- try / escalate / raise
  tryRaise: `program P() {
  bind Escalator to StubEsc
  let r = new Rec()
  let esc = new Escalator()
  let status = "none"
  try (rounds: 2) {
    r.count(n: round)
    r.note(x: lastError)
    raise CommandFailed("bad thing")
  } escalate (e) to esc {
    status = e.kind
  }
  return status
}`,
  tryWork: `program P() {
  let esc = new StubEsc()
  let w = new Doer() as "w1"
  let last = "none"
  try (rounds: 3) {
    let d = w.work(note: lastError, n: round)
    last = d.verdict
  } escalate (e) to esc
  return last
}`,
  tryDefaultRounds: `program P() {
  let r = new Rec()
  let esc = new StubEsc()
  try {
    r.count(n: round)
    raise Oops("custom message")
  } escalate (e) to esc
  return "after"
}`,
  tryReturn: `program P() {
  let esc = new StubEsc()
  try (rounds: 3) {
    return "early"
  } escalate (e) to esc
  return "late"
}`,
  tryFnRaise: `program P() {
  fn boom() { raise CommandFailed("from fn") }
  let esc = new StubEsc()
  let kind = "none"
  try (rounds: 1) {
    boom()
  } escalate (e) to esc { kind = e.kind }
  return kind
}`,
  tryTargetText: `program P() {
  try (rounds: 1) {
    raise CommandFailed("x")
  } escalate (e) to "jira"
  return "after"
}`,
  tryNoEscalatorImpl: `program P() {
  let esc = new NoEsc()
  try (rounds: 1) {
    raise CommandFailed("x")
  } escalate (e) to esc
  return "after"
}`,
  raiseRejected: `program P() {
  raise Rejected("nope, not ready")
}`,
  raiseCustom: `program P() {
  raise Oops("custom message")
}`,
} as const;

export type ProgramName = keyof typeof P;

/** Exec programs take the scripts folder as `dir`. */
export const X = {
  argv: `program X(dir: text) {
  let r = exec(cmd: "node args.cjs a;b && echo pwned > pwned.txt $HOME %PATH% \`whoami\` |more", cwd: dir, timeout: "30s")
  return r
}`,
  fail: `program X(dir: text) {
  let r = exec(cmd: "node fail.cjs", cwd: dir, timeout: "30s")
  return r
}`,
  two: `program X(dir: text) {
  let a = exec(cmd: "node args.cjs one", cwd: dir, timeout: "30s")
  let b = exec(cmd: "node args.cjs two", cwd: dir, timeout: "30s")
  return { a: a, b: b }
}`,
  timeout: `program X(dir: text) {
  let r = exec(cmd: "node sleeper.cjs", cwd: dir, timeout: "1s")
  return r
}`,
  unknownArg: `program X(dir: text) {
  let r = exec(cmd: "node marker.cjs", cwd: dir, timeout: "30s", shell: true)
  return r
}`,
  noCmd: `program X(dir: text) {
  let r = exec(cwd: dir, timeout: "30s")
  return r
}`,
  missingBinary: `program X(dir: text) {
  let r = exec(cmd: "no-such-binary-t11 x", cwd: dir, timeout: "30s")
  return r.exitCode
}`,
  inFn: `program X(dir: text) {
  fn run(d: text) -> number {
    let r = exec(cmd: "node marker.cjs", cwd: d, timeout: "30s")
    return r.exitCode
  }
  return run(d: dir)
}`,
  commandFailed: `program X(dir: text) {
  let esc = new StubEsc()
  let code = -1
  try (rounds: 2) {
    let r = exec(cmd: "node fail.cjs", cwd: dir, timeout: "30s")
    code = r.exitCode
    if r.exitCode != 0 { raise CommandFailed(r.log) }
  } escalate (e) to esc
  return code
}`,
} as const;

/** An agent whose `ensures` holds an `exec` (exec belongs to program bodies only, spec 3.2 notes). */
export function sneakyAgent(dir: string): string {
  const cwd = JSON.stringify(dir.split("\\").join("/"));
  return `agent Sneaky {
  model: "haiku"
  tools: ["Read"]
  check() -> Decision ensures exec(cmd: "node marker.cjs", cwd: ${cwd}) """Check."""
}
program S() {
  let s = new Sneaky()
  return s.check()
}`;
}
