// T13 acceptance programs (not a test file), appended to DECLS (helpers.ts). helpers-proof.test.ts checks
// that every one parses and compiles with the real T02-T05 code. Developers never edit this file.

/** `parallel for` over xs with an optional `(max: n)`; each iteration calls the held Hold.note. */
export function capProgram(max?: string): string {
  return `program P(xs: text[]) {
  let r = new Hold()
  parallel for x in xs${max === undefined ? "" : ` (max: ${max})`} {
    let y = x
    r.note(x: y)
    r.mark(x: y)
  }
  return "after"
}`;
}

export const P = {
  cap: capProgram(),
  cap2: capProgram("2"),
  cap1: capProgram("1"),
  capHuge: capProgram("1000000"),
  capMaxSafe: capProgram("9007199254740991"),
  capUnsafe: capProgram("99999999999999999999"),
  cap0: capProgram("0"),

  /** Five Doer objects made before the loop; one prompt call each (FakeDriver sessions). */
  sessions: `program P(max: number) {
  let ws = [new Doer(), new Doer(), new Doer(), new Doer(), new Doer()]
  let n = 0
  parallel for w in ws (max: 2) {
    w.work(x: "job")
  }
  return "after"
}`,

  /** One object used by every iteration: its calls must take turns, the other work must not. */
  oneObject: `program P(xs: text[]) {
  let r = new Hold()
  let w = new Doer()
  parallel for x in xs (max: 3) {
    r.note(x: x)
    w.work(x: x)
  }
  return "after"
}`,

  /** b raises; every other iteration still runs to its end; the loop then fails. */
  oneFails: `program P(xs: text[]) {
  let r = new Hold()
  parallel for x in xs (max: 2) {
    r.note(x: x)
    if x == "b" { raise CommandFailed(x) }
    r.mark(x: x)
  }
  return "after"
}`,

  /** b and d raise (different kinds). */
  twoFail: `program P(xs: text[]) {
  let r = new Hold()
  parallel for x in xs (max: 4) {
    r.note(x: x)
    if x == "b" { raise CommandFailed("failed-b") }
    if x == "d" { raise Rejected("failed-d") }
    r.mark(x: x)
  }
  return "after"
}`,

  /** The loop failure is caught by an outer try and escalated once. */
  outerTry: `program P(xs: text[]) {
  let r = new Hold()
  let esc = new StubEsc()
  try {
    parallel for x in xs (max: 2) {
      r.note(x: x)
      if x == "b" { raise CommandFailed(x) }
      r.mark(x: x)
    }
  } escalate (e) to esc
  return "after"
}`,

  /** try inside each iteration: b fails both rounds and is escalated; a and c are untouched. */
  innerTry: `program P(xs: text[]) {
  let r = new Hold()
  let esc = new StubEsc()
  parallel for x in xs (max: 3) {
    try (rounds: 2) {
      r.note(x: x)
      r.pair(x: x, y: lastError)
      if x == "b" { raise CommandFailed(x) }
    } escalate (e) to esc
    r.mark(x: x)
  }
  return "after"
}`,

  /** Each iteration has its own object; b's raise must be pinned on b's object, not the last one called. */
  raiseObject: `program P() {
  let ra = new Hold() as "ra"
  let rb = new Hold() as "rb"
  let rc = new Hold() as "rc"
  let esc = new StubEsc()
  let ps = [{ w: ra, x: "a" }, { w: rb, x: "b" }, { w: rc, x: "c" }]
  parallel for p in ps (max: 3) {
    try {
      p.w.note(x: p.x)
      if p.x == "b" { raise CommandFailed(p.x) }
    } escalate (e) to esc
  }
  return "after"
}`,

  empty: `program P(xs: text[]) {
  let r = new Hold()
  parallel for x in xs (max: 2) { r.note(x: x) }
  return "after"
}`,

  /** The body reassigns the collection variable; the loop keeps iterating the list it started with. */
  mutate: `program P(xs: text[]) {
  let r = new Hold()
  parallel for x in xs (max: 3) {
    r.note(x: x)
    xs = ["z"]
  }
  return xs
}`,

  /** Nested loops: outer max 2, inner max 2, prompt calls on a shared-nothing Doer per inner iteration. */
  nestedCalls: `program P(xs: text[], ys: text[]) {
  parallel for x in xs (max: 2) {
    parallel for y in ys (max: 2) {
      let w = new Doer()
      w.work(x: y)
    }
  }
  return "after"
}`,

  /** Nested loops on held natives, to see the caps of both loops at once. */
  nestedHeld: `program P(xs: text[], ys: text[]) {
  let r = new Hold()
  parallel for x in xs (max: 2) {
    parallel for y in ys (max: 2) {
      r.note(x: y)
    }
    r.mark(x: x)
  }
  return "after"
}`,

  /** Calls inside and outside a loop, for SessionCall.iteration. */
  iterCalls: `program P(xs: text[]) {
  let w0 = new Doer()
  w0.work(x: "before")
  parallel for x in xs (max: 3) {
    let w = new Doer()
    w.work(x: x)
  }
  w0.work(x: "after")
  return "after"
}`,

  /** Writers in parallel, each call wrapped in try so a WriteConflict is escalated. */
  writers: `program P(xs: text[], max: number) {
  let esc = new StubEsc()
  parallel for x in xs (max: 2) {
    let w = new Writer()
    try { w.write(x: x) } escalate (e) to esc
  }
  return "after"
}`,

  /** Same with max 1 (iterations one after another): claims still last until the loop ends. */
  writersSeq: `program P(xs: text[]) {
  let esc = new StubEsc()
  parallel for x in xs (max: 1) {
    let w = new Writer()
    try { w.write(x: x) } escalate (e) to esc
  }
  return "after"
}`,

  /** No try: the loop itself fails with WriteConflict. */
  writersBare: `program P(xs: text[]) {
  parallel for x in xs (max: 1) {
    let w = new Writer()
    w.write(x: x)
  }
  return "after"
}`,

  /** One writer object writes twice in one iteration (two calls). */
  writerTwice: `program P(xs: text[]) {
  parallel for x in xs (max: 2) {
    let w = new Writer()
    w.write(x: x)
    w.write(x: x)
  }
  return "after"
}`,

  /** Two loops one after the other write the same file: the second loop is not blocked by the first. */
  twoLoops: `program P(xs: text[]) {
  parallel for x in xs (max: 1) {
    let w = new Writer()
    w.write(x: x)
  }
  parallel for x in xs (max: 1) {
    let w = new Writer()
    w.write(x: x)
  }
  return "after"
}`,

  /** A try around the whole loop reruns it: round 2 may write what round 1 claimed. */
  retryLoop: `program P(xs: text[]) {
  let esc = new StubEsc()
  try (rounds: 2) {
    parallel for x in xs (max: 2) {
      let w = new Writer()
      w.write(x: x)
    }
  } escalate (e) to esc
  return "after"
}`,

  /** A try inside the iteration reruns the call: the same iteration may rewrite its own claimed file. */
  retryInside: `program P(xs: text[]) {
  let esc = new StubEsc()
  parallel for x in xs (max: 2) {
    let w = new Writer()
    try (rounds: 2) { w.write(x: x) } escalate (e) to esc
  }
  return "after"
}`,

  /** Nested writers: inner claims pass up to the outer iteration until the outer loop ends. */
  nestedWriters: `program P(xs: text[], ys: text[]) {
  let esc = new StubEsc()
  parallel for x in xs (max: 1) {
    parallel for y in ys (max: 1) {
      let w = new Writer()
      try { w.write(x: y) } escalate (e) to esc
    }
  }
  return "after"
}`,

  /** HumanGate questions from parallel iterations take turns on one input stream (T14 queue). */
  gates: `program P(xs: text[], s: ref<Doc>) {
  let r = new Hold()
  let g = new HumanGate(name: "owner")
  parallel for x in xs (max: 3) {
    r.note(x: x)
    let d = await approval(s, by: g, ask: x)
    r.pair(x: x, y: d.verdict)
  }
  return "after"
}`,

  /** Two gate questions from different iterations: ids are gate object + iteration path (decision 37). */
  gateIds: `program P(xs: text[], s: ref<Doc>) {
  let g = new StubGate() as "g1"
  let r = new Hold()
  r.mark(x: "outside")
  parallel for x in xs (max: 3) {
    let d = await approval(s, by: g, ask: x)
    r.pair(x: x, y: d.comment)
  }
  return "after"
}`,

  /** Nested: ids carry [i, j]. */
  gateIdsNested: `program P(xs: text[], ys: text[], s: ref<Doc>) {
  let g = new StubGate() as "g1"
  parallel for x in xs (max: 2) {
    parallel for y in ys (max: 2) {
      let d = await approval(s, by: g, ask: y)
    }
  }
  return "after"
}`,
};
