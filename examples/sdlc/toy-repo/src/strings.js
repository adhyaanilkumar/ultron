/** Upper-cases the first letter of `s`. */
function capitalize(s) {
  return s.length === 0 ? s : s[0].toUpperCase() + s.slice(1);
}

module.exports = { capitalize };
