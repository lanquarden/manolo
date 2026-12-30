// The only entry point. No configuration, imports, IPC readiness or service mode.
process.stderr.write('check-status unavailable: protected host attestation absent\n');
process.exitCode = 1;
