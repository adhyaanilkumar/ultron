// T23 fixture: prints its argv (after the script) and cwd as JSON on stdout.
process.stdout.write(JSON.stringify({ argv: process.argv.slice(2), cwd: process.cwd() }));
