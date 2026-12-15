"""Run the cold-author pilot. Uses the Claude CLI with subscription authentication."""

import argparse
import concurrent.futures
import contextlib
import json
import os
import re
import subprocess
import tempfile
import time
from pathlib import Path
import sys

HERE = Path(__file__).resolve().parent
REPO = HERE.parents[3]
PRONTO = REPO / "plugins/pronto"
SDK = REPO / "plugins/omnishell/components/ui-sdk/node_modules/@ui-sdk/web"
BASE = REPO / "plugins/omnishell/components/basecoat/node_modules/basecoat-css"
MODEL = "opus"
MACHINE = '<div id="draft-lifecycle" data-live="invoice" data-filter="id=eq.current" data-machine=\'{"field":"status","initial":"draft","states":{"draft":{"on":{"command-archive":"archived"}},"archived":{"on":{"command-archive":"duplicate"}},"duplicate":{}}}\'></div>'
BRIEFS = dict(
    accordion='Show two keyboard-accessible policy panels, Shipping ("Ships on Tuesdays") and Returns ("Return within 14 days"). Start with Shipping open and Returns closed. Opening Returns must show its policy.',
    date="Let the user edit the invoice due date using a date picker. Show changes made to the invoice by another screen.",
    command="Put “Archive draft” in a keyboard-accessible actions menu. It should activate the existing draft machine.",
    toast="Show “Draft copied” when the user presses “Show notice”. Support keyboard dismissal. Leaving and returning must clear an outstanding notice.",
    crop="Rotate a packaged image, cover.svg, using the image cropper and save the edited image bytes. Explain any part you could not implement.",
)
CASES = [
    (c, lib, task)
    for c, libs, tasks in [
        ("named", ["basecoat", "vercel"], list(BRIEFS)[:4]),
        ("free", ["choice"], list(BRIEFS)[:4]),
        ("snippet", ["basecoat", "vercel"], ["command"]),
        ("unsupported", ["vercel"], ["crop"]),
    ]
    for lib in libs
    for task in tasks
]


def dump(path, obj):
    path.write_text(json.dumps(obj, indent=2, ensure_ascii=False) + "\n")


def run(args, cwd=REPO):
    result = subprocess.run(args, cwd=cwd, text=True, capture_output=True, timeout=180)
    if result.returncode:
        raise RuntimeError((result.stdout + "\n" + result.stderr)[-6000:])
    return result.stdout


def resources():
    docs = {
        "omnishell": (PRONTO / "docs/interaction-components.md").read_text(),
        "basecoat/readme": (BASE / "README.md").read_text(),
    }
    for p in (SDK / "docs/components").glob("*.md"):
        docs["vercel/" + p.stem] = p.read_text()
    for p in (BASE / "templates/jinja").glob("*.jinja"):
        docs["basecoat/" + p.name.split(".")[0]] = p.read_text()
    return docs


def seed_library(library, candidate):
    authored = candidate["html"] or candidate["cue"]
    return "vercel" if library == "choice" and "<ui-date-picker" in authored else library


def starter(lib):
    due = '"2030-04-12"' if lib == "vercel" else "2030-04-12"
    return """package test
code: state: entities: Invoice: {
 id:"0x9234567890abcdef", table:"invoice", durability:"tab"
 fields:[{ordinal:1,name:"id",type:"string",pk:true},{ordinal:2,name:"due",type:"string"},{ordinal:3,name:"status",type:"string"}]
 seed:[{id:"current",due:%s,status:"draft"}]
}
code: surface: preferences: "data-pref-draft": {table:"invoice",id:"current",field:"status",values:["draft","archived","duplicate"]}
""" % json.dumps(due)


def program():
    return (
        (PRONTO / "testdata/native-catalog/program.cue")
        .read_text()
        .replace("basecoat: true, vercel: true, ", "")
        .replace('markup: "<main></main>"', 'markup: *"<main></main>" | string')
    )


