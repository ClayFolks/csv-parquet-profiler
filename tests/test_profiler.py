# Made by Farbod Yekta.
"""Tests for the command-line profiler: python3 -m unittest discover -s tests -p 'test_*.py'"""
import json
import os
import subprocess
import sys
import tempfile
import unittest

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
sys.path.insert(0, os.path.join(ROOT, "python"))
import profiler  # noqa: E402

SAMPLES = os.path.join(ROOT, "samples")


class ProfilerTests(unittest.TestCase):
    def test_ecommerce_csv(self):
        p = profiler.profile(profiler.load(os.path.join(SAMPLES, "ecommerce_orders.csv")))
        self.assertEqual(p["dataset"]["rows"], 1214)
        self.assertEqual(p["dataset"]["columns"], 14)
        self.assertEqual(p["duplicates"]["duplicate_rows"], 14)
        cols = {c["name"]: c for c in p["columns"]}
        self.assertEqual(cols["shipping_cost"]["missing"], 38)
        self.assertEqual(cols["country"]["missing"], 23)
        self.assertEqual(cols["quantity"]["negatives"], 1)
        self.assertEqual(cols["order_ts"]["type"], "datetime")

    def test_crm_tsv_currency(self):
        ds = profiler.load(os.path.join(SAMPLES, "messy_crm_contacts.tsv"))
        self.assertEqual(ds["format"], "tsv")
        cols = {c["name"]: c for c in profiler.profile(ds)["columns"]}
        self.assertEqual(cols["annual_revenue"]["type"], "decimal")
        self.assertEqual(cols["created_date"]["type"], "date")
        self.assertTrue(any("invalid email" in i for i in cols["email"]["issues"]))

    def test_jsonl(self):
        ds = profiler.load(os.path.join(SAMPLES, "ecommerce_orders.jsonl"))
        self.assertEqual(ds["format"], "jsonl")
        self.assertEqual(len(ds["rows"]), 1214)

    def test_parquet_codecs(self):
        try:
            import pyarrow  # noqa: F401
        except ImportError:
            self.skipTest("pyarrow not installed")
        for name, codec in [("ecommerce_orders.parquet", "snappy"), ("financial_ledger.parquet", "zstd"), ("messy_crm_contacts.parquet", "gzip")]:
            ds = profiler.load(os.path.join(SAMPLES, name))
            self.assertEqual(ds["format"], "parquet")
            self.assertIn(codec, ds["parquet"]["compression"])
        csv_p = profiler.profile(profiler.load(os.path.join(SAMPLES, "ecommerce_orders.csv")))
        pq_p = profiler.profile(profiler.load(os.path.join(SAMPLES, "ecommerce_orders.parquet")))
        self.assertEqual(csv_p["dataset"]["rows"], pq_p["dataset"]["rows"])
        self.assertEqual(csv_p["duplicates"]["duplicate_rows"], pq_p["duplicates"]["duplicate_rows"])

    def test_schema_drift(self):
        a = profiler.profile(profiler.load(os.path.join(SAMPLES, "financial_ledger.csv")))
        b = profiler.profile(profiler.load(os.path.join(SAMPLES, "financial_ledger_q4_extract.csv")))
        d = profiler.compare(a, b)
        self.assertEqual(d["summary"]["removed"], 2)
        self.assertEqual(d["summary"]["added"], 3)
        self.assertGreaterEqual(d["summary"]["type_changed"], 1)

    def test_cli_outputs(self):
        with tempfile.TemporaryDirectory() as out:
            res = subprocess.run([sys.executable, os.path.join(ROOT, "python", "profiler.py"),
                                  os.path.join(SAMPLES, "ecommerce_orders.csv"), "--out", out], capture_output=True, text=True)
            self.assertEqual(res.returncode, 0, res.stderr)
            for suffix in ["_audit.json", "_audit.md", "_audit.html", "_audit.sql", "_clean.py", "_clean.csv"]:
                self.assertTrue(os.path.exists(os.path.join(out, "ecommerce_orders" + suffix)), suffix)
            with open(os.path.join(out, "ecommerce_orders_audit.json")) as fh:
                self.assertEqual(json.load(fh)["dataset"]["rows"], 1214)
            with open(os.path.join(out, "ecommerce_orders_clean.csv")) as fh:
                self.assertEqual(sum(1 for _ in fh) - 1, 1200)

    def test_sql_templates_run(self):
        import csv
        import sqlite3
        con = sqlite3.connect(":memory:")
        rows = list(csv.reader(open(os.path.join(SAMPLES, "ecommerce_orders.csv"))))
        cols = rows[0]
        con.execute("CREATE TABLE ecommerce_orders (%s)" % ", ".join('"%s" TEXT' % c for c in cols))
        con.executemany("INSERT INTO ecommerce_orders VALUES (%s)" % ",".join("?" * len(cols)), rows[1:])
        script = open(os.path.join(ROOT, "sql", "audit_templates.sql")).read()
        con.executescript(script)
        self.assertEqual(con.execute("SELECT COUNT(*) FROM ecommerce_orders").fetchone()[0], 1214)


if __name__ == "__main__":
    unittest.main()
