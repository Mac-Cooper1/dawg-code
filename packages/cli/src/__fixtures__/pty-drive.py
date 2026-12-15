"""Runs a command in a pseudo-terminal and types into it, each time its output shows what is waited for.

    python3 pty-drive.py '<json>'

The JSON holds "argv" (the command), and "steps": [[wait_for, type], ...]. A step whose wait_for is
"" types at once. Prints one JSON line: the exit code (null if it did not end in time) and what it
printed.
"""

import json
import os
import pty
import select
import sys
import time

plan = json.loads(sys.argv[1])
pid, fd = pty.fork()
if pid == 0:
    os.execvp(plan["argv"][0], plan["argv"])

output = b""
seen = 0
deadline = time.time() + plan.get("timeout", 60)
steps = list(plan["steps"])
code = None
while time.time() < deadline:
    if steps and steps[0][0].encode() in output[seen:]:
        seen = output.index(steps[0][0].encode(), seen) + len(steps[0][0].encode())
        os.write(fd, steps.pop(0)[1].encode())
        continue
    ready, _, _ = select.select([fd], [], [], 0.1)
    if ready:
        try:
            chunk = os.read(fd, 4096)
        except OSError:
            chunk = b""
        output += chunk
    done, status = os.waitpid(pid, os.WNOHANG)
    if done:
        code = os.waitstatus_to_exitcode(status)
        break
if code is None:
    os.kill(pid, 9)
print(json.dumps({"code": code, "output": output.decode("utf-8", "replace"), "left": steps}))