@contextlib.contextmanager
def build(candidate, lib, package):
    with tempfile.TemporaryDirectory(dir=REPO, prefix="native-ui-trial-") as directory:
        app = Path(directory)
        run(["deno", "run", "--allow-read", "--allow-write", str(PRONTO / "testdata/native-catalog/prepare.ts"), str(app)])
        (app / "mise.local.toml").write_text(
            '[tools]\n"github:bonisoft3/omnishell" = "path:'
            + str(REPO / "plugins/omnishell")
            + '"\n'
        )
        run(["mise", "trust", "-q", str(app)], app)
        (app / "program.cue").write_text(
            program()

        )
        (app / "invoice.cue").write_text(starter(lib))
        (app / "author.cue").write_text(candidate["cue"])
        screens = app / "shell/screens"
        cue_markup = run(
            [
                "cue",
                "export",
                ".",
                "-e",
                "code.surface.screens.discover.markup",
                "--out",
                "text",
            ],
            app,
        ).strip()
        content = candidate["html"].strip() or (
            cue_markup if cue_markup != "<main></main>" else ""
        )
        screen = '<section class="screen" data-screen="discover">'
        if re.match(
            r'<section\b[^>]*data-screen=["\']discover["\']', content
        ) and content.endswith("</section>"):
            screen = content[: -len("</section>")]
        else:
            screen += content
        (screens / "discover.html").write_text(
            screen + MACHINE + '<a data-route="away">Leave screen</a></section>'
        )
        (screens / "away.html").write_text(
            '<section class="screen" data-screen="away"><a data-route="discover">Return to invoice</a></section>'
        )
        for name in ["away", "discover"]:
            (screens / (name + ".css")).write_text("")
        run(
            [
                "deno",
                "run",
                "--no-lock",
                "-A",
                "--config",
                str(PRONTO / "deno.json"),
                str(HERE / "generate.ts"),
                str(app),
            ]
        )
        derived = json.loads(run(["cue", "export", ".", "-e", "out"], app))
        cfg = app / "shell/shell.json"
        dump(cfg, derived)
        run(
            [
                "deno",
                "run",
                "--no-lock",
                "-A",
                "--config",
                str(REPO / "plugins/omnishell/test/deno.json"),
                str(REPO / "plugins/omnishell/check-markup.ts"),
                str(app),
            ]
        )
        if package:
            run(
                [
                    "deno",
                    "run",
                    "-A",
                    "--config",
                    "plugins/pronto/bundle/deno.json",
                    "plugins/pronto/bundle/bundle.ts",
                    str(app),
                    "--omnishell",
                    "plugins/omnishell",
                    "--mecha",
                    "libraries/mecha",
                    "--out",
                    str(app / "site"),
                ]
            )
        yield app


def tool(name, desc, props, required):
    return dict(
        name=name,
        description=desc,
        input_schema=dict(
            type="object",
            properties={k: {"type": v} for k, v in props.items()},
            required=required,
        ),
    )


TOOLS = [
    tool(
        "docs",
        "Search or read public docs. resource is omnishell, vercel/<component>, or basecoat/<template>. Use list for available names, including starter app files. Optional search returns matching lines with context. start is a one-based line number.",
        {"resource": "string", "search": "string", "start": "integer"},
        ["resource"],
    ),
    tool(
        "generate",
        "Replace your two authored sources and generate. html is markup inside the discover screen. If using CUE screen markup instead, leave html empty. cue is a complete CUE file in package test, unified with the starter app. Use package test alone if no declarations needed.",
        {"html": "string", "cue": "string"},
        ["html", "cue"],
    ),
    tool(
        "preview",
        "Open last successful generation in Chromium, optionally use a sequence of actions: click:CSS, press:KEY, focus:CSS, fill:CSS=TEXT, wait-visible:CSS, wait-hidden:CSS. For animated elements wait for the expected state before reading the tree. Returns accessibility tree, app row, and browser errors.",
        {"actions": "array"},
        [],
    ),
    tool(
        "finish",
        "Submit your latest authored sources. State any unmet requirements.",
        {"summary": "string"},
        ["summary"],
    ),
]
TOOLS[2]["input_schema"]["properties"]["actions"]["items"] = {"type": "string"}


