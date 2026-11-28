// T37a criterion 3, proof of the scanner itself (tester, 2026-11-28): planted bad files in a temp tree must each be
// found, and the placeholder forms the guides and the code use must not be. Attack kinds: missing (a clean tree has
// no finding), nested (deep folders), wrong type (binary and UTF-16 bytes), indirection (URL-encoded, JSON-escaped,
// another letter case), repeated (one finding per distinct match), consumer's view (a real .tgz, read back).
// Split across lines is out of scope (owner brief). The planted values are made up; none is a real secret.
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { gzipSync } from "node:zlib";
import { afterAll, describe, expect, it } from "vitest";
import { pathProblems, readTarball, scanEntry, scanTarball, scanTree, treeFiles } from "./scan.js";

const roots: string[] = [];
afterAll(() => {
  for (const r of roots) rmSync(r, { recursive: true, force: true, maxRetries: 5 });
});

function tree(files: Record<string, string | Buffer>): string {
  const root = mkdtempSync(join(tmpdir(), "t37a-scan-"));
  roots.push(root);
  for (const [rel, data] of Object.entries(files)) {
    const p = join(root, ...rel.split("/"));
    mkdirSync(dirname(p), { recursive: true });
    writeFileSync(p, data);
  }
  return root;
}

const rulesOf = (rel: string, data: string | Buffer) =>
  scanEntry(rel, Buffer.isBuffer(data) ? data : Buffer.from(data, "utf8")).map((f) => f.rule);

// Strings assembled at run time, so this test file itself does not read as a leak to a grep.
const SITE = ["adhyas", "workspace-45421657", ".atlassian.net"].join("");
const KEY = ["sk-", "ant-", "api03-", "Zz9Yy8Xx7Ww6Vv5Uu4"].join("");
const GHP = ["gh", "p_", "A1b2C3d4E5f6G7h8I9j0K1l2"].join("");
const SLACK = ["xo", "xb-", "1234567890-abcdefghij"].join("");
const AWS = ["AK", "IA", "ABCDEFGHIJKLMNOP"].join("");

describe("T37a scanner: each planted kind is found", () => {
  const cases: [string, string, string | Buffer, string][] = [
    ["the owner's Jira site", "reference/facts.yaml", `jira:\n  site: ${SITE}\n`, "jira site (owner)"],
    [
      "any other atlassian.net host",
      "dist/a.js",
      'const u = "https://acme-corp.atlassian.net/rest";',
      "atlassian host",
    ],
    ["an e-mail address", "README.md", "Write to dev.person@corp-mail.io for help.", "e-mail address"],
    ["the owner's first name, any case", "x.md", "by ADHYA", "owner name (adhya)"],
    ["the owner's name with a space", "x.md", "Anil Kumar wrote this", "owner name (anil kumar)"],
    ["the owner's name with no space", "x.md", "anilkumar", "owner name (anil kumar)"],
    ["the 8.3 user folder", "dist/x.js", "C:\\Users\\ANILKU~1\\AppData\\Local\\Temp", "windows user folder (8.3)"],
    ["a Windows home path", "dist/x.js", "C:\\Users\\Bob Smith\\work", "windows home path"],
    ["a Windows home path, lower case and forward slashes", "x.md", "c:/users/carol/x", "windows home path"],
    ["a Windows home path, JSON-escaped", "x.json", '{"p":"D:\\\\Users\\\\dave\\\\proj"}', "windows home path"],
    ["a macOS home path", "x.md", "see /Users/erin/projects", "posix home path"],
    ["a Linux home path, upper case", "x.md", "cd /HOME/frank/src", "posix home path"],
    ["an Anthropic key", "x.js", `const k = "${KEY}";`, "anthropic key"],
    ["a GitHub token", "x.js", GHP, "github token"],
    ["a Slack token", "x.js", SLACK, "slack token"],
    ["an AWS access key id", "x.js", `id=${AWS}`, "aws access key"],
    ["a private key header", "k.pem.txt", "-----BEGIN RSA PRIVATE KEY-----", "private key"],
    [
      "a bearer-like token next to the word token",
      "x.js",
      `token: "${"Q".repeat(20)}a1B2c3D4e5F6g7H8i9J0"`,
      "token-like secret",
    ],
    ["a bearer header value", "x.js", `Authorization: Bearer ${"z".repeat(24)}0123456789AB`, "token-like secret"],
  ];
  for (const [what, rel, data, rule] of cases) {
    it(`[wrong type] ${what}`, () => {
      expect(rulesOf(rel, data)).toContain(rule);
    });
  }
});

