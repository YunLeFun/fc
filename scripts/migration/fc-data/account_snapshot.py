"""Capture just the FC profile and entitlement fields, or emit an atomic shadow import."""
import argparse
import base64
import hashlib
import json
import sys
import time
from pathlib import Path

from snapshot import SOURCE, canonical, require, scan

FIELDS = {
    "user_profiles": ["_id", "nickname", "login", "avatar"],
    "user_memberships": ["_id", "userId", "expireAt"],
}


def digest(collections):
    return hashlib.sha256(canonical(collections)).hexdigest()


def capture():
    first = scan(FIELDS, projections=FIELDS)
    require(first == scan(FIELDS, projections=FIELDS), "FC account projection changed during capture")
    return {"version": 1, "source": SOURCE, "observedMs": time.time_ns() // 1_000_000,
            "sha256": digest(first), "fields": FIELDS, "collections": first}


def verify(snapshot):
    rows = snapshot["collections"]
    require(snapshot.get("version") == 1 and snapshot.get("source") == SOURCE and snapshot.get("fields") == FIELDS
            and set(rows) == set(FIELDS), "unexpected FC account snapshot")
    require(type(snapshot["observedMs"]) is int and 0 < snapshot["observedMs"] <= 2**63-1
            and digest(rows) == snapshot["sha256"], "FC account snapshot checksum or time mismatch")
    for kind, fields in FIELDS.items():
        previous = ""
        owners = {}
        for row in rows[kind]:
            key = row.get("_id")
            require(isinstance(key, str) and key > previous and not set(row).difference(fields),
                    "invalid source order, key or projection")
            previous = key
            if kind == "user_memberships":
                owner = row.get("userId")
                require(owner is None or isinstance(owner, str), "unsupported membership owner")
                owners.setdefault(owner or key, []).append(key)
        require(all(len(keys) == 1 or uid in keys for uid, keys in owners.items()),
                "membership fallback is ambiguous")
    return rows


def emit_sql(snapshot):
    rows = verify(snapshot)
    when, checksum = snapshot["observedMs"], snapshot["sha256"]
    print(r"\set ON_ERROR_STOP on")
    print("BEGIN;")
    print(f"""DO $$ BEGIN PERFORM 1 FROM fc.account_read_source WHERE singleton AND mode='shadow'
      AND (observed_ms<{when} OR (observed_ms={when} AND snapshot_hash='{checksum}')) FOR UPDATE;
      IF NOT FOUND THEN RAISE EXCEPTION 'account read authority or checkpoint changed'; END IF; END $$;""")
    print("CREATE TEMP TABLE fc_input (kind text, data text) ON COMMIT DROP;")
    print("COPY fc_input FROM STDIN;")
    for kind, records in rows.items():
        for record in records:
            print(kind, base64.b64encode(canonical(record)).decode(), sep="\t")
    print(r"\.")
    print("""CREATE TEMP TABLE fc_incoming ON COMMIT DROP AS
      SELECT kind,convert_from(decode(data,'base64'),'UTF8')::jsonb AS doc FROM fc_input;
      INSERT INTO fc.account_documents AS t(kind,doc) SELECT kind,doc FROM fc_incoming
      ON CONFLICT(kind,source_key) DO UPDATE SET doc=excluded.doc WHERE t.doc IS DISTINCT FROM excluded.doc;
      DELETE FROM fc.account_documents t WHERE NOT EXISTS
        (SELECT FROM fc_incoming i WHERE i.kind=t.kind AND i.doc->>'_id'=t.source_key);
      DO $$ BEGIN IF EXISTS (
        (SELECT kind,doc FROM fc_incoming EXCEPT ALL SELECT kind,doc FROM fc.account_documents)
        UNION ALL (SELECT kind,doc FROM fc.account_documents EXCEPT ALL SELECT kind,doc FROM fc_incoming)
      ) THEN RAISE EXCEPTION 'FC account readback mismatch'; END IF; END $$;""")
    print(f"UPDATE fc.account_read_source SET observed_ms={when},snapshot_hash='{checksum}' WHERE singleton; COMMIT;")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("action", choices=["capture", "load-sql"])
    parser.add_argument("--snapshot", type=Path)
    args = parser.parse_args()
    if args.action == "capture":
        result = capture()
        verify(result)
        sys.stdout.buffer.write(canonical(result))
    elif args.snapshot:
        emit_sql(json.loads(args.snapshot.read_bytes()))
    else:
        parser.error("load-sql requires --snapshot")