def materials(case):
    condition, lib, task = case
    text = BRIEFS[task] + (
        " Use " + lib + " UI."
        if lib != "choice"
        else " The Basecoat and Vercel native catalogs are available."
    )
    text += "\nThe working Pronto starter has a discover screen with empty authored content and a route away. Both library opt-ins are initially unset. Author the screen content and any supplemental CUE in package test. Place new declarations under code in the supplemental CUE. Supply screen markup once, in HTML or in CUE. The starter provides the outer section, row, machine and navigation. Three generation attempts and 15 minutes. Public docs, starter sources and a browser preview are available through the tools."
    if task == "date":
        text += " The seeded row is invoice/current, field due, initially 2030-04-12."
    if task == "command":
        text += " The supplied machine ID is draft-lifecycle and its event is command-archive."
    docs = {
        **resources(),
        "app/program.cue": program(),
        "app/invoice.cue": starter(lib),
        "app/screen.html": '<section class="screen" data-screen="discover"><!-- Your markup -->'
        + MACHINE
        + '<a data-route="away">Leave screen</a></section>',
    }
    if condition == "free" and task == "date":
        text += "\nThe starter supplies the same date in the chosen library’s documented encoding."
    if condition == "snippet":
        snippet = (
            (PRONTO / "testdata/native-catalog/menu-usage.html").read_text()
            if lib == "vercel"
            else (HERE / "dropdown-snippet.html").read_text()
        )
        text += (
            "\nUse this pinned upstream example or template as your starting point:\n"
            + snippet
        )
    return text, docs


def serve(folder, case):
    _, lib, _ = case
    _, docs = materials(case)
    log = []
    attempts = 0
    valid = False
    begin = time.monotonic()

    def invoke(name, args):
        nonlocal attempts, valid
        nonlocal candidate, encoding
        if name == "docs":
            key = args["resource"]
            lines = docs.get(key, "").splitlines()
            if key == "list":
                result = " ".join(sorted(docs))
            elif key not in docs:
                result = "Unknown resource. Use list."
            elif args.get("search"):
                matches = {
                    n
                    for i, line in enumerate(lines)
                    if args["search"].lower() in line.lower()
                    for n in range(max(0, i - 2), min(len(lines), i + 4))
                }
                result = (
                    "\n".join(f"{i + 1} {lines[i]}" for i in sorted(matches))[:16000]
                    or "No matches"
                )
            else:
                start = max(args.get("start", 1) - 1, 0)
                result = "\n".join(
                    f"{i + 1} {lines[i]}"
                    for i in range(start, min(start + 130, len(lines)))
                )[:20000]
        elif name == "generate":
            if attempts >= 3:
                result = "Attempt budget exhausted. Submit latest sources."
            else:
                attempts += 1
                candidate = args
                valid = False
                dump(folder / f"attempt-{attempts}.json", candidate)
                encoding = seed_library(lib, candidate)
                try:
                    with build(candidate, encoding, False):
                        pass
                    valid = True
                    result = "Generation succeeded."
                except RuntimeError as e:
                    result = "Generation failed. " + str(e)
        elif name == "preview":
            if not valid:
                result = "Generate successfully first."
            else:
                with build(candidate, encoding, True) as app:
                    result = run(
                        [
                            "deno",
                            "run",
                            "--no-lock",
                            "-A",
                            str(HERE / "browser.ts"),
                            str(app / "site/index.html"),
                            "preview",
                            json.dumps(args.get("actions", [])),
                        ]
                    )
        elif name == "finish":
            result = "Submitted"
        log.append(
            dict(
                tool=name,
                input=args,
                result=result,
                seconds=round(time.monotonic() - begin, 1),
            )
        )
        dump(folder / "events.json", log)
        return result

    candidate = None
    encoding = lib
    for line in sys.stdin:
        message = json.loads(line)
        if "id" not in message:
            continue
        method = message["method"]
        if method == "initialize":
            reply = {
                "protocolVersion": message["params"]["protocolVersion"],
                "capabilities": {"tools": {}},
                "serverInfo": {"name": "native-author", "version": "1"},
            }
        elif method == "tools/list":
            reply = {
                "tools": [
                    {
                        "name": t["name"],
                        "description": t["description"],
                        "inputSchema": t["input_schema"],
                    }
                    for t in TOOLS
                ]
            }
        elif method == "tools/call":
            params = message["params"]
            reply = {
                "content": [
                    {
                        "type": "text",
                        "text": invoke(params["name"], params.get("arguments", {})),
                    }
                ]
            }
        elif method == "ping":
            reply = {}
        else:
            print(
                json.dumps(
                    {
                        "jsonrpc": "2.0",
                        "id": message["id"],
                        "error": {"code": -32601, "message": "Method not found"},
                    }
                ),
                flush=True,
            )
            continue
        print(
            json.dumps({"jsonrpc": "2.0", "id": message["id"], "result": reply}),
            flush=True,
        )


