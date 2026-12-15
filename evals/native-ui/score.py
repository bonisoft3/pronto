"""Replay the first and submitted builds without model access."""

import argparse
import concurrent.futures
import json
from pathlib import Path
import re
from pilot import CASES, HERE, REPO, build, dump, run, seed_library

REQUIRED = {
    "accordion": {"initial", "keyboard", "transient"},
    "date": {"initial", "edit", "restore"},
    "command": {"dismiss", "oneSend", "restore"},
    "toast": {"show", "dismiss", "disposed", "transient"},
    "crop": {"rotate"},
}


def replay(candidate, library, task):
    encoding = seed_library(library, candidate)
    with build(candidate, encoding, True) as app:
        report = json.loads(
            run(
                [
                    "deno",
                    "run",
                    "--no-lock",
                    "-A",
                    str(HERE / "browser.ts"),
                    str(app / "site/index.html"),
                    task,
                ]
            )
        )
        cfg = json.loads((app / "shell/shell.json").read_text())
        owners = sorted(
            {d["dom"]["profile"] for d in cfg["hostDom"].values() if "dom" in d}
        )
        passed = (
            not report.get("error")
            and not report["errors"]
            and all(report["checks"].get(k) for k in REQUIRED[task])
        )
        return {"behavior": passed, "profiles": owners, "browser": report}


def score(folder, case):
    condition, library, task = case
    directory = folder / "-".join(case)
    result = json.loads((directory / "result.json").read_text())
    events = json.loads((directory / "events.json").read_text())
    attempts = [
        e
        for e in events
        if e["tool"] == "generate" and e["result"].startswith("Generation ")
    ]
    if len(attempts) != result["attempts"]:
        raise ValueError("Attempt trace is incomplete")
    generations = [e["result"] == "Generation succeeded." for e in attempts]
    first_error = next(
        (
            e["result"].removeprefix("Generation failed. ").strip()
            for e in attempts
            if e["result"].startswith("Generation failed.")
        ),
        None,
    )
    outcomes = {}
    for i in sorted({0, len(attempts) - 1}):
        if i < 0:
            continue
        outcomes[i] = (
            replay(attempts[i]["input"], library, task)
            if generations[i]
            else {"behavior": False, "profiles": []}
        )
    return {
        "case": "-".join(case),
        "model": result["model"],
        "generations": generations,
        "authored": [e["input"] for e in attempts],
        "first": outcomes.get(0),
        "final": outcomes.get(len(attempts) - 1),
        "firstDiagnostic": re.sub(
            r"native-ui-trial-[\w-]+",
            "native-ui-trial",
            first_error.replace(str(REPO) + "/", ""),
        )
        if first_error
        else None,
        "resources": [e["input"] for e in events if e["tool"] == "docs"],
        "previewCalls": sum(e["tool"] == "preview" for e in events),
        "summary": result["summary"],
        "elapsed": result["elapsed"],
    }


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("trials", type=Path)
    parser.add_argument("output", type=Path)
    args = parser.parse_args()
    with concurrent.futures.ThreadPoolExecutor(3) as pool:
        data = list(pool.map(lambda c: score(args.trials, c), CASES))
    dump(args.output, data)
