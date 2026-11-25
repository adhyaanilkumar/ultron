// T25 test programs (not a test file), appended to T11's DECLS + CHOICE (helpers.ts). helpers-proof.test.ts
// checks that each one in `P` parses and compiles today; `NEEDS_GRAMMAR` holds the ones that need T25's
// grammar change (a qualified `match` case label) and must parse once T25 is done.
// Written by the independent tester. Developers never edit this file.

export const P = {
  // ------------------------------------------------ item 1: qualified enum values
  qualLet: `program P() {
  let v = Verdict.changes
  return v
}`,
  qualArgs: `program P() {
  fn same(v: Verdict) -> Verdict { return v }
  let r = new Rec()
  let k = new VRec()
  r.note(x: Verdict.reject)
  let t = k.take(v: Verdict.sendBack)
  let f = same(v: Verdict.approve)
  let o = { tone: Tone.formal }
  return { t: t, f: f, o: o }
}`,
  qualMatchSubject: `program P() {
  match Verdict.changes {
    approve => { return "A" }
    changes => { return "C" }
    _ => { return "other" }
  }
}`,
  qualCompare: `program P(v: Verdict) {
  if v == Verdict.reject { return "is reject" }
  return "not reject"
}`,
  qualUnknownValue: `program P() {
  let v = Verdict.nope
  return v
}`,
  qualUnknownEnum: `program P() {
  let v = Nope.approve
  return v
}`,
  ambiguousLet: `program P() {
  let v = approve
  return v
}`,
  ambiguousArg: `program P() {
  let r = new Rec()
  r.note(x: approve)
  return "ok"
}`,
  qualifiedDisambiguates: `program P() {
  return { c: Choice.approve, v: Verdict.approve, s: skip, t: formal }
}`,
  shadowLet: `program P() {
  let formal = "mine"
  return formal
}`,
  shadowParam: `program P(plain: text) {
  return plain
}`,
  shadowFor: `program P(xs: text[]) {
  let last = "none"
  for reject in xs { last = reject }
  return last
}`,
  // ------------------------------------------------ item 2: raisedAs
  raiseUsageBare: `program P() {
  raise UsageLimit("quota hit")
}`,
  raiseUsageTry: `program P() {
  let esc = new StubEsc()
  let out = { kind: "none", raisedAs: "none" }
  try (rounds: 2) {
    raise UsageLimit("quota hit")
  } escalate (e) to esc {
    out = { kind: e.kind, raisedAs: e.raisedAs }
  }
  return out
}`,
  raiseOopsTry: `program P() {
  let esc = new StubEsc()
  try (rounds: 1) {
    raise Oops("custom")
  } escalate (e) to esc
  return "after"
}`,
  raiseRejectedTry: `program P() {
  let esc = new StubEsc()
  try (rounds: 1) {
    raise Rejected("no")
  } escalate (e) to esc
  return "after"
}`,
  raiseRaisedTry: `program P() {
  let esc = new StubEsc()
  try (rounds: 1) {
    raise Raised("plain raised")
  } escalate (e) to esc
  return "after"
}`,
  // ------------------------------------------------ item 3: native call context
  nativeCtx: `program P() {
  let r = new Rec()
  return r.note(x: "hi")
}`,
};

export const NEEDS_GRAMMAR = {
  qualMatchCase: `program P(v: Verdict) {
  match v {
    Verdict.approve => { return "A" }
    Verdict.sendBack => { return "S" }
    _ => { return "other" }
  }
}`,
  qualMatchCaseUnknown: `program P(v: Verdict) {
  match v {
    Verdict.nope => { return "N" }
    _ => { return "other" }
  }
}`,
};
