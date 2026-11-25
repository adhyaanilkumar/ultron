// T23 fixture: writes about 3 MB to stdout and 1 MB to stderr, then a final marker, then exits 0.
const line = `${"x".repeat(1023)}\n`;
for (let i = 0; i < 3072; i++) process.stdout.write(line);
for (let i = 0; i < 1024; i++) process.stderr.write(line);
process.stdout.write("BIG-END-T23\n");
