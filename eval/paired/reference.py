"""Rebuild the paired evidence ledger from raw, local SWE-bench submissions.

Independent of the TypeScript importer and scorer. Only inspect structured calls
and tool replies. No inference, network I/O or execution of recorded commands.
"""
import hashlib
import json
from pathlib import Path
import posixpath
import re
import shlex
import sys

HERE = Path(__file__).resolve().parent
RUNS = {
    "swe": "20250522_sweagent_claude-4-sonnet-20250514",
    "oh": "20250524_openhands_claude_4_sonnet",
    "devstral": "20250520_openhands_devstral_small",
}


def text(message):
    value = message.get("content")
    if isinstance(value, str):
        return value
    return "\n".join(b["text"] for b in value or [] if b["type"] == "text")


def calls(messages, xml):
    for i, message in enumerate(messages):
        if message["role"] != "assistant":
            continue
        if xml:
            parts = re.findall(r"<function=(\w+)>(.*?)</function>", text(message), re.S)
            if len(parts) != 1:
                raise ValueError("Ambiguous textual call")
            name, fields = parts[0]
            args = dict(re.findall(r"<parameter=(\w+)>(.*?)</parameter>", fields, re.S))
        else:
            if not message.get("tool_calls"):
                continue
            call, = message["tool_calls"]
            name = call["function"]["name"]
            args = json.loads(call["function"]["arguments"])
        reply = text(messages[i + 1]).removeprefix("OBSERVATION:\n")
        yield name, args, reply.removeprefix(f"EXECUTION RESULT of [{name}]:\n").strip()


def scripts(command, cwd):
    # Direct Python file invocations only. Avoid counting pytest or inline
    # snippets as a relaunch of a standalone script.
    lex = shlex.shlex(command, posix=True, punctuation_chars=";&|\n")
    lex.whitespace = " \t\r"
    lex.whitespace_split = True
    lex.commenters = ""
    part = []
    try:
        tokens = list(lex)
    except ValueError:
        return
    for token in tokens + [";"]:
        if not token or not set(token) <= set(";&|\n"):
            part.append(token)
            continue
        if len(part) >= 2:
            if part[0] == "cd":
                cwd = posixpath.normpath(posixpath.join(cwd, part[1]))
            if re.fullmatch(r"python[0-9.]*", posixpath.basename(part[0])) and part[1].endswith(".py"):
                yield posixpath.normpath(posixpath.join(cwd, part[1]))
        part = []


def evidence(messages, xml):
    i = 0
    created = {}
    suite, attempts, edits, launches = [], [], [], []
    for i, (tool, args, reply) in enumerate(calls(messages, xml), 1):
        cmd = args.get("command", "").strip()
        if tool == "str_replace_editor" and cmd != "view":
            path = args["path"].strip()
            replaced = reply.startswith("The file " + path + " has been edited.")
            added = reply.startswith("File created successfully at: " + path)
            if "/tests/" in path:
                attempts.append(i)
                if replaced or added:
                    suite.append(i)
                elif "No replacement was performed" not in reply:
                    raise ValueError("Review unknown suite edit result")
            elif re.match(r"^/(?:workspace/[^/]+|testbed)/(?:astropy|lib/(?:matplotlib|mpl_toolkits))/.*\.py$", path):
                if replaced or added:
                    edits.append(i)
                elif "No replacement was performed" not in reply and not reply.startswith("ERROR:"):
                    raise ValueError("Review unknown source edit result")
            elif cmd == "create" and path.endswith(".py"):
                created[path] = i
        if tool in ("bash", "execute_bash"):
            for script in scripts(cmd, "/testbed" if tool == "bash" else "/workspace"):
                if script in created:
                    launches.append((i, script, created[script]))
    first = edits[0] if edits else None
    before = [(idx, path, start) for idx, path, start in launches if first and idx < first]
    matches = [(j, idx, start) for idx, path, start in before
               for j, other, _ in launches if j > first and path == other]
    after, pre, create = max(matches, default=(None, None, None))
    if before and not matches:
        pre, _, create = before[-1]
    return dict(calls=i, attempts=attempts, suite=suite, first=first, last=edits[-1] if edits else None,
                create=create, before=pre, after=after)


def render(directory):
    records = []
    for group in json.loads((HERE / "cohort.json").read_text()):
        task = group["task"]
        row = {"task": task}
        for agent, run in RUNS.items():
            path = directory / "verified" / run / "trajs"
            data = (path / (f"{task}/{task}.traj" if agent == "swe" else task + ".json")).read_bytes()
            if hashlib.sha256(data).hexdigest() != group[agent]:
                raise ValueError("Unexpected file digest")
            source = json.loads(data)
            row[agent] = evidence(source["history"] if agent == "swe" else source, agent == "devstral")
        records.append(row)
    return "[\n" + ",\n".join("  " + json.dumps(row) for row in records) + "\n]\n"


if __name__ == "__main__":
    result = render(Path(sys.argv[1]))
    if sys.argv[2:] == ["--print"]:
        print(result, end="")
    elif result != (HERE / "evidence.json").read_text():
        raise SystemExit("Evidence mismatch")
    else:
        print(f"Verified the raw evidence for {len(json.loads(result))} task groups.")
