// Lab only. A command that refuses with the given code, as the operator commands do.
process.stdout.write(JSON.stringify({ error: process.argv[2] }) + "\n");
process.exitCode = 2;
