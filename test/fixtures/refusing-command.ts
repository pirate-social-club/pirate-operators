// Lab only. A command that refuses with the given text on stderr, as the operator commands do.
process.stderr.write(process.argv[2] + "\n");
process.exitCode = 2;
