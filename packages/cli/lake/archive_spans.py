"""Copy a bounded Observe span window to a MinIO Parquet object and verify readback."""

import argparse
import hashlib
import json
import os
import subprocess
import sys
from datetime import datetime, timezone
from pathlib import Path
from tempfile import TemporaryDirectory

import boto3
import pyarrow.parquet as parquet
from botocore.exceptions import ClientError
from pyiceberg.catalog import load_catalog
from pyiceberg.expressions import And, GreaterThanOrEqual, LessThan


def digest(path):
    with path.open("rb") as source:
        return hashlib.file_digest(source, "sha256").hexdigest()


HOUR = 3_600_000
DAY = 24 * HOUR


def export_window(table, start, end, path, snapshot_id=None):
    snapshot = table.current_snapshot() if snapshot_id is None else table.snapshot_by_id(snapshot_id)
    if snapshot is None:
        raise ValueError("The spans table has no snapshot")
    # The stream sets ts from start_ms. Include ts so Iceberg can prune time partitions.
    window = And(
        GreaterThanOrEqual("start_ms", start),
        LessThan("start_ms", end),
        GreaterThanOrEqual("ts", datetime.fromtimestamp(start / 1000, timezone.utc)),
        LessThan("ts", datetime.fromtimestamp(end / 1000, timezone.utc)),
    )
    reader = table.scan(row_filter=window, snapshot_id=snapshot.snapshot_id).to_arrow_batch_reader()
    count = 0
    with parquet.ParquetWriter(path, reader.schema, compression="zstd") as writer:
        for batch in reader:
            writer.write_batch(batch)
            count += batch.num_rows
    return snapshot.snapshot_id, count


def put_once(client, bucket, key, path, metadata):
    try:
        with path.open("rb") as body:
            client.put_object(
                Bucket=bucket, Key=key, Body=body, Metadata=metadata, IfNoneMatch="*"
            )
    except ClientError as error:
        if error.response["ResponseMetadata"]["HTTPStatusCode"] != 412:
            raise
        existing = client.head_object(Bucket=bucket, Key=key)["Metadata"]
        if existing != metadata:
            raise ValueError("Archive key already exists with different content") from error


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--start-ms", required=True, type=int)
    parser.add_argument("--end-ms", required=True, type=int)
    parser.add_argument("--bucket", required=True)
    parser.add_argument("--endpoint", required=True)
    parser.add_argument("--table", default="glass.spans")
    parser.add_argument("--snapshot", type=int, help="Pin an existing Iceberg snapshot")
    parser.add_argument("--day", action="store_true", help="Verify a whole UTC day in hourly workers")
    args = parser.parse_args()
    if not 0 < args.end_ms - args.start_ms <= 86_400_000:
        parser.error("The window must be positive and at most one day")

    if args.day and (args.start_ms % DAY or args.end_ms != args.start_ms + DAY):
        parser.error("--day requires exactly one midnight-aligned UTC day")
    account = os.environ["CF_ACCOUNT_ID"]
    r2 = os.environ["CF_LAKE_BUCKET"]
    catalog = load_catalog(
        "dataflare",
        type="rest",
        uri=f"https://catalog.cloudflarestorage.com/{account}/{r2}",
        warehouse=f"{account}_{r2}",
        token=os.environ["CF_API_TOKEN"],
    )
    table = catalog.load_table(args.table)
    client = boto3.client("s3", endpoint_url=args.endpoint, region_name="us-east-1")
    if args.day:
        snapshot = table.current_snapshot() if args.snapshot is None else table.snapshot_by_id(args.snapshot)
        if snapshot is None:
            raise ValueError("The requested snapshot is not available")
        result = archive_day(client, args, snapshot, run_hour)
    else:
        result = archive_hour(client, table, args)
    print(json.dumps(result), flush=True)


