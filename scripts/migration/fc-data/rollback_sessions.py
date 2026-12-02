"""Reconcile a frozen PostgreSQL session store with the paused, FC-only legacy source."""
import argparse
import hashlib
import json
from pathlib import Path

import rollback_saves
import session_snapshot as sessions
import snapshot


def mongo_numbers(doc):
    # Untouched Extended JSON keeps its original BSON representation.
    doc = dict(doc)
    for key in sessions.DATES | {"terminatedAt", "revokedAt", "version", "schemaVersion"}:
        if type(doc.get(key)) is int:
            small = key in ("version", "schemaVersion") and doc[key] < 2**31
            doc[key] = {"$numberInt" if small else "$numberLong": str(doc[key])}
    if "active" in doc:
        doc["active"] = [mongo_numbers(entry) for entry in doc["active"]]
    return doc


def target_rows(source, export):
    baseline = sessions.verify(source)["sha256"]
    snapshot.require(export["authority"] == "frozen" and export["baseline"] == baseline,
                     "frozen session store and adoption baseline differ")
    desired = [mongo_numbers(row) for row in export["docs"]]
    sessions.summary(desired)
    old = {r["_id"]: r for r in source["docs"]}
    for row in desired:
        prev = old.get(row["_id"])
        if prev:
            snapshot.require(prev["userId"] == row["userId"] and prev["recordType"] == row["recordType"],
                             "session key changed owner or kind")
            if prev.get("status") in ("revoked", "expired"):
                snapshot.require(row.get("status") == prev["status"], "terminal session changed state")
    return desired


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("mode", choices=["plan", "apply"])
    parser.add_argument("--baseline", required=True, type=Path)
    parser.add_argument("--target", required=True, type=Path)
    parser.add_argument("--expect")
    args = parser.parse_args()
    source = json.loads(args.baseline.read_bytes())
    target = target_rows(source, json.loads(args.target.read_bytes()))
    name = sessions.COLLECTION
    current = snapshot.scan((name,))
    snapshot.require(current == snapshot.scan((name,)), "FC legacy sessions changed during readback")
    actions = rollback_saves.changes({name: source["docs"]}, current, {name: target}, tables=(name,))
    digest = hashlib.sha256(snapshot.canonical({"baseline": source["sha256"], "target": target})).hexdigest()
    print(json.dumps({"plan": digest, "operations": len(actions), **sessions.summary(target)}))
    if args.mode == "apply":
        snapshot.require(args.expect == digest, "frozen session replay plan differs")
        for action in actions:
            rollback_saves.write(*action)
        for _ in range(2):
            snapshot.require(snapshot.scan((name,))[name] == target, "FC session replay incomplete; keep both writers paused")
        print("FC session documents and indexes verified")


if __name__ == "__main__":
    main()
