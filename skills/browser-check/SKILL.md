---
name: browser-check
description: Open a web page in a headless browser to check that it really works - load it, read console errors and failed requests, click through a flow, take a screenshot. Use after building or changing anything a person will see in a browser, and before reporting such work as done.
---
# Check a page in a real browser

A page that builds is not a page that works. Open it.

## If the office has a browser tool server
Tools named `mcp__playwright__*` mean the owner added one. Use those: navigate, snapshot, click, type, take a screenshot. Skip the script below.

## Otherwise: a short Playwright script
The office has **one browser, shared by everyone**: Playwright's Chromium in `~/.cache/ms-playwright`, outside the office's data folder, with its system libraries and fonts installed on the machine.
- Use Playwright **1.58.0** (`npm i -D playwright@1.58.0`). It runs the Chromium build that is installed there (1208). Another version wants another build that is not there.
- **Never install a browser into your own folder or a project**, and do not set `PLAYWRIGHT_BROWSERS_PATH`. Never run `npx playwright install`: the browser is already there. A browser is about 450 MB, and a copy in your folder used to end up in every backup. Backups now leave such folders out, so a private copy would also be gone after a restore.
- If the shared browser does not start, tell your manager. Do not work around it with a copy of your own or with libraries unpacked into your folder.

Start the app first, on a port of your own (never one another employee uses), and stop it when you are done.

```js
// check.mjs  -  run with: node check.mjs http://localhost:5173/
import { chromium } from "playwright";
const url = process.argv[2];
const browser = await chromium.launch();           // headless
const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
const problems = [];
page.on("console", (m) => { if (m.type() === "error") problems.push(`console: ${m.text()}`); });
page.on("pageerror", (e) => problems.push(`page error: ${e.message}`));
page.on("requestfailed", (r) => problems.push(`request failed: ${r.url()}`));
page.on("response", (r) => { if (r.status() >= 400) problems.push(`${r.status()} ${r.url()}`); });
await page.goto(url, { waitUntil: "networkidle" });
// Walk the flow you built, e.g.:
// await page.getByLabel("Email").fill("a@b.co"); await page.getByRole("button", { name: "Sign in" }).click();
await page.screenshot({ path: "check.png", fullPage: true });
console.log(problems.length ? problems.join("\n") : "no errors");
await browser.close();
process.exit(problems.length ? 1 : 0);
```

If `playwright` is not installed in the project: `npm i -D playwright@1.58.0`. That is all: the browser is shared, so do not install one.

## What to check
1. The page loads with no console error and no failed request.
2. The flow you built works end to end, with real clicks and typing.
3. The unhappy path: wrong input, empty state, a slow or failing request.
4. A narrow screen (`viewport: { width: 390, height: 844 }`).
5. Look at the screenshot yourself (open the file). Text cut off, things on top of each other and unstyled parts only show there.

## Report
Say which pages and flows you opened, what you saw, and where the screenshots are. Delete the script and screenshots when the job does not want them kept; do not commit them by accident.
