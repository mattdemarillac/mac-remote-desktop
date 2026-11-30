#!/usr/bin/env python3
"""Run a command inside a pseudo-terminal and type into it (used by users.test.mjs to test the password prompt).

usage: pty_run.py '[["wait for text", "keys to type"], ...]' command [args...]
Prints everything the command wrote to its terminal; exits with the command's status."""
import json, os, pty, select, sys, time

steps = json.loads(sys.argv[1])
cmd = sys.argv[2:]
pid, fd = pty.fork()
if pid == 0:
    os.execvp(cmd[0], cmd)
out = b""

def read_until(text, timeout=8):
    global out
    end = time.time() + timeout
    while time.time() < end and (text is None or text.encode() not in out):
        r, _, _ = select.select([fd], [], [], 0.1)
        if r:
            try:
                d = os.read(fd, 4096)
            except OSError:
                return
            if not d:
                return
            out += d

for expect, keys in steps:
    read_until(expect)
    os.write(fd, keys.encode())
read_until(None, 1.5)  # drain
try:
    _, status = os.waitpid(pid, 0)
except ChildProcessError:
    status = 0
sys.stdout.write(out.decode(errors="replace"))
sys.exit(os.waitstatus_to_exitcode(status))
