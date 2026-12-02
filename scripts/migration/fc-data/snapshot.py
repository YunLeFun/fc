"""Capture FC-owned CloudBase documents and load them into the PostgreSQL shadow."""
import argparse
import base64
import hashlib
import json
import re
import subprocess
import sys
import time
from pathlib import Path

SOURCE = "yunlefun-8g7ybcxc7345c490"
COLLECTIONS = ("fc_saves", "fc_save_quotas", "ylf_app_sessions")


def require(condition, message):
    if not condition:
        raise ValueError(message)


def canonical(data):
    return json.dumps(data, sort_keys=True, ensure_ascii=False, separators=(",", ":"), allow_nan=False).encode()


def cloud(action, *args):
    result = subprocess.run(["tccli", "tcb", action, "--region", "ap-shanghai", "--EnvId", SOURCE, *args],
                            stdout=subprocess.PIPE, check=True)
    return json.loads(result.stdout)


def query(name, command):
    op = {"TableName": name, "CommandType": "QUERY", "Command": json.dumps(command)}
    data = cloud("RunCommands", "--MgoCommands", json.dumps([op]))["Data"]
    require(len(data) == 1, "incomplete query")
    return [json.loads(row) for row in json.loads(data[0])]


def size(name, scope):
    rows = query(name, {"count": name, "query": {**scope, "_id": {"$exists": True}}})
    require(len(rows) == 1, "missing source count")
    count = rows[0]["n"]
    return int(count.get("$numberInt", count.get("$numberLong")) if isinstance(count, dict) else count)


def scan(collections=COLLECTIONS, projections=None):
    result = {}
    for name in collections:
        rows = []
        # A save may carry 1.5 MB of emulator state. Keep it within the API response limit.
        limit = 1 if name == "fc_saves" else 50
        scope = {"appId": "fc"} if name == "ylf_app_sessions" else {}
        expected = size(name, scope)
        while True:
            selection = dict(scope)
            if rows:
                selection["_id"] = {"$gt": rows[-1]["_id"]}
            cmd = {"find": name, "filter": selection, "sort": {"_id": 1}, "limit": limit}
            if projections is not None:
                cmd["projection"] = {field: 1 for field in projections[name]}
            page = query(name, cmd)
            require(len(page) <= limit, "invalid source page")
            for row in page:
                key = row.get("_id")
                require(isinstance(key, str) and key and (not rows or rows[-1]["_id"] < key),
                        "missing, duplicate or unsupported source key")
                rows.append(row)
            if len(page) < limit:
                break
        require(len(rows) == expected == size(name, scope), "incomplete or changing FC collection")
        result[name] = rows
    return result


def summary(docs):
    require(isinstance(docs, dict) and set(docs) == set(COLLECTIONS), "unexpected collection set")
    for name, rows in docs.items():
        require(isinstance(rows, list), "invalid source rows")
        last_key = None
        for row in rows:
            key = row.get("_id")
            uid = row.get("userId")
            require(isinstance(key, str) and key and (last_key is None or key > last_key), "unordered source key")
            require(isinstance(uid, str) and uid, "missing original UID")
            if name == "ylf_app_sessions":
                require(row.get("appId") == "fc" and row.get("recordType") in ("session", "user_index"),
                        "unexpected app session scope")
            if name == "fc_save_quotas":
                require(key == uid, "quota owner mismatch")
            last_key = key
    digest = hashlib.sha256(canonical({"source": SOURCE, "docs": docs})).hexdigest()
    return {"sha256": digest, "counts": {name: len(docs[name]) for name in COLLECTIONS}}


def capture():
    first = scan()
    result = summary(first)
    require(summary(scan()) == result, "FC source changed during capture")
    return {"format": 1, "source": SOURCE, "observedMs": time.time_ns() // 1_000_000, "docs": first, **result}


def verify(snapshot):
    require(snapshot.get("format") == 1 and snapshot.get("source") == SOURCE, "unexpected FC snapshot")
    when = snapshot.get("observedMs")
    require(type(when) is int and 0 < when <= 2**63-1, "invalid capture time")
    result = summary(snapshot["docs"])
    require(all(snapshot.get(k) == v for k, v in result.items()), "FC snapshot checksum or count mismatch")
    return result


def load_sql(snapshot):
    digest = verify(snapshot)["sha256"]
    when = snapshot["observedMs"]
    print(r"\set ON_ERROR_STOP on")
    print("BEGIN;")
    print("SELECT singleton FROM fc.source_control WHERE singleton FOR UPDATE;")
    print(f"""DO $$ BEGIN IF NOT EXISTS (SELECT FROM fc.source_control WHERE singleton AND authority='cloudbase'
      AND (observed_ms < {when} OR (observed_ms = {when} AND source_sha256 = '{digest}')))
      THEN RAISE EXCEPTION 'FC source authority or snapshot order changed'; END IF; END $$;""")
    print("CREATE TEMP TABLE wire (collection text, b64 text) ON COMMIT DROP;")
    print(r"\copy wire FROM STDIN")
    for name, rows in snapshot["docs"].items():
        for row in rows:
            print(name, base64.b64encode(canonical(row)).decode(), sep="\t")
    print(r"\.")
    print("CREATE TEMP TABLE incoming ON COMMIT DROP AS SELECT collection, "
          "convert_from(decode(b64,'base64'),'UTF8')::jsonb AS doc FROM wire;")
    print(Path(__file__).with_name("load.sql").read_text())
    print(f"UPDATE fc.source_control SET observed_ms={when}, source_sha256='{digest}' WHERE singleton;")
    print("COMMIT;")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("mode", choices=["capture", "verify", "load", "readback", "portable-schema"])
    parser.add_argument("--expect", help="expected content digest for independent database verification")
    args = parser.parse_args()
    if args.mode == "portable-schema":
        pattern = re.compile(r"ALTER TABLE ONLY fc\.(saves|quotas|sessions|source_control) "
                             r"ALTER COLUMN [a-z_][a-z_0-9]* SET \(pg_attver=[0-9]+\);")
        statements = []
        for line in sys.stdin:
            if "pg_attver" in line:
                require(pattern.fullmatch(line.rstrip("\r\n")), "unrecognized managed PostgreSQL column option")
            else:
                statements.append(line)
        sys.stdout.writelines(statements)
    elif args.mode == "readback":
        require(re.fullmatch("[0-9a-f]{64}", args.expect or ""), "supply the expected digest")
        result = summary(json.load(sys.stdin))
        require(result["sha256"] == args.expect, "independent FC readback differs")
        print(json.dumps(result))
    elif args.mode == "verify":
        print(json.dumps(verify(json.load(sys.stdin))))
    else:
        require(not sys.stdout.isatty(), "private documents require a protected destination or pipe")
        if args.mode == "capture":
            sys.stdout.buffer.write(canonical(capture()) + b"\n")
        else:
            load_sql(json.load(sys.stdin))


if __name__ == "__main__":
    try:
        main()
    except (KeyError, ValueError, subprocess.CalledProcessError) as error:
        # Cloud API errors can contain source keys. Only expose the stage or validation failure.
        sys.exit(str(error) if type(error) is ValueError and not isinstance(error, json.JSONDecodeError)
                 else "FC source operation or input validation failed")
