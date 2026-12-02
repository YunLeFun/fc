"""Capture, verify and refresh only the FC records of the shared application-session collection."""
import argparse
import base64
from decimal import Decimal, InvalidOperation
import hashlib
import json
import re
import subprocess
import sys
import time

import snapshot

COLLECTION = "ylf_app_sessions"
SCOPE = {"collection": COLLECTION, "appId": "fc"}
COMMON = {"_id", "userId", "recordType", "appId", "schemaVersion", "version"}
DATES = {"createdAt", "rotatedAt", "lastSeenAt", "idleExpiresAt", "absoluteExpiresAt"}
SESSION_FIELDS = DATES | {"status", "revokedAt", "terminatedAt", "deviceLabel", "userAgentHash", "ipPrefixHash"}


def integer(value):
    if isinstance(value, dict) and len(value) == 1 and next(iter(value)) in ("$numberInt", "$numberLong", "$numberDouble"):
        value = next(iter(value.values()))
        try:
            value = Decimal(value)
        except (TypeError, ValueError, InvalidOperation):
            raise ValueError("invalid session number") from None
    snapshot.require(type(value) in (int, Decimal) and 0 <= value <= 2**53 - 1 and int(value) == value,
                     "invalid session number")
    return int(value)


def summary(rows):
    snapshot.require(isinstance(rows, list), "invalid session collection")
    expected, indexed = {}, {}
    last = ""
    for row in rows:
        key, uid = row["_id"], row["userId"]
        snapshot.require(isinstance(key, str) and key > last and isinstance(uid, str) and uid and row["appId"] == "fc",
                         "invalid session key, owner, order or app")
        last = key
        snapshot.require(integer(row["schemaVersion"]) in (1, 2), "unsupported session schema")
        integer(row["version"])
        if row["recordType"] == "session":
            snapshot.require(re.fullmatch("[0-9a-f]{64}", key) and not (row.keys() - COMMON - SESSION_FIELDS),
                             "invalid session fields")
            snapshot.require(row["status"] in ("active", "revoked", "expired"), "invalid session status")
            for field in DATES | (row.keys() & {"revokedAt", "terminatedAt"}):
                integer(row[field])
            for field in row.keys() & {"deviceLabel", "userAgentHash", "ipPrefixHash"}:
                snapshot.require(isinstance(row[field], str), "invalid optional session metadata")
            if row["status"] == "active":
                expected[key] = (uid, integer(row["createdAt"]))
        else:
            index_key = "user." + hashlib.sha256(("fc\0" + uid).encode()).hexdigest()
            snapshot.require(row["recordType"] == "user_index" and key == index_key
                             and row.keys() == COMMON | {"active"} and isinstance(row["active"], list),
                             "invalid user session index")
            for entry in row["active"]:
                snapshot.require(entry.keys() == {"id", "createdAt"} and entry["id"] not in indexed,
                                 "invalid or duplicate active index entry")
                indexed[entry["id"]] = (uid, integer(entry["createdAt"]))
    snapshot.require(expected == indexed, "active records and per-owner indexes differ")
    digest = hashlib.sha256(snapshot.canonical({"source": snapshot.SOURCE, "scope": SCOPE, "docs": rows})).hexdigest()
    return {"sha256": digest, "documents": len(rows), "active": len(expected)}


def verify(packet):
    snapshot.require(packet["format"] == 1 and packet["source"] == snapshot.SOURCE and packet["scope"] == SCOPE,
                     "unexpected session packet")
    snapshot.require(type(packet["observedMs"]) is int and 0 < packet["observedMs"] < 2**63, "invalid session checkpoint")
    result = summary(packet["docs"])
    snapshot.require(all(packet[k] == value for k, value in result.items()), "session packet differs from its digest")
    return result


def capture():
    rows = snapshot.scan((COLLECTION,))[COLLECTION]
    result = summary(rows)
    snapshot.require(snapshot.scan((COLLECTION,))[COLLECTION] == rows, "FC sessions changed during capture")
    return {"format": 1, "source": snapshot.SOURCE, "scope": SCOPE, "observedMs": time.time_ns() // 1_000_000,
            "docs": rows, **result}


def load_sql(packet):
    digest = verify(packet)["sha256"]
    when = packet["observedMs"]
    print(r"\set ON_ERROR_STOP on")
    print(f"""BEGIN;
    DO $$ BEGIN PERFORM 1 FROM fc.source_control WHERE singleton AND session_authority='cloudbase'
      AND authority IN ('saves-postgres','saves-frozen') AND (session_observed_ms < {when} OR
      (session_observed_ms={when} AND session_sha256='{digest}')) FOR UPDATE;
      IF NOT FOUND THEN RAISE EXCEPTION 'FC session authority or checkpoint changed'; END IF; END $$;
    CREATE TEMP TABLE session_wire(b64 text) ON COMMIT DROP;""")
    print(r"\copy session_wire FROM STDIN")
    for doc in packet["docs"]:
        print(base64.b64encode(snapshot.canonical(doc)).decode())
    print(r"\.")
    print(f"""CREATE TEMP TABLE incoming ON COMMIT DROP AS
      SELECT convert_from(decode(b64,'base64'),'UTF8')::jsonb doc FROM session_wire;
    DELETE FROM fc.sessions s WHERE NOT EXISTS (SELECT FROM incoming i WHERE i.doc->>'_id'=s.record_key);
    INSERT INTO fc.sessions AS s (doc) SELECT doc FROM incoming
      ON CONFLICT (record_key) DO UPDATE SET doc=excluded.doc WHERE s.doc IS DISTINCT FROM excluded.doc;
    DO $$ BEGIN IF EXISTS ((SELECT doc FROM fc.sessions EXCEPT ALL SELECT doc FROM incoming)
      UNION ALL (SELECT doc FROM incoming EXCEPT ALL SELECT doc FROM fc.sessions))
      THEN RAISE EXCEPTION 'FC session verification failed'; END IF; END $$;
    UPDATE fc.source_control SET session_observed_ms={when}, session_sha256='{digest}' WHERE singleton;
    COMMIT;""")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("action", choices=["capture", "verify", "load", "readback"])
    parser.add_argument("--expect")
    args = parser.parse_args()
    if args.action in ("capture", "load"):
        snapshot.require(not sys.stdout.isatty(), "private session documents require a protected file or pipe")
    if args.action == "capture":
        sys.stdout.buffer.write(snapshot.canonical(capture()) + b"\n")
    elif args.action == "load":
        load_sql(json.load(sys.stdin))
    elif args.action == "verify":
        print(json.dumps(verify(json.load(sys.stdin))))
    else:
        result = summary(json.load(sys.stdin))
        snapshot.require(result["sha256"] == args.expect, "session readback differs")
        print(json.dumps(result))


if __name__ == "__main__":
    try:
        main()
    except (KeyError, TypeError, ValueError, ArithmeticError, subprocess.CalledProcessError) as error:
        sys.exit(str(error) if type(error) is ValueError else "session input or source operation failed")
