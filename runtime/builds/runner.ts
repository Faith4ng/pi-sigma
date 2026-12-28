// A host loaded before the module move may still launch this path in tmux.
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { runJobRunner } from "../modules/job/runner.ts";

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) runJobRunner();
