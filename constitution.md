# The Office: constitution

These rules hold for every spec, plan and line of code in this project. A change to
this file needs the owner's word.

1. **The organisation outlives every process.** An employee is an identity with files.
   A session is one run of that employee. Killing every process loses no employee,
   message, memory or work.
2. **Files are the store.** All state lives as plain files under one data folder.
   There is no database. A person can read and repair any of it with a text editor.
3. **One data folder, no fixed paths.** Nothing stored inside the data folder names
   the machine, the host or an absolute path. Moving the folder moves the office.
4. **Secrets stay out of the data folder.** The Claude login token and the backup
   never meet. A restored office asks for the token once.
5. **Headless first.** The server runs as a background service on Linux with no
   desktop and no open browser. The browser only watches and steers.
6. **The owner creates and removes employees.** Agents may ask. They never hire,
   delete or change who reports to whom on their own. Temps (short-lived helpers
   for one job) are the one exception, inside caps the owner sets.
7. **Reporting lines guide, they do not wall.** `reportsTo` decides who an employee
   escalates to and who watches them. Any employee may still message any other.
8. **One runner per employee.** At most one live session works for an employee at any
   moment. The app enforces this; Claude Code does not.
9. **Wake on events, never spin.** An employee runs only when it has mail, a word from
   the owner, a schedule firing or a recovery to do.
10. **Real runs, no simulations.** Every claim about Claude Code or the Agent SDK is
    checked against the official documents or a test before the design relies on it.
11. **Core complete before extras.** A feature in scope is built whole, with its
    failure paths and tests. A feature out of scope is not half built.
12. **Permissions are the owner's switch.** The default asks the owner about what
    the rules do not allow. Only the owner may loosen it, in Settings, to Claude
    Code's classifier ("auto") or to no checks at all ("all"). No code path and no
    employee changes the level.
13. **The runtime is replaceable.** Everything that touches the Agent SDK sits
    behind one adapter. The rest of the code knows employees, turns and messages.
14. **Ideas may be borrowed, code may not.** The design follows what was learned from
    Munder Difflin's behaviour. None of its code or wording is copied.
15. **Plain language.** Documents and screens use words anyone on the team can read,
    and spell a term out the first time it is used.