def archive_hour(client, table, args):
    with TemporaryDirectory() as directory:
        path = Path(directory) / "spans.parquet"
        snapshot, rows = export_window(table, args.start_ms, args.end_ms, path, args.snapshot)
        if not rows:
            raise ValueError("No spans found in this window")
        sha256 = digest(path)
        # Snapshot identity belongs in the manifest. Identical bytes across snapshots
        # share an immutable object, even when the table gets new data every minute.
        key = f"spans/{args.start_ms}-{args.end_ms}/{sha256}.parquet"
        metadata = {"sha256": sha256, "rows": str(rows)}
        put_once(client, args.bucket, key, path, metadata)
        restored = Path(directory) / "restored.parquet"
        client.download_file(args.bucket, key, str(restored))
        if digest(restored) != sha256 or parquet.ParquetFile(restored).metadata.num_rows != rows:
            raise ValueError("MinIO archive readback did not match the exported Parquet")
        first_batch = next(parquet.ParquetFile(path).iter_batches(batch_size=1, columns=["trace_id"]))
        trace_id = first_batch.column(0)[0].as_py()
        trace_filter = [("trace_id", "=", trace_id)]
        original = parquet.read_table(path, filters=trace_filter)
        recovered = parquet.read_table(restored, filters=trace_filter)
        if not recovered.equals(original):
            raise ValueError("Trace restore did not match the source export")
        if recovered.num_rows == 0:
            raise ValueError("Trace restore returned no spans")
        return {
            "start_ms": args.start_ms, "end_ms": args.end_ms, "bytes": path.stat().st_size,
            "key": key, "rows": rows, "snapshot": snapshot, "sha256": sha256,
            "restored_trace_rows": recovered.num_rows,
        }


def run_hour(args, snapshot, start):
    # Release Arrow's native allocations after each hour, including on constrained runners.
    result = subprocess.run(
        [sys.executable, __file__, "--start-ms", str(start), "--end-ms", str(start + HOUR),
         "--snapshot", str(snapshot), "--bucket", args.bucket, "--endpoint", args.endpoint,
         "--table", args.table],
        capture_output=False, stdout=subprocess.PIPE, text=True, check=True,
    )
    return json.loads(result.stdout)


def validate_hour(receipt, start, snapshot):
    sha = receipt["sha256"]
    end = start + HOUR
    if (receipt["start_ms"] != start or receipt["end_ms"] != end
            or receipt["snapshot"] != snapshot or len(sha) != 64
            or any(c not in "0123456789abcdef" for c in sha)
            or receipt["key"] != f"spans/{start}-{end}/{sha}.parquet"
            or not 0 < receipt["restored_trace_rows"] <= receipt["rows"]
            or receipt["bytes"] <= 0):
        raise ValueError(f"Invalid archive receipt at {start}")


def archive_day(client, args, snapshot, run):
    hours = []
    for start in range(args.start_ms, args.end_ms, HOUR):
        receipt = run(args, snapshot.snapshot_id, start)
        validate_hour(receipt, start, snapshot.snapshot_id)
        hours.append(receipt)
        print(json.dumps(receipt), file=sys.stderr, flush=True)
    if len(hours) != 24 or args.start_ms % DAY or args.end_ms != args.start_ms + DAY:
        raise ValueError("Expected 24 complete UTC hours")
    total = {
        "version": 1, "table": args.table, "start_ms": args.start_ms, "end_ms": args.end_ms,
        "snapshot": snapshot.snapshot_id, "snapshot_ms": snapshot.timestamp_ms,
        "rows": sum(h["rows"] for h in hours), "bytes": sum(h["bytes"] for h in hours),
        "restored_trace_rows": sum(h["restored_trace_rows"] for h in hours),
    }
    # Publishing a manifest is the final operation. An interrupted rerun never
    # replaces the prior complete day or forces a restore to concatenate revisions.
    with TemporaryDirectory() as directory:
        path = Path(directory) / "manifest.json"
        path.write_text(json.dumps({**total, "hours": hours}, sort_keys=True), encoding="utf8")
        sha = digest(path)
        key = (f"spans/manifests/{args.start_ms}-{args.end_ms}/"
               f"{snapshot.timestamp_ms}-{snapshot.snapshot_id}-{sha}.json")
        put_once(client, args.bucket, key, path, {"sha256": sha})
        restored = Path(directory) / "receipt.json"
        client.download_file(args.bucket, key, str(restored))
        if digest(restored) != sha:
            raise ValueError("Daily archive manifest readback failed")
    return {**total, "manifest": key, "sha256": sha, "hours": len(hours)}


if __name__ == "__main__":
    main()
