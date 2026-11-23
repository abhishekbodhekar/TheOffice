---
name: browser-check
description: Open a web page in a headless browser to check that it really works - load it, read console errors and failed requests, click through a flow, take a screenshot. Use after building or changing anything a person will see in a browser, and before reporting such work as done.
---
# Check a page in a real browser

A page that builds is not a page that works. Open it.

## If the office has a browser tool server
Tools named `mcp__playwright__*` mean the owner added one. Use those: navigate, snapshot, click, type, take a screenshot. Skip the script below.

## Otherwise: a short Playwright script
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

If `playwright` is not installed: `npm i -D playwright` in the project, then `npx playwright install chromium`. On a Linux server the browser's system libraries need the owner once (`npx playwright install-deps chromium` asks for root): tell the owner instead of trying around it.

## What to check
1. The page loads with no console error and no failed request.
2. The flow you built works end to end, with real clicks and typing.
3. The unhappy path: wrong input, empty state, a slow or failing request.
4. A narrow screen (`viewport: { width: 390, height: 844 }`).
5. Look at the screenshot yourself (open the file). Text cut off, things on top of each other and unstyled parts only show there.

## Report
Say which pages and flows you opened, what you saw, and where the screenshots are. Delete the script and screenshots when the job does not want them kept; do not commit them by accident.
