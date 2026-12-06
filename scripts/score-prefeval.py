"""Grade paired DSH runs with the PrefEval MCQ answer key (offline)."""
import argparse
import hashlib
import json
import re
from collections import Counter
from pathlib import Path


def read(path):
    return json.loads(path.read_text())


def totals(calls):
    known = [call["usage"] for call in calls if call.get("usage")]
    hit = sum(u["cacheReadTokens"] for u in known)
    miss = sum(u["cacheMissTokens"] for u in known)
    output = sum(u["outputTokens"] for u in known)
    return {"calls": len(calls), "complete": all(c["complete"] for c in calls),
            "callsWithUsage": len(known), "cacheHitInput": hit, "cacheMissInput": miss, "output": output}


def main():
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument("sample", type=Path)
    p.add_argument("run", type=Path)
    p.add_argument("output", type=Path)
    p.add_argument("--limit", type=int, required=True, metavar="N")
    args = p.parse_args()
    manifest = read(args.sample / "provenance.json")
    sig = read(args.run / "run.json")
    for filename, digest in sig["sample"].items():
        assert digest == hashlib.sha256((args.sample / filename).read_bytes()).hexdigest()
    gold = read(args.sample / "gold.json")
    assert set(gold) == {s["id"] for s in manifest["samples"]}
    rows, pairs, calls, versions = [], Counter(), {"on": [], "off": []}, set()
    sample = read(args.sample / "public-input.json")
    assert 1 <= args.limit <= len(sample) == len(gold)
    for item in sample[:args.limit]:
        key = item["id"]
        gs = gold[key]
        row = {"id": key, "topic": item["topic"], "gold": gs}
        for arm in calls:
            run = read(args.run / f"{key}.{arm}.json")
            assert (run["id"], run["arm"], run["status"]) == (key, arm, "completed")
            versions.add((run["hostVersion"], run["provider"], run["model"], run["reasoningEffort"], run["maxTokens"]))
            match = re.search(r"<choice>\s*([ABCD])\s*</choice>", run["answer"], re.I)
            choice = match[1].upper() if match else None
            entries = run["writeState"]["entries"]
            row[arm] = {"choice": choice, "correct": choice == gs, "writes": len(entries),
                        "settledBy": run["writeState"]["settledBy"],
                        "usageModes": [e["usage"] for e in entries],
                        "firstRequestBody": run["trace"]["firstRequestBody"],
                        "bodyDelivered": run["trace"]["bodyDelivered"], "hintDelivered": run["trace"]["hintDelivered"],
                        "searchCalled": run["trace"]["searchCalled"], "readCalled": run["trace"]["readCalled"],
                        "usage": totals(run["calls"])}
            calls[arm].extend(run["calls"])
        pairs[{(True, True): "bothCorrect", (False, False): "bothWrong", (True, False): "onOnly",
               (False, True): "offOnly"}[row["on"]["correct"], row["off"]["correct"]]] += 1
        rows.append(row)
    assert len(rows) == args.limit and len(versions) == 1
    host, provider, model, reasoning, cap = versions.pop()
    failed = [c for path in args.run.glob("*.failed-*.json") for c in read(path).get("calls", [])]
    report = {"sampleSource": manifest["upstream"], "sourceRevision": manifest["commit"], "license": manifest["license"],
              "seed": manifest["seed"], "runSignature": sig, "dshVersion": host, "provider": provider, "model": model,
              "reasoning": reasoning, "maxOutputTokens": cap, "questions": len(rows),
              "correct": {arm: sum(row[arm]["correct"] for row in rows) for arm in calls},
              "paired": {k: pairs[k] for k in ("bothCorrect", "bothWrong", "onOnly", "offOnly")},
              "usage": {arm: totals(events) for arm, events in calls.items()},
              "usageByKind": {arm: {kind: totals([c for c in events if c["kind"] == kind])
                                    for kind in sorted({c["kind"] for c in events})} for arm, events in calls.items()},
              "failedAttemptUsage": totals(failed), "rows": rows}
    args.output.parent.mkdir(parents=True, exist_ok=True)
    args.output.write_text(json.dumps(report, ensure_ascii=False, indent=2) + "\n")
    print(json.dumps({k: report[k] for k in ("correct", "paired", "usage", "failedAttemptUsage")}, indent=2))


if __name__ == "__main__":
    main()
