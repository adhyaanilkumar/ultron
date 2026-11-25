const test = require("node:test");
const assert = require("node:assert");
const { capitalize } = require("../src/strings.js");

test("capitalize upper-cases the first letter", () => {
  assert.equal(capitalize("hello"), "Hello");
  assert.equal(capitalize(""), "");
});