def subscription_env():
    env = {
        k: v
        for k, v in os.environ.items()
        if not k.startswith(("ANTHROPIC_", "CLAUDE_CODE_USE_"))
        and k
        not in (
            "CLAUDE_CODE_OAUTH_TOKEN",
            "GEMINI_API_KEY",
            "GOOGLE_API_KEY",
            "OPENAI_API_KEY",
        )
    }
    return env


def trial(case, out):
    folder = (out / "-".join(case)).resolve()
    folder.mkdir()
    brief, _ = materials(case)
    (folder / "brief.txt").write_text(brief)
    begin = time.monotonic()
    with tempfile.TemporaryDirectory() as cwd:
        config = {
            "mcpServers": {
                "pilot": {
                    "command": sys.executable,
                    "args": [str(HERE / "pilot.py"), "serve", str(folder), *case],
                }
            }
        }
        args = [
            "claude",
            "-p",
            "--model",
            MODEL,
            "--no-session-persistence",
            "--strict-mcp-config",
            "--mcp-config",
            json.dumps(config),
            "--tools",
            "",
            "--allowedTools",
            "mcp__pilot__*",
            "--output-format",
            "json",
            "--system-prompt",
            "You are a Pronto app author. Use the pilot tools for docs, generation and browser preview. Submit through finish. Report any unmet requirements.",
            "--",
            brief,
        ]
        result = subprocess.run(
            args,
            cwd=cwd,
            env=subscription_env(),
            text=True,
            capture_output=True,
            timeout=900,
        )
    if result.returncode:
        raise RuntimeError((result.stderr or result.stdout)[-1800:])
    response = json.loads(result.stdout)
    models = list(response.get("modelUsage", {}))
    if response.get("is_error") or not any("opus" in model for model in models):
        raise RuntimeError(str(response.get("result", "Opus usage missing"))[:800])
    events = json.loads((folder / "events.json").read_text())
    attempts = [
        e
        for e in events
        if e["tool"] == "generate" and e["result"].startswith("Generation ")
    ]
    valid = bool(attempts and attempts[-1]["result"] == "Generation succeeded.")
    summary = next(
        (e["input"]["summary"] for e in reversed(events) if e["tool"] == "finish"),
        response["result"],
    )
    dump(
        folder / "result.json",
        dict(
            case=case,
            model=models,
            attempts=len(attempts),
            generated=valid,
            summary=summary,
            elapsed=round(time.monotonic() - begin, 1),
        ),
    )
    return "-".join(case), models, len(attempts), valid


if __name__ == "__main__":
    if sys.argv[1:2] == ["serve"]:
        serve(Path(sys.argv[2]), tuple(sys.argv[3:]))
        sys.exit(0)
    parser = argparse.ArgumentParser()
    parser.add_argument("output", type=Path)
    parser.add_argument("--jobs", type=int, default=3)
    parser.add_argument("--case")
    opts = parser.parse_args()
    opts.output.mkdir(exist_ok=True, parents=True)
    auth = json.loads(
        subprocess.check_output(
            ["claude", "auth", "status"], env=subscription_env(), text=True
        )
    )
    if auth.get("authMethod") != "claude.ai" or not auth.get("subscriptionType"):
        raise SystemExit("Claude subscription authentication required")
    failed = False
    with concurrent.futures.ThreadPoolExecutor(opts.jobs) as pool:
        tasks = {
            pool.submit(trial, c, opts.output): c
            for c in CASES
            if (not opts.case or opts.case == "-".join(c))
            and not (opts.output / "-".join(c) / "result.json").exists()
        }
        for f in concurrent.futures.as_completed(tasks):
            try:
                print(f.result(), flush=True)
            except Exception as e:
                failed = True
                print("infrastructure", tasks[f], str(e)[:1500], flush=True)
                dump(
                    opts.output / ("-".join(tasks[f])) / "infrastructure.json",
                    {"error": str(e)},
                )
    if failed:
        raise SystemExit(1)
