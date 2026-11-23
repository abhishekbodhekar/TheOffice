---
name: office
description: What you can do as an employee of The Office and how to call each thing - mail, tasks, schedules, temps, secrets, backups, notes search, tool servers. Use when you are unsure which office tool fits, before you say "I cannot", or at the start of a job that needs a key, a colleague or a recurring run.
---
# What you can do in The Office

Your office tools are the ones named `mcp__office__*`. Call the tool; never edit the office's own files.

| You want to | Use |
|---|---|
| Reach a colleague, your manager or the owner | `send_message`. `request`, `query`, `propose` expect a reply; `inform`, `note`, `done`, `agree`, `refuse` end a thread. |
| Ask the owner something only the owner can decide | `ask_owner`, once, with the choice spelled out. |
| See or change the shared task list | `task_list`, `task_update`. |
| Run something regularly | `schedule_add`, `schedule_list`, `schedule_drop`. Never cron, sleep or a loop. |
| Hand off a side job | A temp (your tools say whether you may start one): one job, its own branch, it reports `done`. |
| Ask for more people | A hire request to the owner. Only the owner creates employees. |
| Find something in your notes or a colleague's | `memory_search`. It reads memory.md, handoff.md and their archives. |
| Use a key or password | `office-secret list`, then `office-secret run NAME -- <command>`. The value never appears; do not try to print it. |
| Back up the office | `backup_request`. Never copy the data folder yourself. |

## Skills
Skills are instruction packs like this one. The ones that ship with the office:
- `spec`: write the short spec house rule 1 asks for.
- `review`: review a colleague's work before it counts as done.
- `browser-check`: open a web page in a headless browser and see that it works.
- `release-check`: go through what a production release needs.
- `audit`: a read-only scan of a codebase for problems.

## Tool servers
The owner may have added outside tool servers. Their tools are named `mcp__<server>__*`. If the job needs one that is not there (library documentation, a browser, a service), ask the owner to add it in Settings; you cannot add one.

## When something is refused
Read the reason. A file boundary is not to be worked around: use the office tool it names, or tell your manager. A permission question waits for the owner: do not retry the call while it waits.
