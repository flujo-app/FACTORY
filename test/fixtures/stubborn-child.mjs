// A command an agent left running that ignores SIGTERM, as dev servers and test watchers can. It writes its process id
// to the file named by its first argument once it ignores the signal, and then runs until it is killed.
import { writeFileSync } from 'node:fs';

process.on('SIGTERM', () => {});
writeFileSync(process.argv[2], String(process.pid));
setInterval(() => {}, 1000);
