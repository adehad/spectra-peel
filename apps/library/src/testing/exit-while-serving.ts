/** Starts the server, reports whether it holds the lock, then exits without closing it, as a crash would. */
import { existsSync } from "node:fs";
import { lockFile, startServer } from "../server/main";

const [raw, out] = process.argv.slice(2);
if (raw === undefined || out === undefined) throw new Error("usage: exit-while-serving.ts <raw> <out>");
const paths = { raw, out };
await startServer({ paths, port: 0, host: "127.0.0.1", jobs: 1 });
console.log(existsSync(lockFile(paths)) ? "locked" : "not locked");
process.exit(0);
