// What every fixture of test/test-run.test.ts does first: say which temp folder it was given, and leave a folder
// there, as the office's test files do.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
export function leave() {
  fs.mkdtempSync(path.join(os.tmpdir(), "office-left-"));
  fs.writeFileSync(process.env.RUN_MARK, os.tmpdir());
}
