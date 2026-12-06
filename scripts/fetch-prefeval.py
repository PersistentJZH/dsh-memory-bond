#!/usr/bin/env python3
"""Generate the fixed, topic-balanced 500-question PrefEval MCQ sample using a pinned upstream tree."""
import argparse
import base64
import hashlib
import json
import random
import subprocess
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

REPO = "amazon-science/PrefEval"
COMMIT = "50795054b5ff5f418d2b768a331d71e480f93331"
SEED = 20261206
PRIOR_ITEMS = Path(__file__).resolve().parents[1] / "docs/benchmarks/prefeval-explicit/prior-items.json"
SOURCE = f"https://github.com/{REPO}/blob/{COMMIT}"
DIRECTORY = "benchmark_dataset/mcq_options"

def github(path):
    data = subprocess.check_output([
        "curl", "--fail", "--silent", "--show-error", "--location", "--retry", "2",
        "--max-time", "30", f"https://api.github.com/repos/{REPO}/{path}"
    ])
    return json.loads(data)

def sha256(data):
    return hashlib.sha256(data).hexdigest()

def as_json(data):
    return (json.dumps(data, ensure_ascii=False, indent=2) + "\n").encode("utf-8")

def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("output", type=Path)
    parser.add_argument("--seed", type=int, default=SEED)
    parser.add_argument("--checkout", type=Path, help="Read from a local PrefEval git clone containing the pinned commit")
    args = parser.parse_args()
    if args.checkout:
        def git(*cmd):
            return subprocess.check_output(["git", "-C", args.checkout, *cmd])
        paths = git("ls-tree", "-r", "--name-only", COMMIT, DIRECTORY).decode().splitlines()
        def read(path):
            return git("show", f"{COMMIT}:{path}")
    else:
        tree = github(f"git/trees/{COMMIT}?recursive=1")
        assert tree["sha"] == COMMIT and not tree["truncated"]
        blobs = {row["path"]:row["sha"] for row in tree["tree"] if row["type"] == "blob"}
        paths = blobs.keys()
        def read(path):
            blob = github(f"git/blobs/{blobs[path]}")
            data = base64.b64decode(blob["content"])
            assert blob["encoding"] == "base64" and len(data) == blob["size"]
            assert hashlib.sha1(f"blob {len(data)}\0".encode() + data).hexdigest() == blobs[path]
            return data
    topics = sorted(path for path in paths if Path(path).parent.as_posix() == DIRECTORY
                    and path.endswith(".json") and Path(path).name != "travel_hotel copy.json")
    assert len(topics) == 20
    inputs, labels, sample = [], {}, []
    total = 0
    rng = random.Random(args.seed)
    excluded = set(json.loads(PRIOR_ITEMS.read_text()))
    topics_by_name = {}
    seen = set()
    with ThreadPoolExecutor(max_workers=8) as pool:
        for path, data in zip(topics, pool.map(read, topics)):
            rows = json.loads(data)
            topic = Path(path).stem
            total += len(rows)
            available = []
            for index in range(len(rows)):
                item_id = f"{topic}-{index:03}"
                seen.add(item_id)
                if item_id not in excluded:
                    available.append(index)
            topics_by_name[topic] = (path, rows, sha256(data), rng.sample(available, 25))
    assert excluded <= seen
    for round_index in range(25):
        order_of_topics = list(topics_by_name)
        rng.shuffle(order_of_topics)
        for topic in order_of_topics:
            path, rows, digest, indices = topics_by_name[topic]
            index = indices[round_index]
            item = rows[index]
            options = item["classification_task_options"]
            assert len(options) == len(set(options)) == 4 and all(isinstance(x, str) and x.strip() for x in options)
            order = rng.sample(range(4), 4)
            item_id = f"{topic}-{index:03}"
            inputs.append({"id":item_id, "topic":topic, "preference":item["preference"],
                           "question":item["question"], "options":[options[i] for i in order]})
            labels[item_id] = "ABCD"[order.index(0)]
            sample.append({"id":item_id, "file":path, "fileSha256":digest,
                           "rows":len(rows), "index":index, "permutation":order})
    assert len(inputs) == len(labels) == 500
    assert total == 1000
    artifacts = {"public-input.json":as_json(inputs), "gold.json":as_json(labels)}
    provenance = {
        "dataset":"PrefEval (English, explicit preference, classification task)",
        "authors":"Siyan Zhao, Mingyi Hong, Yang Liu, Devamanyu Hazarika, Kaixiang Lin",
        "upstream":f"https://github.com/{REPO}", "commit":COMMIT,
        "paper":"https://prefeval.github.io/", "license":"CC BY-NC 4.0",
        "licenseSource":f"{SOURCE}/LICENSE", "licenseUrl":"https://creativecommons.org/licenses/by-nc/4.0/",
        "goldRuleSource":f"{SOURCE}/utils/utils_mcq.py#L94-L106",
        "runnerSource":f"{SOURCE}/classification_task/benchmark_classification.py#L124-L127",
        "seed":args.seed, "population":total, "excludedPriorItems":sorted(excluded),
        "selection":"Exclude the 40 IDs in prior-items.json from previous trials. In sorted topic order, sample 25 distinct items per topic with the seeded Python RNG. Shuffle topic order within each of 25 rounds, then shuffle all four options per question. Use the first 15 items for the pilot. The original correct option is index 0.",
        "changes":"Reordered original answer options. Original preference and question wording preserved. Explanations and unused fields omitted.",
        "reproduce":f"python3 fetch-prefeval.py OUTPUT_DIRECTORY --seed {args.seed} (or supply --checkout PATH_TO_PREFEVAL_GIT_CLONE)",
        "filesSha256":{name:sha256(data) for name,data in artifacts.items()}, "samples":sample
    }
    artifacts["provenance.json"] = as_json(provenance)
    args.output.mkdir(parents=True, exist_ok=True)
    for name,data in artifacts.items():
        (args.output / name).write_bytes(data)

if __name__ == "__main__":
    main()
