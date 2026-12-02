"""Exercise the shadow import and its refusal paths in a temporary networkless PostgreSQL 18."""
import copy
import json
from pathlib import Path
import secrets
import subprocess
import sys
import time

import snapshot

ROOT = Path(__file__).resolve().parent
IMAGE = "postgres:18.6-alpine@sha256:9ba53c7d41ea093baf5c1ba635ba5434c4f979880527d49bb7d9237d3193085b"


def main():
    name = "fc-data-trial-" + secrets.token_hex(6)

    def docker(*args, **kwargs):
        return subprocess.run(["docker", *args], check=True, capture_output=True, **kwargs)

    def sql(statement, *, ok=True):
        result = subprocess.run(["docker", "exec", "-i", name, "psql", "-XqAt", "-v", "ON_ERROR_STOP=1",
                                 "-U", "postgres"], input=statement, capture_output=True, text=True)
        assert (result.returncode == 0) == ok, result.stderr
        return result.stdout.strip()

    def apply(docs, when, *, ok=True):
        packet = {"format": 1, "source": snapshot.SOURCE, "observedMs": when, "docs": docs, **snapshot.summary(docs)}
        cmd = subprocess.run([sys.executable, str(ROOT / "snapshot.py"), "load"], input=json.dumps(packet),
                             capture_output=True, check=True, text=True)
        return sql(cmd.stdout, ok=ok)

    invalid_ddl = "CREATE SCHEMA fc;\nALTER TABLE ONLY fc.other ALTER COLUMN col SET (pg_attver=2);\n"
    result = subprocess.run([sys.executable, str(ROOT / "snapshot.py"), "portable-schema"],
                            input=invalid_ddl, text=True, capture_output=True)
    assert result.returncode != 0 and not result.stdout

    uid = "Legacy:Ab/012"
    doc = {"_id": "old-save", "name": "slot", "rom": "demo", "state": "old state", "userId": uid,
           "updatedAt": {"$numberDouble": "123.0"}}
    quota = {"_id": uid, "userId": uid, "count": {"$numberInt": "1"}}
    session = {"_id": "old-session", "userId": uid, "recordType": "session", "appId": "fc", "status": "expired"}
    docs = {"fc_saves": [doc], "fc_save_quotas": [quota], "ylf_app_sessions": [session]}
    try:
        docker("run", "-d", "--pull=never", "--name", name, "--network=none", "--memory=256m",
               "--tmpfs", "/var/lib/postgresql:rw,size=160m", "-e", "POSTGRES_HOST_AUTH_METHOD=trust", IMAGE)
        for _ in range(100):
            if subprocess.run(["docker", "exec", name, "pg_isready", "-h", "127.0.0.1", "-U", "postgres"],
                              capture_output=True).returncode == 0:
                break
            time.sleep(0.2)
        else:
            raise RuntimeError("PostgreSQL did not start")
        sql((ROOT / "schema.sql").read_text())
        apply(docs, 100)
        identity = sql("SELECT id FROM fc.saves")
        assert sql("SELECT uuid_extract_version(id) FROM fc.saves") == "7"
        apply(docs, 100)
        assert sql("SELECT id FROM fc.saves") == identity
        sql("CREATE ROLE fc_unprivileged")
        assert sql("SELECT has_schema_privilege('fc_unprivileged','fc','usage')") == "f"
        assert sql("SELECT count(*) FROM fc.saves WHERE owner_uid='legacy:Ab/012'") == "0"
        before = sql("SELECT observed_ms,source_sha256 FROM fc.source_control")
        other_app = copy.deepcopy(docs)
        other_app["ylf_app_sessions"][0]["appId"] = "other"
        try:
            snapshot.summary(other_app)
        except ValueError as error:
            assert str(error) == "unexpected app session scope"
        else:
            raise AssertionError("unexpected app session was accepted")
        broken = copy.deepcopy(docs)
        broken["fc_save_quotas"][0]["count"] = 0
        apply(broken, 101, ok=False)
        assert sql("SELECT observed_ms,source_sha256 FROM fc.source_control") == before
        readback = (ROOT / "readback.sql").read_text()
        assert json.loads(sql(readback)) == docs
        empty = {"fc_saves": [], "fc_save_quotas": [{**quota, "count": 0}], "ylf_app_sessions": []}
        apply(empty, 102)
        apply(docs, 100, ok=False)
        sql("UPDATE fc.source_control SET authority='postgres'")
        apply(docs, 103, ok=False)
        assert json.loads(sql(readback)) == empty
        print("FC PostgreSQL import, retry, deletion, quota, scope and authority checks passed")
    finally:
        subprocess.run(["docker", "rm", "-fv", name], capture_output=True)


if __name__ == "__main__":
    main()
