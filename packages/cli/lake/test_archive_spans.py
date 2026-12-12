"""Exercise Parquet, readback and UTC manifests without production credentials."""

import io
import json
import unittest
from contextlib import redirect_stderr
from pathlib import Path
from types import SimpleNamespace

import pyarrow as pa
from botocore.exceptions import ClientError

from archive_spans import DAY, HOUR, archive_day, archive_hour, validate_hour


class Bucket:
    def __init__(self):
        self.objects = {}
        self.break_suffix = None

    def put_object(self, *, Bucket, Key, Body, Metadata, IfNoneMatch):
        assert IfNoneMatch == "*"
        if Key in self.objects:
            raise ClientError({"ResponseMetadata": {"HTTPStatusCode": 412}}, "PutObject")
        self.objects[Key] = (Body.read(), Metadata)

    def head_object(self, *, Bucket, Key):
        return {"Metadata": self.objects[Key][1]}

    def download_file(self, bucket, key, path):
        data = self.objects[key][0]
        if self.break_suffix and key.endswith(self.break_suffix):
            data = b"corrupt"
        Path(path).write_bytes(data)


class Source:
    def snapshot_by_id(self, value):
        return SimpleNamespace(snapshot_id=value, timestamp_ms=value * DAY)

    def scan(self, *, row_filter, snapshot_id):
        assert row_filter is not None
        count = 2 if snapshot_id == 2 and self.start == 4 * HOUR else 1
        data = pa.table({"trace_id": ["trace"] * count, "start_ms": [self.start] * count})
        return SimpleNamespace(to_arrow_batch_reader=data.to_reader)


class ArchiveTests(unittest.TestCase):
    def setUp(self):
        self.bucket = Bucket()
        self.source = Source()
        self.args = SimpleNamespace(bucket="private", table="glass.spans", start_ms=0, end_ms=DAY)

    def hour(self, args, snapshot, start):
        self.source.start = start
        options = SimpleNamespace(start_ms=start, end_ms=start + HOUR,
                                  bucket=args.bucket, snapshot=snapshot)
        return archive_hour(self.bucket, self.source, options)

    def day(self, snapshot=1, run=None):
        with redirect_stderr(io.StringIO()):
            return archive_day(self.bucket, self.args, self.source.snapshot_by_id(snapshot),
                               run or self.hour)

    def test_replay_and_late_arrival(self):
        initial = self.day()
        self.assertEqual(initial["rows"], 24)
        self.assertEqual(initial, self.day())
        self.assertEqual(len(self.bucket.objects), 25)
        late = self.day(2)
        self.assertEqual(late["rows"], 25)
        self.assertEqual(late["restored_trace_rows"], 25)
        self.assertEqual(len(self.bucket.objects), 27)
        previous, current = [json.loads(self.bucket.objects[r["manifest"]][0])
                             for r in (initial, late)]
        self.assertEqual(previous["hours"][4]["rows"], 1)
        self.assertEqual(current["hours"][4]["rows"], 2)
        self.assertEqual(current["hours"][5]["key"], previous["hours"][5]["key"])
        self.assertTrue(all(h["snapshot"] == 2 for h in current["hours"]))

    def test_interruption_and_wrong_snapshot_do_not_publish(self):
        def interrupted(args, snapshot, start):
            if start == 2 * HOUR:
                raise RuntimeError("interrupted")
            return self.hour(args, snapshot, start)

        with self.assertRaisesRegex(RuntimeError, "interrupted"):
            self.day(run=interrupted)
        self.assertEqual(len(self.bucket.objects), 2)
        with self.assertRaisesRegex(ValueError, "Invalid archive receipt"):
            self.day(run=lambda args, snapshot, start: self.hour(args, 2, start))
        self.assertFalse(any(k.endswith(".json") for k in self.bucket.objects))
        self.assertEqual(self.day()["hours"], 24)

    def test_missing_hour_bad_trace_and_invalid_key(self):
        original = self.hour(self.args, 1, 0)
        for change in [{"start_ms": HOUR}, {"end_ms": 0}, {"restored_trace_rows": 0},
                       {"rows": 0}, {"key": "another-object"}, {"sha256": "x" * 64}]:
            with self.assertRaises(ValueError):
                validate_hour({**original, **change}, 0, 1)
        self.args.end_ms = HOUR
        with self.assertRaisesRegex(ValueError, "24 complete"):
            self.day()

    def test_object_manifest_and_metadata_corruption(self):
        self.bucket.break_suffix = ".parquet"
        with self.assertRaisesRegex(ValueError, "MinIO archive readback"):
            self.day()
        self.bucket.break_suffix = ".json"
        with self.assertRaisesRegex(ValueError, "manifest readback"):
            self.day()
        self.bucket.break_suffix = None
        key = next(iter(self.bucket.objects))
        self.bucket.objects[key][1]["rows"] = "0"
        with self.assertRaisesRegex(ValueError, "different content"):
            self.day()


if __name__ == "__main__":
    unittest.main()
