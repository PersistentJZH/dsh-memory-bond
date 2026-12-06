"""Run a fixed PrefEval sample through isolated DSH workers."""
import argparse
import hashlib
import json
import os
import re
import subprocess
import tempfile
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
WORKER = ROOT / "scripts" / "prefeval-worker.mjs"


def load(path):
    return json.loads(path.read_text())


def write(path, obj):
    pending = path.with_suffix(".new")
    pending.write_text(json.dumps(obj, ensure_ascii=False, indent=2) + "\n")
    pending.replace(path)


def run_arm(row, arm, output):
    def valid(run):
        return (run.get("id"), run.get("arm"), run.get("status")) == (row["id"], arm, "completed") and (
            "currentHeads" in run if row.get("mode") == "write" else bool(run.get("answer")))

    result = output / f'{row["id"]}.{arm}.json'
    if result.is_file():
        saved = load(result)
        if not valid(saved):
            raise RuntimeError(f"Invalid existing result: {result}")
        return
    with tempfile.TemporaryDirectory(prefix="dsh-prefeval-") as folder:
        home = Path(folder).resolve()
        repo = home / "repository"
        subprocess.run(["git", "init", "-q", str(repo)], check=True)
        input_path = home / "sample.json"
        write(input_path, row)
        env = {key: os.environ[key] for key in (
            "PATH", "DSH_INSTALL_DIR", "DSH_APP", "DEEPSEEK_API_KEY", "HTTPS_PROXY", "HTTP_PROXY", "NO_PROXY",
        ) if key in os.environ}
        env.update(HOME=str(home), DSH_HOME=str(home / "dsh"), DSH_AGENTS_HOME=str(home / "agents"),
                   XDG_CONFIG_HOME=str(home / "config"), LANG="en_US.UTF-8", PREFEVAL_REPO=str(repo),
                   GIT_CONFIG_NOSYSTEM="1", GIT_CONFIG_GLOBAL=os.devnull, DSH_TELEMETRY_DISABLED="1")
        if not env.get("DEEPSEEK_API_KEY"):
            credentials = Path(os.environ.get("DSH_HOME", Path.home() / ".dsh")) / ".credentials.yaml"
            snapshot = home / ".credentials.yaml"
            # Let the DSH account plugin consume its own grants in an isolated copy.
            # Exclude browser sessions and all unrelated credentials.
            subprocess.run(["ruby", "-ryaml", "-rjson", "-e", """
doc = YAML.safe_load(File.read(ARGV[0]))
records = doc.fetch("records").select { |k,v| ["deepseek-account-platform/device","deepseek-account-platform/default"].include?(k) }
abort "Missing DSH account grant" unless records.key?("deepseek-account-platform/default")
File.open(ARGV[1], "wx", 0600) { |f| f.write(JSON.generate({"version"=>1,"records"=>records})) }
""", str(credentials), str(snapshot)], check=True)
            env["PREFEVAL_CREDENTIALS_FILE"] = str(snapshot)
        raw = home / "worker-result.json"
        proc = subprocess.run(["node", str(WORKER), "--input", str(input_path), "--output", str(raw),
                               "--arm", arm], cwd=repo, env=env, capture_output=True, text=True, timeout=360)
        if proc.returncode or not raw.is_file():
            if raw.is_file():
                attempt = load(raw)
                failed = output / f'{row["id"]}.{arm}.failed-{os.urandom(4).hex()}.json'
                write(failed, attempt)
            # Only the isolated worker's sanitized diagnostics belong in the log.
            diagnostic = re.sub(r"(?i)(sk-[\w-]{8,}|eyJ[\w.=-]{16,})", "[redacted]", proc.stderr[-2000:])
            raise RuntimeError(f'{row["id"]}/{arm}: worker exit {proc.returncode}\n{diagnostic}')
        outcome = load(raw)
        if not valid(outcome):
            raise RuntimeError("Worker returned an incomplete trial")
        write(result, outcome)
        print(f'{row["id"]} {arm} completed', flush=True)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("sample", type=Path, help="Directory produced by fetch-prefeval.py")
    parser.add_argument("output", type=Path, help="Fresh result directory, or resume the same run")
    parser.add_argument("--limit", type=int, required=True, metavar="N")
    parser.add_argument("--jobs", type=int, default=2, choices=range(1, 9))
    args = parser.parse_args()
    manifest = load(args.sample / "provenance.json")
    for file, expected in manifest["filesSha256"].items():
        if hashlib.sha256((args.sample / file).read_bytes()).hexdigest() != expected:
            raise RuntimeError(f"Sample digest mismatch: {file}")
    sample = load(args.sample / "public-input.json")
    if not 1 <= args.limit <= len(sample):
        parser.error(f"--limit must be between 1 and {len(sample)}")
    output = args.output.resolve()
    output.mkdir(parents=True, exist_ok=True)
    # Freeze the source, worker, and model route before reusing completed trials.
    signature = {"pluginSourceTree": subprocess.check_output(["git", "rev-parse", "HEAD:src"], cwd=ROOT, text=True).strip(), "sample": manifest["filesSha256"], "code": {
        str(path.relative_to(ROOT)): hashlib.sha256(path.read_bytes()).hexdigest()
        for path in [Path(__file__).resolve(), WORKER, WORKER.with_name("prefeval-observer.mjs"),
                     *sorted((ROOT / "dist").glob("*.js")), *sorted((ROOT / "locale").glob("*.json"))]
    }, "route": "api-key" if os.environ.get("DEEPSEEK_API_KEY") else "account"}
    run_file = output / "run.json"
    if run_file.exists() and signature != load(run_file):
        raise RuntimeError("Run inputs changed. Choose a fresh output directory.")
    write(run_file, signature)

    def pair(item):
        index, row = item
        for arm in (("off", "on") if index % 2 == 0 else ("on", "off")):
            run_arm(row, arm, output)
    with ThreadPoolExecutor(max_workers=args.jobs) as pool:
        list(pool.map(pair, enumerate(sample[:args.limit])))


if __name__ == "__main__":
    main()
