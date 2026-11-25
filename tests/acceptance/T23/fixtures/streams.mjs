// T23 fixture: writes a marker to stdout and one to stderr, then exits with the code given as argv[2].
process.stdout.write("OUT-MARK-T23\n");
process.stderr.write("ERR-MARK-T23\n");
process.exitCode = Number(process.argv[2] ?? "0");
