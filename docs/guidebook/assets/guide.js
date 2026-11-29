// The ultron guidebook: page layout, syntax colours and pixel art.
//
// index.html holds the text of the book as parts and chapters. This script turns it into A4 sheets:
//   - every <section class="part"> becomes one dark divider sheet;
//   - the blocks of every <article class="chapter"> are poured into sheets, a new sheet when one is full;
//   - code figures get their colours, the contents page and every "see page N" get their page numbers.
// It finishes by resolving window.guideReady with a report that build.mjs reads (sheet count, layout problems).
// Nothing is fetched: fonts are system fonts, and the pixel art is drawn from the grids in this file.
(() => {
  const SVG = "http://www.w3.org/2000/svg";

  // ------------------------------------------------------------------ pixel art

  // A 5x7 bitmap font: digits and capitals. Each glyph is seven rows of five cells.
  const FONT = {
    0: [".###.", "#...#", "#..##", "#.#.#", "##..#", "#...#", ".###."],
    1: ["..#..", ".##..", "..#..", "..#..", "..#..", "..#..", ".###."],
    2: [".###.", "#...#", "....#", "...#.", "..#..", ".#...", "#####"],
    3: [".###.", "#...#", "....#", "..##.", "....#", "#...#", ".###."],
    4: ["...#.", "..##.", ".#.#.", "#..#.", "#####", "...#.", "...#."],
    5: ["#####", "#....", "####.", "....#", "....#", "#...#", ".###."],
    6: ["..##.", ".#...", "#....", "####.", "#...#", "#...#", ".###."],
    7: ["#####", "....#", "...#.", "..#..", ".#...", ".#...", ".#..."],
    8: [".###.", "#...#", "#...#", ".###.", "#...#", "#...#", ".###."],
    9: [".###.", "#...#", "#...#", ".####", "....#", "...#.", ".##.."],
    A: [".###.", "#...#", "#...#", "#####", "#...#", "#...#", "#...#"],
    B: ["####.", "#...#", "#...#", "####.", "#...#", "#...#", "####."],
    C: [".###.", "#...#", "#....", "#....", "#....", "#...#", ".###."],
    D: ["####.", "#...#", "#...#", "#...#", "#...#", "#...#", "####."],
    E: ["#####", "#....", "#....", "####.", "#....", "#....", "#####"],
    F: ["#####", "#....", "#....", "####.", "#....", "#....", "#...."],
    G: [".###.", "#...#", "#....", "#.###", "#...#", "#...#", ".###."],
    H: ["#...#", "#...#", "#...#", "#####", "#...#", "#...#", "#...#"],
    I: [".###.", "..#..", "..#..", "..#..", "..#..", "..#..", ".###."],
    J: ["..###", "...#.", "...#.", "...#.", "...#.", "#..#.", ".##.."],
    K: ["#...#", "#..#.", "#.#..", "##...", "#.#..", "#..#.", "#...#"],
    L: ["#....", "#....", "#....", "#....", "#....", "#....", "#####"],
    M: ["#...#", "##.##", "#.#.#", "#.#.#", "#...#", "#...#", "#...#"],
    N: ["#...#", "##..#", "#.#.#", "#..##", "#...#", "#...#", "#...#"],
    O: [".###.", "#...#", "#...#", "#...#", "#...#", "#...#", ".###."],
    P: ["####.", "#...#", "#...#", "####.", "#....", "#....", "#...."],
    Q: [".###.", "#...#", "#...#", "#...#", "#.#.#", "#..#.", ".##.#"],
    R: ["####.", "#...#", "#...#", "####.", "#.#..", "#..#.", "#...#"],
    S: [".####", "#....", "#....", ".###.", "....#", "....#", "####."],
    T: ["#####", "..#..", "..#..", "..#..", "..#..", "..#..", "..#.."],
    U: ["#...#", "#...#", "#...#", "#...#", "#...#", "#...#", ".###."],
    V: ["#...#", "#...#", "#...#", "#...#", "#...#", ".#.#.", "..#.."],
    W: ["#...#", "#...#", "#...#", "#.#.#", "#.#.#", "##.##", "#...#"],
    X: ["#...#", "#...#", ".#.#.", "..#..", ".#.#.", "#...#", "#...#"],
    Y: ["#...#", "#...#", ".#.#.", "..#..", "..#..", "..#..", "..#.."],
    Z: ["#####", "....#", "...#.", "..#..", ".#...", "#....", "#####"],
    " ": [".....", ".....", ".....", ".....", ".....", ".....", "....."],
    "-": [".....", ".....", ".....", "#####", ".....", ".....", "....."],
    ".": [".....", ".....", ".....", ".....", ".....", ".##..", ".##.."],
    ">": ["#....", ".#...", "..#..", "...#.", "..#..", ".#...", "#...."],
    _: [".....", ".....", ".....", ".....", ".....", ".....", "#####"],
  };

  // The project mascot: the Ultron pixel-art head, cell by cell (20 x 28).
  // H head, C creases, S side fins, L shine, E eyes, F mouth and cheek gaps.
  const MASCOT = [
    ".......HHHHHH.......",
    ".....HHHLLLLHHH.....",
    "....HHHHHHHHHHHH....",
    "...HHHHHHHHHHHHHH...",
    "..HCHHHHHHHHHHHHCH..",
    "S.HHCHHHHHHHHHHCHH.S",
    "S.HHCHHHHHHHHHHCHH.S",
    "S.HHCHHHHHHHHHHCHH.S",
    "S.HHCHHHHHHHHHHCHH.S",
    "S.HHCHHHHHHHHHHCHH.S",
    "S.HCHHHHHHHHHHHHCH.S",
    "S.HHHHHHHHHHHHHHHH.S",
    "HHHEHHHHHHHHHHHHEHHH",
    "HHHHEEHHHHHHHHEEHHHH",
    "HHHHEEEEHHHHEEEEHHHH",
    "HHHHHHEEEHHEEEHHHHHH",
    "HHHHHHHHCHHCHHHHHHHH",
    ".HHHHFHHCHHCHHFHHHH.",
    ".HFHFFFHHHHHHFFFHFH.",
    ".HFHFFFFHHHHFFFFHFH.",
    "..HHFFFFHFFHFFFFHH..",
    "...HHFFFFFFFFFFHH...",
    "....HFFFHFFHFFFH....",
    "....HHFFHHHHFFHH....",
    ".....HHHHHHHHHH.....",
    "......HHHHHHHH......",
    ".......HHHHHH.......",
    "........HHHH........",
  ];
  const MASCOT_COLOURS = { H: "#7a828a", C: "#5a6168", S: "#5a6168", L: "#b3b3b3", E: "#941212", F: "#262626" };

  // 16 x 16 icons for the part dividers: # main, + second, o accent.
  const ICONS = {
    power: [
      "................",
      ".......oo.......",
      ".......oo.......",
      "...##..oo..##...",
      "..###..oo..###..",
      ".###...oo...###.",
      ".##....oo....##.",
      ".##....oo....##.",
      ".##..........##.",
      ".##..........##.",
      ".###........###.",
      "..###......###..",
      "...##########...",
      "....########....",
      "................",
      "................",
    ],
    robot: [
      ".......++.......",
      ".......++.......",
      "......####......",
      "..############..",
      "..############..",
      "..##oo####oo##..",
      "..##oo####oo##..",
      "+.############.+",
      "+.############.+",
      "..###......###..",
      "..###.#..#.###..",
      "..############..",
      "...##########...",
      ".....##..##.....",
      "....###..###....",
      "................",
    ],
    tree: [
      "................",
      ".....######.....",
      ".....#oooo#.....",
      ".....#oooo#.....",
      ".....######.....",
      ".......++.......",
      ".......++.......",
      "..++++++++++++..",
      "..++........++..",
      "..++........++..",
      ".######..######.",
      ".#....#..#....#.",
      ".#....#..#....#.",
      ".######..######.",
      "................",
      "................",
    ],
    gear: [
      "......####......",
      "......####......",
      "..##.######.##..",
      "..############..",
      "...##########...",
      ".#####.oo.#####.",
      "######oooo######",
      "#####oooooo#####",
      "#####oooooo#####",
      "######oooo######",
      ".#####.oo.#####.",
      "...##########...",
      "..############..",
      "..##.######.##..",
      "......####......",
      "......####......",
    ],
    terminal: [
      "................",
      "################",
      "#++++++++++++++#",
      "################",
      "#..............#",
      "#..oo..........#",
      "#....oo........#",
      "#......oo......#",
      "#....oo........#",
      "#..oo....ooooo.#",
      "#..............#",
      "#..............#",
      "################",
      "................",
      "................",
      "................",
    ],
    folder: [
      "................",
      "................",
      "..#####.........",
      ".#ooooo#######..",
      ".#ooooooooooo#..",
      ".##############.",
      ".#++++++++++++#.",
      ".#++++++++++++#.",
      ".#++++++++++++#.",
      ".#++++++++++++#.",
      ".#++++++++++++#.",
      ".#++++++++++++#.",
      ".##############.",
      "................",
      "................",
      "................",
    ],
    book: [
      "................",
      "..############..",
      "..#..........#..",
      "..#.++++++++.#..",
      "..#..........#..",
      "..#.++++++...#..",
      "..#..........#..",
      "..#.++++++++.#..",
      "..#..........#..",
      "..#.+++++....#..",
      "..#..........#..",
      "..#.......oo.#..",
      "..########oo##..",
      "..........oo....",
      "..........o.....",
      "................",
    ],
  };

  /**
   * Draws a character grid as an SVG of square cells. All cells of one colour form a single path, and every
   * run of cells is a hair wider than it is, so a PDF viewer shows no thin seams between neighbouring cells.
   */
  function gridSvg(rows, colours, className) {
    const w = Math.max(...rows.map((r) => r.length));
    const svg = document.createElementNS(SVG, "svg");
    svg.setAttribute("viewBox", `0 0 ${w} ${rows.length}`);
    svg.setAttribute("aria-hidden", "true");
    if (className) svg.setAttribute("class", className);
    const paths = new Map();
    const pad = 0.03;
    rows.forEach((row, y) => {
      let x = 0;
      while (x < row.length) {
        const ch = row[x];
        let end = x + 1;
        while (end < row.length && row[end] === ch) end++;
        if (colours[ch]) {
          const d = `M${x - pad} ${y - pad}h${end - x + 2 * pad}v${1 + 2 * pad}h${-(end - x + 2 * pad)}z`;
          paths.set(ch, (paths.get(ch) ?? "") + d);
        }
        x = end;
      }
    });
    for (const [ch, d] of paths) {
      const path = document.createElementNS(SVG, "path");
      path.setAttribute("d", d);
      path.setAttribute("fill", colours[ch]);
      svg.append(path);
    }
    return svg;
  }

  /** A line of pixel text: glyphs side by side with one empty column between them. */
  function pixelText(text, colour, className) {
    const rows = ["", "", "", "", "", "", ""];
    for (const ch of text.toUpperCase()) {
      const glyph = FONT[ch] ?? FONT[" "];
      for (let r = 0; r < 7; r++) rows[r] += `${rows[r] === "" ? "" : "."}${glyph[r]}`;
    }
    return gridSvg(rows, { "#": colour }, className);
  }

  /** Draws every pixel placeholder that has no drawing yet (run before the layout, and again after it). */
  function drawPixels() {
    const todo = (selector) => [...document.querySelectorAll(selector)].filter((el) => !el.querySelector("svg"));
    for (const el of todo("[data-pixel]")) {
      el.append(pixelText(el.dataset.pixel, el.dataset.colour ?? "currentColor", "px-text"));
    }
    for (const el of todo("[data-mascot]")) {
      el.append(gridSvg(MASCOT, MASCOT_COLOURS, "px-mascot"));
    }
    for (const el of todo("[data-icon]")) {
      const rows = ICONS[el.dataset.icon];
      if (!rows) continue;
      const colours = {
        "#": el.dataset.main ?? "#7a828a",
        "+": el.dataset.second ?? "#5a6168",
        o: el.dataset.accent ?? "#e5484d",
      };
      el.append(gridSvg(rows, colours, "px-icon"));
    }
  }

  // ------------------------------------------------------------------ syntax colours

  const esc = (s) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
  const span = (cls, text) => `<span class="${cls}">${esc(text)}</span>`;

  const ULT_KEYWORDS = new Set(
    (
      "agent abstract extends implements interface enum type doc program main import package constructor state " +
      "public protected private native override ensures fn let if else while for parallel in match try escalate " +
      "to raise return new as await approval exec bind and or not true false"
    ).split(" "),
  );
  const ULT_SETTINGS = new Set("model tools skills mcps hooks workspace commands maxTurns budget prompt".split(" "));
  const ULT_PRIMS = new Set("text markdown code number bool signal embedding uri ref blob".split(" "));
  const ULT_DECLARING = new Set("agent abstract interface enum type doc program import package".split(" "));

  /**
   * ultron has soft keywords: `doc`, `state` or `to` may also name a variable or a field. A word is coloured
   * as a keyword only where it acts as one. `before` is the text of the line up to the word, `next` the
   * character after it.
   */
  function isKeyword(word, before, next) {
    if (!ULT_KEYWORDS.has(word)) return false;
    if (next === ":" && word !== "true" && word !== "false") return false;
    if (ULT_DECLARING.has(word)) return /^\s*(abstract\s+)?$/.test(before);
    if (word === "main") return /^\s*$/.test(before) && next === "(";
    if (word === "state") return /\b(public|protected|private)\s+$/.test(before);
    if (word === "to") return /^\s*bind\b/.test(before) || /\bescalate\s*\([^)]*\)\s*$/.test(before);
    if (word === "approval") return /\bawait\s+$/.test(before);
    if (word === "escalate") return /\}\s*$/.test(before);
    if (word === "in") return /^\s*(parallel\s+)?for\s+\w+\s+$/.test(before);
    if (word === "as") return /\)\s*$/.test(before);
    return true;
  }

  /** `{{name}}` placeholders inside a prompt get their own colour. */
  function promptHtml(text) {
    return text
      .split(/(\{\{\s*[A-Za-z_][A-Za-z0-9_]*\s*\}\})/)
      .map((part, i) => span(i % 2 === 1 ? "t-hole" : "t-prompt", part))
      .join("");
  }

  /** Colours ultron source. Returns one HTML string per source line (a prompt may span lines). */
  function ultLines(source) {
    const out = [];
    let line = "";
    const push = (html) => {
      const parts = html.split("\n");
      line += parts[0];
      for (let i = 1; i < parts.length; i++) {
        out.push(line);
        line = parts[i];
      }
    };
    const multi = (text, render) => text.split("\n").map(render).join("\n");
    const re =
      /("""[\s\S]*?""")|(\/\/\/[^\n]*)|(\/\/[^\n]*)|("(?:\\.|[^"\\\n])*")|([0-9]+(?:\.[0-9]+)?)|([A-Za-z_][A-Za-z0-9_]*)|(->|=>|==|!=|<=|>=)|(\n)|([\s\S])/g;
    let lineStart = true;
    for (const m of source.matchAll(re)) {
      const [all, prompt, docc, comment, str, num, word, op, nl] = m;
      if (prompt !== undefined) push(multi(prompt, promptHtml));
      else if (docc !== undefined) push(span("t-doc", docc));
      else if (comment !== undefined) push(span("t-com", comment));
      else if (str !== undefined) push(span("t-str", str));
      else if (num !== undefined) push(span("t-num", num));
      else if (word !== undefined) {
        const next = source[m.index + all.length];
        const before = source.slice(source.lastIndexOf("\n", m.index - 1) + 1, m.index);
        if (ULT_SETTINGS.has(word) && lineStart && next === ":") push(span("t-key", word));
        else if (isKeyword(word, before, next)) push(span("t-kw", word));
        else if (ULT_PRIMS.has(word) && next !== ":") push(span("t-prim", word));
        else if (/^[A-Z]/.test(word)) push(span("t-type", word));
        else push(esc(word));
      } else if (op !== undefined) push(span("t-op", op));
      else if (nl !== undefined) push("\n");
      else push(esc(all));
      if (nl !== undefined) lineStart = true;
      else if (!/^\s+$/.test(all)) lineStart = false;
    }
    out.push(line);
    return out;
  }

  function jsonLines(source) {
    const re = /("(?:\\.|[^"\\])*")(\s*:)?|(-?[0-9]+(?:\.[0-9]+)?)|\b(true|false|null)\b|([\s\S])/g;
    let html = "";
    for (const m of source.matchAll(re)) {
      if (m[1] !== undefined) html += span(m[2] ? "t-key" : "t-str", m[1]) + esc(m[2] ?? "");
      else if (m[3] !== undefined) html += span("t-num", m[3]);
      else if (m[4] !== undefined) html += span("t-kw", m[4]);
      else html += esc(m[5]);
    }
    return html.split("\n");
  }

  /** Commands: one per line, each shown after a `$` prompt; a trailing backslash continues the command. */
  function shellLines(source) {
    let continued = false;
    return source.split("\n").map((raw) => {
      const lead = continued ? '<span class="t-cont">  </span>' : '<span class="t-ps">$ </span>';
      continued = raw.endsWith("\\");
      const body = raw
        .split(/(\s+)/)
        .map((tok, i) => {
          if (i === 0 && !lead.includes("t-cont")) return span("t-cmd", tok);
          if (/^--?[A-Za-z]/.test(tok)) return span("t-flag", tok);
          return esc(tok);
        })
        .join("");
      return raw === "" ? "" : lead + body;
    });
  }

  /** Program output: the line labels ultron prints get a colour, placeholders such as <run id> are dimmed. */
  function outputLines(source) {
    return source.split("\n").map((raw) => {
      const m = /^(ok|run|result|built|escalation|paused|error|Recorded|Verdict|To continue this run):/.exec(raw);
      const dim = (s) => esc(s).replace(/&lt;[a-z][a-z0-9 .:/_-]*&gt;/g, (ph) => `<span class="t-ph">${ph}</span>`);
      if (raw === "...") return span("t-ph", raw);
      // A diagnostic of ultron check ends with its rule code, such as [unknown-name].
      if (!m) return /error:|\[[a-z]+(-[a-z]+)+\]$/.test(raw) ? `<span class="t-err">${dim(raw)}</span>` : dim(raw);
      const cls = m[1] === "error" ? "t-err" : m[1] === "paused" || m[1] === "escalation" ? "t-warn" : "t-ok";
      return span(cls, m[1]) + dim(raw.slice(m[1].length));
    });
  }

  const HIGHLIGHT = { ult: ultLines, json: jsonLines, sh: shellLines, out: outputLines };

  const CHIPS = {
    checked: ["checked", "ultron check: ok"],
    refused: ["refused", "ultron check: exit 2"],
    ran: ["ran offline", "fake agent"],
    live: ["live only", "not run here"],
    excerpt: ["excerpt", "from the shipped file"],
    written: ["written by a run", ""],
  };

  /**
   * Turns <figure class="code"> into a terminal panel: a title bar, then one block span per line. A figure may
   * hold several <pre> blocks (a command, then its output); each one takes its own data-lang.
   */
  function buildCodeFigures() {
    for (const fig of document.querySelectorAll("figure.code")) {
      const marks = new Map(
        (fig.dataset.marks ?? "")
          .split(/\s+/)
          .filter(Boolean)
          .map((pair) => pair.split("=").map(Number)),
      );
      for (const pre of fig.querySelectorAll("pre")) {
        const lang = pre.dataset.lang ?? fig.dataset.lang ?? "text";
        const source = pre.textContent.replace(/^\n/, "").replace(/\s+$/, "");
        const lines = (HIGHLIGHT[lang] ?? ((s) => s.split("\n").map(esc)))(source);
        const raw = source.split("\n");
        pre.innerHTML = lines
          .map((html, i) => {
            const indent = /^ */.exec(raw[i] ?? "")[0].length;
            const mark = marks.has(i + 1) ? `<i class="mark">${marks.get(i + 1)}</i>` : "";
            return `<span class="ln" style="--ind:${indent}">${mark}${html}</span>`;
          })
          .join("");
        pre.classList.add(`lang-${lang}`);
        marks.clear();
      }
      if (fig.dataset.title || fig.dataset.chip) {
        const bar = document.createElement("figcaption");
        bar.className = "code-bar";
        const chip = CHIPS[fig.dataset.chip];
        bar.innerHTML =
          `<span class="code-dots"><i></i><i></i><i></i></span>` +
          `<span class="code-title">${esc(fig.dataset.title ?? "")}</span>` +
          (chip ? `<span class="chip chip-${fig.dataset.chip}">${esc(chip[0])}</span>` : "");
        fig.prepend(bar);
      }
    }
  }

  // ------------------------------------------------------------------ sheets

  const problems = [];
  const sheets = [];
  /** Blocks that went to the next sheet whole, with the room they left behind (for tuning page breaks). */
  const moved = [];

  function newSheet(kind, running) {
    const sheet = document.createElement("section");
    sheet.className = `sheet sheet-${kind}`;
    const body = document.createElement("div");
    body.className = "sheet-body";
    sheet.append(body);
    if (kind === "content") {
      const foot = document.createElement("footer");
      foot.className = "sheet-foot";
      foot.innerHTML = `<span class="foot-title">${esc(running)}</span><span class="foot-page"></span>`;
      sheet.append(foot);
    }
    document.body.append(sheet);
    sheets.push(sheet);
    return body;
  }

  const fits = (body, el) => el.getBoundingClientRect().bottom <= body.getBoundingClientRect().bottom + 0.5;
  const KEEP_WITH_NEXT = (el) => /^H[1-6]$/.test(el.tagName) || el.classList.contains("keep-next");

  /** Splits a code figure so that its first part fits `body`; returns the rest (or null when it cannot split). */
  function splitCode(body, fig) {
    const lines = [...fig.querySelectorAll(".ln")];
    if (lines.length < 14) return null;
    const limit = body.getBoundingClientRect().bottom - 14;
    let keep = lines.findIndex((ln) => ln.getBoundingClientRect().bottom > limit);
    if (keep < 0) return null;
    // Never leave fewer than four lines below the cut.
    keep = Math.min(keep, lines.length - 4);
    // Prefer to cut at an empty line a little above: both sheets then hold whole declarations. Such a cut may
    // leave as few as four lines above it; a cut in the middle of a declaration needs six.
    const blank = (i) => /^\s*$/.test(lines[i].textContent);
    let gap = -1;
    for (let i = keep; i >= Math.max(4, keep - 12) && gap < 0; i--) {
      if (blank(i)) gap = i;
    }
    if (gap >= 0) keep = gap;
    else if (keep < 6) return null;
    while (keep > 4 && blank(keep - 1)) keep--;
    const rest = fig.cloneNode(true);
    const restLines = [...rest.querySelectorAll(".ln")];
    // The second part does not start with empty lines.
    let from = keep;
    while (from < lines.length - 4 && blank(from)) from++;
    for (let i = 0; i < from; i++) restLines[i].remove();
    for (let i = keep; i < lines.length; i++) lines[i].remove();
    for (const pre of [...fig.querySelectorAll("pre"), ...rest.querySelectorAll("pre")]) {
      if (!pre.querySelector(".ln")) pre.remove();
    }
    fig.classList.add("code-cut");
    rest.classList.add("code-rest");
    const title = rest.querySelector(".code-title");
    if (title && !title.textContent.endsWith("(continued)")) title.textContent += " (continued)";
    return rest;
  }

  /** Splits a table by rows; the header row is repeated on the next sheet. */
  function splitTable(body, table) {
    const rows = [...table.tBodies[0].rows];
    const limit = body.getBoundingClientRect().bottom - 2;
    let keep = rows.findIndex((r) => r.getBoundingClientRect().bottom > limit);
    // A single row never goes on alone: it takes the row before it along.
    if (rows.length - keep === 1 && keep > 2) keep--;
    if (keep < 2 || rows.length - keep < 1) return null;
    const rest = table.cloneNode(true);
    const restRows = [...rest.tBodies[0].rows];
    for (let i = 0; i < keep; i++) restRows[i].remove();
    for (let i = keep; i < rows.length; i++) rows[i].remove();
    rest.classList.add("table-rest");
    return rest;
  }

  /** Splits a list by items; a numbered list goes on counting on the next sheet. */
  function splitList(body, list) {
    const items = [...list.children];
    const limit = body.getBoundingClientRect().bottom - 2;
    const keep = items.findIndex((li) => li.getBoundingClientRect().bottom > limit);
    if (keep < 2 || items.length - keep < 2) return null;
    const rest = list.cloneNode(true);
    const restItems = [...rest.children];
    for (let i = 0; i < keep; i++) restItems[i].remove();
    for (let i = keep; i < items.length; i++) items[i].remove();
    if (list.tagName === "OL") {
      const start = (Number(list.getAttribute("start")) || 1) + keep;
      rest.setAttribute("start", String(start));
      rest.style.counterReset = `legend ${start - 1}`;
    }
    return rest;
  }

  function split(body, el) {
    if (el.hasAttribute("data-whole")) return null;
    if (el.matches("figure.code")) return splitCode(body, el);
    if (el.matches("table")) return splitTable(body, el);
    if (el.matches("ol, ul")) return splitList(body, el);
    return null;
  }

  /** How full a content sheet is, from 0 to 1. */
  function fillOf(sheet) {
    const body = sheet.querySelector(".sheet-body");
    const last = body?.lastElementChild;
    if (!last) return 0;
    const box = body.getBoundingClientRect();
    return (last.getBoundingClientRect().bottom - box.top) / box.height;
  }

  /**
   * Pours a chapter into sheets. When the last sheet would hold only a few lines, the chapter is poured again
   * from a copy with slightly tighter spacing; the tighter version is kept only if it saves that sheet.
   */
  function pourChapter(chapter) {
    const copy = chapter.cloneNode(true);
    const id = chapter.id;
    const marks = [sheets.length, moved.length, problems.length];
    const loose = pour(chapter, id, false);
    if (loose.length < 2 || fillOf(loose.at(-1)) >= 0.4) return;
    const kept = [moved.splice(marks[1]), problems.splice(marks[2])];
    for (const sheet of sheets.splice(marks[0])) sheet.remove();
    const tight = pour(copy, id, true);
    if (tight.length < loose.length) return;
    // No sheet saved: put the roomier version back.
    for (const sheet of sheets.splice(marks[0])) sheet.remove();
    moved.splice(marks[1], Infinity, ...kept[0]);
    problems.splice(marks[2], Infinity, ...kept[1]);
    for (const sheet of loose) {
      document.body.append(sheet);
      sheets.push(sheet);
    }
  }

  function pour(chapter, id, tight) {
    const running = `${chapter.dataset.num} · ${chapter.dataset.title}`;
    const queue = [...chapter.children];
    const made = [];
    let body;
    const open = () => {
      body = newSheet("content", running);
      body.parentElement.classList.toggle("tight", tight);
      made.push(body.parentElement);
    };
    open();
    body.parentElement.id = id;
    chapter.removeAttribute("id");
    while (queue.length > 0) {
      const el = queue.shift();
      if (el.hasAttribute("data-break") && body.children.length > 0) open();
      body.append(el);
      if (fits(body, el)) continue;
      // It does not fit. With room to spare, try to split it; else move it (and a heading before it) on.
      const room = body.getBoundingClientRect().bottom - el.getBoundingClientRect().top;
      const rest = room > 115 || body.children.length === 1 ? split(body, el) : null;
      if (rest) {
        queue.unshift(rest);
        open();
        continue;
      }
      if (body.children.length === 1) {
        problems.push(`a block is taller than a sheet in chapter ${running}: ${el.textContent.trim().slice(0, 60)}`);
        open();
        continue;
      }
      const carry = [el];
      el.remove();
      // A paragraph that introduces the block goes along with it: one that opens a section (it follows a heading
      // directly), or one that ends with a colon.
      const intro = body.lastElementChild;
      const leads =
        intro?.tagName === "P" &&
        (KEEP_WITH_NEXT(intro.previousElementSibling ?? intro) || /:\s*$/.test(intro.textContent));
      if (leads && body.children.length > 2) {
        carry.unshift(intro);
        intro.remove();
      }
      while (body.lastElementChild && KEEP_WITH_NEXT(body.lastElementChild) && body.children.length > 1) {
        carry.unshift(body.lastElementChild);
        body.lastElementChild.remove();
      }
      moved.push({ sheet: sheets.length, room: Math.round(room), what: el.textContent.trim().slice(0, 40) });
      open();
      queue.unshift(...carry);
    }
    chapter.remove();
    return made;
  }

  function partSheet(part) {
    const body = newSheet("part", "");
    const sheet = body.parentElement;
    sheet.id = part.id;
    sheet.dataset.tone = part.dataset.tone ?? "gun";
    const list = [...document.querySelectorAll(`article.chapter[data-part="${part.dataset.num}"]`)]
      .map(
        (c) =>
          `<li><a href="#${c.id}"><span class="pl-num">${esc(c.dataset.num)}</span>` +
          `<span class="pl-title">${esc(c.dataset.title)}</span><span class="pl-page" data-page-of="${c.id}"></span></a></li>`,
      )
      .join("");
    body.innerHTML =
      `<div class="part-rule"></div>` +
      `<div class="part-num" data-pixel="${esc(part.dataset.num)}"></div>` +
      `<h1 class="part-title">${esc(part.dataset.title)}<span class="cursor"></span></h1>` +
      `<div class="part-lede">${part.innerHTML}</div>` +
      `<ol class="part-list">${list}</ol>` +
      `<div class="part-icon" data-icon="${esc(part.dataset.art ?? "power")}"></div>`;
    part.remove();
  }

  function buildContents() {
    const host = document.querySelector("[data-contents]");
    if (!host) return;
    let html = "";
    for (const part of document.querySelectorAll("section.part")) {
      const chapters = [...document.querySelectorAll(`article.chapter[data-part="${part.dataset.num}"]`)];
      html +=
        `<div class="toc-part"><a class="toc-head" href="#${part.id}"><span class="toc-num">${esc(part.dataset.num)}</span>` +
        `<span class="toc-title">${esc(part.dataset.title)}</span><span class="toc-page" data-page-of="${part.id}"></span></a>` +
        `<ol class="toc-chapters">${chapters
          .map(
            (c) =>
              `<li><a href="#${c.id}"><span class="tc-num">${esc(c.dataset.num)}</span><span class="tc-title">${esc(c.dataset.title)}</span>` +
              `<span class="tc-dots"></span><span class="tc-page" data-page-of="${c.id}"></span></a></li>`,
          )
          .join("")}</ol></div>`;
    }
    host.innerHTML = html;
  }

  function numberPages() {
    const pageOf = new Map();
    sheets.forEach((sheet, i) => {
      const n = i + 1;
      const foot = sheet.querySelector(".foot-page");
      if (foot) foot.textContent = String(n);
      for (const el of [sheet, ...sheet.querySelectorAll("[id]")]) if (el.id) pageOf.set(el.id, n);
    });
    for (const el of document.querySelectorAll("[data-page-of]")) {
      const n = pageOf.get(el.dataset.pageOf);
      if (n === undefined) problems.push(`no page for #${el.dataset.pageOf}`);
      else el.textContent = String(n);
    }
    for (const a of document.querySelectorAll("a.xref")) {
      const n = pageOf.get(a.getAttribute("href").slice(1));
      if (n === undefined) problems.push(`xref to a missing id: ${a.getAttribute("href")}`);
      else a.insertAdjacentHTML("beforeend", ` <span class="xref-page">(page ${n})</span>`);
    }
    return pageOf;
  }

  /** Text that is cut off inside a fixed sheet would be lost in the PDF: report it. */
  function checkClipping() {
    sheets.forEach((sheet, i) => {
      const box = sheet.getBoundingClientRect();
      for (const el of sheet.querySelectorAll(".sheet-body > *, .sheet-body pre .ln")) {
        const r = el.getBoundingClientRect();
        if (r.width === 0 && r.height === 0) continue;
        if (r.right > box.right + 1 || r.bottom > box.bottom + 1) {
          problems.push(`sheet ${i + 1}: content leaves the sheet: ${el.textContent.trim().slice(0, 50)}`);
          break;
        }
      }
      for (const pre of sheet.querySelectorAll("pre, td, th, .node, .code-bar")) {
        if (pre.scrollWidth > pre.clientWidth + 1) {
          problems.push(`sheet ${i + 1}: text is cut off sideways: ${pre.textContent.trim().slice(0, 50)}`);
        }
      }
    });
  }

  async function layout() {
    await document.fonts.ready;
    buildCodeFigures();
    buildContents();
    // Pixel art inside the chapters has a height: draw it before the blocks are measured.
    drawPixels();
    // Fixed sheets written in index.html (the cover, the contents page) come first, in document order.
    for (const fixed of document.querySelectorAll("body > section.sheet")) sheets.push(fixed);
    for (const node of [...document.querySelectorAll("body > section.part, body > article.chapter")]) {
      if (node.matches("section.part")) partSheet(node);
      else pourChapter(node);
    }
    for (const tail of document.querySelectorAll("body > section.sheet-end")) {
      document.body.append(tail);
      sheets.splice(sheets.indexOf(tail), 1);
      sheets.push(tail);
    }
    drawPixels();
    const pageOf = numberPages();
    checkClipping();
    document.documentElement.classList.add("laid-out");
    // How full each content sheet is (0 to 1), for tuning page breaks by hand.
    const fill = sheets.map((sheet) =>
      sheet.classList.contains("sheet-content") ? Math.round(fillOf(sheet) * 100) / 100 : null,
    );
    const tight = sheets.flatMap((sheet, i) => (sheet.classList.contains("tight") ? [i + 1] : []));
    return { sheets: sheets.length, problems, fill, tight, moved, pages: Object.fromEntries(pageOf) };
  }

  window.guideReady = new Promise((resolve) => {
    const run = () =>
      layout().then(resolve, (e) => resolve({ sheets: sheets.length, problems: [`layout failed: ${String(e)}`] }));
    if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", run);
    else run();
  });
})();
