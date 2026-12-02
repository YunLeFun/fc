"""Return FC-owned saves and quotas to a paused CloudBase writer from a frozen PostgreSQL export."""
import argparse
import hashlib
import json
from pathlib import Path
import subprocess

import snapshot

TABLES = ("fc_saves", "fc_save_quotas")


def number(value):
    if isinstance(value, dict):
        value, = value.values()
    return int(value) if not isinstance(value, str) else int(value.removesuffix(".0"))


def target_rows(export, baseline):
    if export["authority"] != "saves-frozen" or export["baseline"] != snapshot.verify(baseline)["sha256"]:
        raise ValueError("frozen source and adoption baseline differ")
    docs = {name: [] for name in TABLES}
    counts = {}
    for row in export["saves"]:
        doc = dict(row["doc"])
        if row["encoded"]:
            for key in ("rom", "name", "state"):
                doc[key] = json.loads(doc[key])
        docs["fc_saves"].append(doc)
        counts[doc["userId"]] = counts.get(doc["userId"], 0) + 1
    for row in export["quotas"]:
        if number(row["count"]) != counts.pop(row["userId"], 0):
            raise ValueError("save quota disagrees with contents")
        docs["fc_save_quotas"].append(dict(row))
    if counts:
        raise ValueError("a save owner is missing its quota")
    for rows in docs.values():
        for doc in rows:
            for key in ("updatedAt", "count"):
                if type(doc.get(key)) is int:
                    doc[key] = {"$numberLong" if key == "updatedAt" or doc[key] >= 2**31 else "$numberInt": str(doc[key])}
    snapshot.summary({**docs, "ylf_app_sessions": []})
    return docs


def changes(baseline, current, target, tables=TABLES):
    actions = []
    for name in tables:
        before, live, desired = ({row["_id"]: row for row in group[name]} for group in (baseline, current, target))
        for key in sorted(before.keys() | live.keys() | desired.keys()):
            old, now, new = before.get(key), live.get(key), desired.get(key)
            if now == new:
                continue
            if now != old:
                raise ValueError("legacy documents changed outside the handoff")
            if now is None:
                actions.append((name, "INSERT", {"insert": name, "documents": [new]}))
                continue
            # Test the complete observed document, including its number of fields.
            match = {k: {"$eq": v} for k, v in now.items()}
            match["$expr"] = {"$eq": [{"$size": {"$objectToArray": "$$ROOT"}}, len(now)]}
            if new is None:
                actions.append((name, "DELETE", {"delete": name, "deletes": [{"q": match, "limit": 1}]}))
            else:
                actions.append((name, "UPDATE", {"update": name, "updates": [{"q": match, "u": new, "upsert": False}]}))
    return actions


def write(name, kind, command):
    body = {"EnvId": snapshot.SOURCE, "MgoCommands": [{
        "TableName": name, "CommandType": kind, "Command": json.dumps(command, separators=(",", ":"))
    }]}
    call = subprocess.run(["tccli", "tcb", "RunCommands", "--region", "ap-shanghai",
                           "--cli-input-json", "file:///dev/stdin", "--output", "json"],
                          input=json.dumps(body), text=True, capture_output=True)
    if call.returncode or not json.loads(call.stdout).get("RequestId"):
        raise RuntimeError("CloudBase document replay failed; keep writers paused and reconcile before retry")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("mode", choices=["plan", "apply"])
    parser.add_argument("--baseline", required=True, type=Path)
    parser.add_argument("--target", required=True, type=Path)
    parser.add_argument("--expect", help="digest of the reviewed source and frozen target")
    args = parser.parse_args()
    source = json.loads(args.baseline.read_bytes())
    dest = target_rows(json.loads(args.target.read_bytes()), source)
    current = snapshot.scan(TABLES)
    if current != snapshot.scan(TABLES):
        raise ValueError("old FC saves changed while checking")
    operations = changes(source["docs"], current, dest)
    digest = hashlib.sha256(snapshot.canonical({"baseline": source["sha256"], "target": dest})).hexdigest()
    print(json.dumps({"sha256": digest, "operations": len(operations), "counts": {n: len(dest[n]) for n in TABLES}}))
    if args.mode == "apply":
        if args.expect != digest:
            raise ValueError("frozen target digest differs")
        for operation in operations:
            write(*operation)
        if snapshot.scan(TABLES) != dest or snapshot.scan(TABLES) != dest:
            raise ValueError("replayed FC contents differ; keep both writers paused")
        print("FC save and quota readback verified")


if __name__ == "__main__":
    main()
