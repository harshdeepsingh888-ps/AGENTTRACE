# OS: Deadlock

A deadlock is a set of processes in which each one waits for a resource
held by another in the set, so none of them can ever continue.

## The four Coffman conditions

A deadlock can happen only when all four hold at once:

1. **Mutual exclusion**: at least one resource can be held by only one
   process at a time (a printer, a write lock).
2. **Hold and wait**: a process holds one resource while it waits for
   another.
3. **No preemption**: a resource is released only by the process holding
   it; the OS cannot take it away.
4. **Circular wait**: there is a cycle P1 -> P2 -> ... -> Pn -> P1 in which
   each process waits for a resource the next one holds.

Break any one condition and deadlock becomes impossible.

## Handling deadlock

- **Prevention**: design so one condition can never hold. Example: number
  every resource and always acquire in increasing order, which rules out
  circular wait.
- **Avoidance**: grant a request only if the system stays in a safe state
  (the Banker's algorithm checks this using each process's maximum need).
- **Detection and recovery**: let deadlocks happen, find cycles in the
  wait-for graph, then kill a process or roll one back.
- **Ignore it** (the "ostrich algorithm"): what most desktop OSes do for
  rare cases, leaving it to the user to restart.

## Exam traps

- Deadlock is not starvation: a starving process could run, but is always
  passed over; deadlocked processes cannot run at all.
- A cycle in a resource-allocation graph means deadlock only when every
  resource has a single instance.
