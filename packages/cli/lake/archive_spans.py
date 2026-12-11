"""Copy a bounded Observe span window to a MinIO Parquet object and verify readback."""

import argparse
import hashlib
import json
import os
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


def export_window(table, start, end, path):
    snapshot = table.current_snapshot()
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
    args = parser.parse_args()
    if not 0 < args.end_ms - args.start_ms <= 86_400_000:
        parser.error("The window must be positive and at most one day")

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
    with TemporaryDirectory() as directory:
        path = Path(directory) / "spans.parquet"
        snapshot, rows = export_window(table, args.start_ms, args.end_ms, path)
        if not rows:
            raise ValueError("No spans found in this window")
        sha256 = digest(path)
        key = f"spans/{args.start_ms}-{args.end_ms}/{snapshot}-{sha256}.parquet"
        metadata = {"sha256": sha256, "rows": str(rows), "snapshot": str(snapshot)}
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
        print(json.dumps({
            "key": key, "rows": rows, "snapshot": snapshot, "sha256": sha256,
            "restored_trace_rows": recovered.num_rows,
        }))


if __name__ == "__main__":
    main()