describe("T37a scanner: hiding places", () => {
  it("[nested] a hit five folders deep in a tree is found with its path", () => {
    const root = tree({ "examples/a/b/c/d/e/notes.txt": `site ${SITE}`, "std/ok.ult": "agent A {}\n" });
    const f = scanTree(root);
    expect(f.map((x) => x.file)).toContain("examples/a/b/c/d/e/notes.txt");
    expect(f.filter((x) => x.file === "std/ok.ult")).toEqual([]);
  });

  it("[wrong type] a binary file: the site among zero and high bytes", () => {
    const bin = Buffer.concat([Buffer.from([0, 255, 1, 2, 0, 0]), Buffer.from(SITE, "latin1"), Buffer.alloc(64, 0xfe)]);
    expect(rulesOf("dist/blob.bin", bin)).toContain("jira site (owner)");
  });

  it("[wrong type] UTF-16LE text, at an even and at an odd byte offset", () => {
    const wide = Buffer.from("mail me: zed@corp-mail.io", "utf16le");
    expect(rulesOf("a.txt", wide)).toContain("e-mail address");
    expect(rulesOf("b.bin", Buffer.concat([Buffer.from([7]), wide]))).toContain("e-mail address");
  });

  it("[indirection] URL-encoded path and e-mail", () => {
    expect(rulesOf("x.txt", "file=C%3A%5CUsers%5Cgina%5Cnotes.md")).toContain("windows home path");
    expect(rulesOf("x.txt", "to=hank%40corp-mail.io")).toContain("e-mail address");
  });

  it("[repeated] the same match twice in one file is one finding; two files are two", () => {
    const one = scanEntry("x.md", Buffer.from(`${SITE} and ${SITE}`));
    expect(one.filter((f) => f.rule === "jira site (owner)")).toHaveLength(1);
    const root = tree({ "a.md": SITE, "b/a.md": SITE });
    expect(scanTree(root).filter((f) => f.rule === "jira site (owner)")).toHaveLength(2);
  });

  it("[wrong type] forbidden paths: .local.md, .env, .agents/, .ultron/, *.log, in any case and at any depth", () => {
    expect(pathProblems("notes.local.md")).toEqual([".local.md note"]);
    expect(pathProblems("examples/x/Brief.LOCAL.md")).toEqual([".local.md note"]);
    expect(pathProblems(".env")).toEqual([".env file"]);
    expect(pathProblems("examples/demo/.env.production")).toEqual([".env file"]);
    expect(pathProblems("examples/.agents/Planner/p1/object.json")).toEqual([".agents/ folder"]);
    expect(pathProblems("examples/sdlc/.Ultron/runs/r1/journal.jsonl")).toEqual([".ultron/ folder"]);
    expect(pathProblems("dist/run.LOG")).toEqual(["*.log file"]);
    expect(pathProblems("examples/environment.md")).toEqual([]);
    expect(pathProblems("std/core.ult")).toEqual([]);
    const root = tree({ "a/b/.env": "X=1\n", "a/run.log": "ok\n" });
    expect(
      scanTree(root)
        .map((f) => f.rule)
        .sort(),
    ).toEqual([".env file", "*.log file"].sort());
  });

  it("[consumer] a real gzip+tar (ustar, a pax long name) is read back file by file and scanned", () => {
    const long = `package/examples/${"deep/".repeat(30)}leak.md`;
    const tgz = gzipSync(
      Buffer.concat([
        tarEntry("package/package.json", Buffer.from('{"name":"x"}')),
        paxEntry(long),
        tarEntry("ignored-short-name", Buffer.from(`mail iris@corp-mail.io`)),
        tarEntry("package/dist/blob.bin", Buffer.from([0, 1, 2, ...Buffer.from(SITE, "latin1")])),
        Buffer.alloc(1024, 0),
      ]),
    );
    const files = readTarball(tgz);
    expect(files.map((f) => f.path)).toEqual(["package/package.json", long, "package/dist/blob.bin"]);
    const f = scanTarball(tgz);
    const leak = long.replace(/^package\//, "");
    expect([...new Set(f.map((x) => x.file))].sort()).toEqual([leak, "dist/blob.bin"].sort());
    expect(f.filter((x) => x.file === leak).map((x) => x.rule)).toEqual(["e-mail address"]);
    expect(f.filter((x) => x.file === "dist/blob.bin").map((x) => x.rule)).toContain("jira site (owner)");
  });
});

describe("T37a scanner: the placeholder forms are not findings (a clean tree is clean)", () => {
  it("[missing] guides, examples and code with placeholder paths, sites and e-mails give no finding", () => {
    const root = tree({
      "INSTALL.md": [
        "file:///C:/work/hello-ultron on Windows, file:///home/you/hello-ultron on Linux",
        "C:\\Users\\<you>\\AppData and C:\\Users\\%USERNAME%\\x and /Users/$USER/x and /home/<name>/x",
        "Jira at example.atlassian.net or your-site.atlassian.net; mail t16@example.com or a@b.test",
        "https://github.com/users/someone and api/home/index.html and the `/home/` prefix",
      ].join("\n"),
      "reference/facts.yaml": "jira:\n  site: example.atlassian.net\n  project: ESC\n  epic: ESC-1\n",
      "dist/x.js": 'const re = /^sk-ant-/; const home = "/home/"; const t = "token";\n',
      "dist/x.js.map": `{"mappings":"${"AAAA,CAAC;".repeat(50)}"}`,
    });
    expect(treeFiles(root)).toHaveLength(4);
    expect(scanTree(root).map((f) => `${f.file}: ${f.rule}: ${f.match}`)).toEqual([]);
  });
});

// ---------------------------------------------------------------- tiny tar writer (ustar), for the consumer test

function header(name: string, size: number, type: string): Buffer {
  const h = Buffer.alloc(512, 0);
  h.write(name.slice(0, 100), 0, "utf8");
  h.write("0000644\0", 100, "latin1");
  h.write("0000000\0", 108, "latin1");
  h.write("0000000\0", 116, "latin1");
  h.write(`${size.toString(8).padStart(11, "0")}\0`, 124, "latin1");
  h.write("00000000000\0", 136, "latin1");
  h.write("        ", 148, "latin1");
  h.write(type, 156, "latin1");
  h.write("ustar\0", 257, "latin1");
  h.write("00", 263, "latin1");
  let sum = 0;
  for (const b of h) sum += b;
  h.write(`${sum.toString(8).padStart(6, "0")}\0 `, 148, "latin1");
  return h;
}

const pad = (b: Buffer) => Buffer.concat([b, Buffer.alloc((512 - (b.length % 512)) % 512, 0)]);
const tarEntry = (name: string, data: Buffer) => Buffer.concat([header(name, data.length, "0"), pad(data)]);

function paxEntry(path: string): Buffer {
  const body = (n: number) => `${n} path=${path}\n`;
  let len = body(0).length;
  while (body(len).length !== len) len = body(len).length;
  const rec = Buffer.from(body(len), "utf8");
  return Buffer.concat([header("PaxHeader/x", rec.length, "x"), pad(rec)]);
}
