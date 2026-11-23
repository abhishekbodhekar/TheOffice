---
name: release-check
description: Go through what a production release needs before code ships - secrets, configuration, errors, data changes, security, performance, tests, rollback. Use before a deploy, before telling the owner something is ready for real users, or when asked whether a project is production ready.
---
# Is it ready for real users?

Check each line for real and write down how. Report three lists: passes, fails (with file and line), not checked (with why). A fail under **Must** blocks the release.

## Must
- **No key in the code or its history.** Search the working copy and `git log -p` for keys, tokens and passwords. Keys come from the environment; in the office, through `office-secret`.
- **Configuration is outside the code.** Addresses, ports and switches come from the environment, with a documented example file and no real values in it.
- **It starts clean from nothing.** A fresh clone, the documented install and start commands, and it runs. Lock files are committed.
- **Tests pass, on the commit that ships.** Run them yourself.
- **Input from outside is checked.** Every request body, parameter and upload is validated on the server. Queries are parameterised. Output put in a page is escaped.
- **Who may do what is enforced on the server**, for every route, not only hidden in the page.
- **Errors are handled.** A failing dependency gives the user a clear message and the log a full one. No stack trace or internal detail reaches the user.
- **Data changes are safe.** A migration runs on a copy of real-sized data, can be run twice without harm, and has a way back. There is a backup from before it.
- **There is a way back.** The previous version can be put back in minutes, and someone has tried it.

## Should
- **Logs say what happened** (who, what, when, how long) and never hold a key, a password or personal data.
- **A health address** that says the app and what it depends on are up.
- **Limits:** timeouts on every outside call, a size limit on every upload and body, a rate limit on login and other costly routes.
- **Dependencies:** `npm audit` (or the project's equal) shows nothing high or critical; nothing unused.
- **Performance where it counts:** the slowest page and the heaviest query measured with realistic data.
- **The page works** in a real browser, on a narrow screen, with the keyboard alone (the `browser-check` skill).
- **Documentation:** how to install, configure, run, deploy, roll back, and who to tell when it breaks.

## Report
Lead with the verdict: ready, ready after the listed fixes, or not ready. Then the three lists.
