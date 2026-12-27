#!/usr/bin/env python3
# Made by Farbod Yekta.
"""CSV & Parquet Data Profiler - command-line data quality profiler.

Profiles CSV, TSV, JSON Lines, JSON and Parquet files (full Parquet support through
PyArrow, including Snappy, Gzip, Zstandard, Brotli and LZ4 compression), and writes
Markdown, HTML and JSON audit reports, SQL audit queries, a Python cleaning script
and a cleaned CSV.

Standard library only for CSV / TSV / JSON / JSON Lines. Parquet needs PyArrow:
    python3 -m pip install -r python/requirements.txt

Examples:
    python3 python/profiler.py samples/ecommerce_orders.csv
    python3 python/profiler.py samples/financial_ledger.parquet --out reports/
    python3 python/profiler.py samples/financial_ledger.csv --compare samples/financial_ledger_q4_extract.csv
    python3 python/profiler.py data.csv --format json
"""
from __future__ import annotations

import argparse
import csv
import html
import io
import json
import math
import os
import re
import statistics
import sys
from collections import Counter, OrderedDict
from datetime import datetime, timezone

MISSING_TOKENS = {"", "null", "na", "n/a", "nan", "none", "nil", "<na>", "#n/a", "undefined"}
INT_RE = re.compile(r"^[+-]?\d{1,18}$")
DEC_RE = re.compile(r"^[+-]?(\$|€|£)?\s?(\d{1,3}(,\d{3})+|\d+)(\.\d+)?\s?%?$|^[+-]?\.\d+$|^[+-]?\d+(\.\d+)?[eE][+-]?\d+$")
BOOL_WORDS = {"true", "false", "yes", "no", "y", "n", "t", "f"}
DATE_RES = [
    ("iso", re.compile(r"^\d{4}-\d{2}-\d{2}$")),
    ("slash", re.compile(r"^\d{1,2}/\d{1,2}/\d{4}$")),
    ("dmon", re.compile(r"^\d{1,2}-[A-Za-z]{3}-\d{4}$")),
]
DATETIME_RE = re.compile(r"^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:?\d{2})?$")
EMAIL_RE = re.compile(r"^[^\s@]+@[^\s@]+\.[^\s@]+$")
MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"]
FENCE = chr(96) * 3

csv.field_size_limit(min(sys.maxsize, 2**31 - 1))


def is_missing(v):
    if v is None:
        return True
    return str(v).strip().lower() in MISSING_TOKENS


def parse_number(v):
    s = str(v).strip()
    if not s:
        return None
    pct = s.endswith("%")
    if pct:
        s = s[:-1].strip()
    s = re.sub(r"^([+-]?)\s*[$€£]\s?", r"\1", s).replace(",", "")
    if not re.fullmatch(r"[+-]?(\d+\.?\d*|\.\d+)([eE][+-]?\d+)?", s):
        return None
    try:
        x = float(s)
    except ValueError:
        return None
    if not math.isfinite(x):
        return None
    return x / 100 if pct else x


def parse_date(v):
    s = str(v).strip()
    m = re.match(r"^(\d{4})-(\d{2})-(\d{2})(?:[ T](\d{2}):(\d{2})(?::(\d{2}))?)?", s)
    try:
        if m:
            return datetime(int(m[1]), int(m[2]), int(m[3]), int(m[4] or 0), int(m[5] or 0), int(m[6] or 0))
        m = re.match(r"^(\d{1,2})/(\d{1,2})/(\d{4})$", s)
        if m:
            return datetime(int(m[3]), int(m[1]), int(m[2]))
        m = re.match(r"^(\d{1,2})-([A-Za-z]{3})-(\d{4})$", s)
        if m and m[2].lower() in MONTHS:
            return datetime(int(m[3]), MONTHS.index(m[2].lower()) + 1, int(m[1]))
    except ValueError:
        return None
    return None


def unique_names(names):
    out, seen = [], set()
    for i, raw in enumerate(names):
        name = raw.strip() or f"column_{i + 1}"
        base, k = name, 1
        while name in seen:
            k += 1
            name = f"{base}_{k}"
        seen.add(name)
        out.append(name)
    return out


# ------------------------------------------------------------------ readers

def detect_delimiter(sample):
    try:
        return csv.Sniffer().sniff(sample, delimiters=",\t;|").delimiter
    except csv.Error:
        counts = {d: sample.count(d) for d in ",\t;|"}
        return max(counts, key=counts.get) if any(counts.values()) else ","


def read_delimited(path, delimiter=None):
    with open(path, "r", encoding="utf-8-sig", newline="") as f:
        text = f.read()
    d = delimiter or detect_delimiter(text[:65536])
    rows = [r for r in csv.reader(io.StringIO(text), delimiter=d) if not (len(r) == 1 and r[0].strip() == "")]
    if not rows:
        return [], [], "csv", {}
    header = unique_names(rows[0])
    data = []
    for r in rows[1:]:
        r = list(r[: len(header)]) + [""] * max(0, len(header) - len(r))
        data.append(r)
    return header, data, ("tsv" if d == "\t" else "csv"), {}


def _flatten(obj, prefix=""):
    out = OrderedDict()
    for k, v in obj.items():
        key = f"{prefix}.{k}" if prefix else str(k)
        if isinstance(v, dict):
            out.update(_flatten(v, key))
        else:
            out[key] = v
    return out


def _cell(v):
    if v is None:
        return None
    if isinstance(v, bool):
        return "true" if v else "false"
    if isinstance(v, (dict, list)):
        return json.dumps(v, default=str)
    return str(v)


def read_json(path):
    with open(path, "r", encoding="utf-8-sig") as f:
        text = f.read()
    records, bad = [], 0
    stripped = text.strip()
    fmt = "jsonl"
    if stripped.startswith("["):
        records = json.loads(stripped)
        fmt = "json"
    else:
        for line in stripped.splitlines():
            if not line.strip():
                continue
            try:
                records.append(json.loads(line))
            except json.JSONDecodeError:
                bad += 1
    objs = [_flatten(r) if isinstance(r, dict) else OrderedDict(value=r) for r in records]
    cols = []
    for o in objs:
        for k in o:
            if k not in cols:
                cols.append(k)
    rows = [[_cell(o[c]) if c in o else None for c in cols] for o in objs]
    meta = {"notes": [f"{bad} lines could not be parsed as JSON and were skipped."]} if bad else {}
    return cols, rows, fmt, meta


def read_parquet(path):
    try:
        import pyarrow.parquet as pq
    except ImportError:
        raise SystemExit("Reading Parquet needs PyArrow. Install it with: python3 -m pip install -r python/requirements.txt")
    pf = pq.ParquetFile(path)
    table = pf.read()
    meta = pf.metadata
    schema = pf.schema_arrow
    codecs = set()
    compressed = uncompressed = 0
    for rg in range(meta.num_row_groups):
        group = meta.row_group(rg)
        for c in range(group.num_columns):
            col = group.column(c)
            codecs.add(col.compression.lower())
            compressed += col.total_compressed_size
            uncompressed += col.total_uncompressed_size
    pq_summary = {
        "created_by": meta.created_by or "unknown",
        "format_version": meta.format_version,
        "num_rows": meta.num_rows,
        "row_groups": meta.num_row_groups,
        "compression": sorted(codecs),
        "compressed_bytes": compressed,
        "uncompressed_bytes": uncompressed,
        "columns": [
            {"name": fld.name, "physical": str(pf.schema.column(i).physical_type), "logical": str(fld.type), "nullable": fld.nullable}
            for i, fld in enumerate(schema)
        ],
    }
    cols = list(table.column_names)
    rows = []
    for rec in table.to_pylist():
        row = []
        for c in cols:
            v = rec.get(c)
            if isinstance(v, datetime):
                v = v.isoformat(sep=" ")
            row.append(_cell(v))
        rows.append(row)
    return cols, rows, "parquet", {"parquet": pq_summary}


def load(path):
    ext = os.path.splitext(path)[1].lower()
    if ext in (".parquet", ".pq", ".parq"):
        cols, rows, fmt, meta = read_parquet(path)
    elif ext in (".jsonl", ".ndjson", ".json"):
        cols, rows, fmt, meta = read_json(path)
    elif ext in (".tsv", ".tab"):
        cols, rows, fmt, meta = read_delimited(path, "\t")
    else:
        cols, rows, fmt, meta = read_delimited(path)
    return {
        "name": os.path.basename(path),
        "path": path,
        "format": fmt,
        "columns": cols,
        "rows": rows,
        "bytes": os.path.getsize(path),
        "notes": meta.get("notes", []),
        "parquet": meta.get("parquet"),
    }


# ------------------------------------------------------------------ profiling

def infer_type(values):
    if not values:
        return "empty", False
    n = len(values)
    vals = [v.strip() for v in values]
    ints = sum(1 for v in vals if INT_RE.match(v))
    decs = sum(1 for v in vals if (INT_RE.match(v) or DEC_RE.match(v)) and parse_number(v) is not None)
    bools = sum(1 for v in vals if v.lower() in BOOL_WORDS)
    dts = sum(1 for v in vals if DATETIME_RE.match(v))
    shapes = Counter()
    dates = 0
    for v in vals:
        for name, rx in DATE_RES:
            if rx.match(v):
                dates += 1
                shapes[name] += 1
                break
    thr = 0.95
    leading_zero = any(re.match(r"^0\d+", v) for v in vals)
    if ints / n >= thr and not leading_zero:
        return "integer", False
    if ints / n >= thr and leading_zero:
        return "text", False  # leading zeros: identifiers such as ZIP codes
    if decs / n >= thr:
        return "decimal", any(re.search(r"[$€£,%]", v) for v in vals)
    if bools / n >= thr:
        return "boolean", len({v.lower() for v in vals}) > 2
    if (dts + dates) / n >= thr:
        if dts / n >= thr:
            return "datetime", False
        if dates / n >= thr:
            return "date", len(shapes) > 1
        return "datetime", True
    return "text", False


def quantile(sorted_vals, q):
    if not sorted_vals:
        return float("nan")
    pos = (len(sorted_vals) - 1) * q
    lo, hi = math.floor(pos), math.ceil(pos)
    return sorted_vals[lo] + (sorted_vals[hi] - sorted_vals[lo]) * (pos - lo)


def r(x, d=4):
    if x is None or (isinstance(x, float) and not math.isfinite(x)):
        return None
    return round(x, d)


def profile_column(name, index, raw, total):
    missing = blanks = ws = 0
    present = []
    freq = Counter()
    lower = {}
    for v in raw:
        if v is not None and str(v).strip() == "":
            blanks += 1
        if is_missing(v):
            missing += 1
            continue
        s = str(v)
        if s != s.strip():
            ws += 1
        present.append(s)
        freq[s] += 1
        lower.setdefault(s.strip().lower(), set()).add(s)
    case_variants = sum(len(s) - 1 for s in lower.values() if len(s) > 1)
    typ, mixed = infer_type(present)
    distinct = len(freq)
    col = OrderedDict(
        name=name, index=index, type=typ, mixed_formats=mixed, count=len(present), missing=missing,
        missing_pct=r(missing / max(1, total) * 100, 2), blank_strings=blanks, distinct=distinct,
        distinct_pct=r(distinct / max(1, len(present)) * 100, 2), unique=bool(present) and distinct == len(present),
        whitespace_issues=ws, case_variants=case_variants,
        top_values=[{"value": v, "count": c, "pct": r(c / max(1, len(present)) * 100, 2)} for v, c in freq.most_common(8)],
    )
    if typ in ("integer", "decimal"):
        nums = [x for x in (parse_number(s) for s in present) if x is not None]
        if nums:
            srt = sorted(nums)
            mean = statistics.fmean(nums)
            sd = statistics.stdev(nums) if len(nums) > 1 else 0.0
            q1, q3 = quantile(srt, 0.25), quantile(srt, 0.75)
            iqr = q3 - q1
            lo, hi = q1 - 1.5 * iqr, q3 + 1.5 * iqr
            out_iqr = [x for x in nums if x < lo or x > hi] if iqr > 0 else []
            out_z = [x for x in nums if abs((x - mean) / sd) > 3] if sd > 0 else []
            col.update(
                min=srt[0], max=srt[-1], mean=r(mean), median=r(quantile(srt, 0.5)), stddev=r(sd),
                q1=r(q1), q3=r(q3), iqr=r(iqr), zeros=sum(1 for x in nums if x == 0),
                negatives=sum(1 for x in nums if x < 0), outliers_iqr=len(out_iqr), outliers_z=len(out_z),
                iqr_bounds=[r(lo), r(hi)],
                outlier_examples=sorted(set(out_iqr), key=lambda x: -abs(x - mean))[:5],
            )
    elif typ in ("date", "datetime"):
        ds = sorted(d for d in (parse_date(s) for s in present) if d is not None)
        if ds:
            f = "%Y-%m-%d" if typ == "date" else "%Y-%m-%d %H:%M:%S"
            col.update(min=ds[0].strftime(f), max=ds[-1].strftime(f))
    elif present:
        lens = [len(s) for s in present]
        col.update(min=min(lens), max=max(lens), min_length=min(lens), max_length=max(lens), avg_length=r(sum(lens) / len(lens), 2))
    issues = []
    if col["missing_pct"] >= 5:
        issues.append(f"{col['missing_pct']}% missing")
    if typ == "empty":
        issues.append("column is entirely empty")
    if mixed:
        issues.append("mixed value formats")
    if ws:
        issues.append(f"{ws} value(s) with leading/trailing whitespace")
    if case_variants:
        issues.append(f"{case_variants} case/spacing variant(s)")
    if col.get("outliers_iqr") and col["count"] and col["outliers_iqr"] / col["count"] > 0.001:
        issues.append(f"{col['outliers_iqr']} IQR outlier(s)")
    if col.get("negatives") and re.search(r"quantity|qty|count|age|price|amount|units", name, re.I):
        issues.append(f"{col['negatives']} negative value(s)")
    if distinct == 1 and len(present) > 1:
        issues.append("constant value")
    if re.search(r"e-?mail", name, re.I) and present:
        bad = sum(1 for s in present if not EMAIL_RE.match(s.strip()))
        if bad:
            issues.append(f"{bad} invalid email(s)")
    col["issues"] = issues
    return col


def find_duplicates(rows):
    counts = OrderedDict()
    for i, row in enumerate(rows):
        key = tuple(row)
        if key in counts:
            counts[key][1] += 1
        else:
            counts[key] = [i, 1]
    dup_rows = groups = 0
    examples = []
    for key, (first, n) in counts.items():
        if n > 1:
            groups += 1
            dup_rows += n - 1
            examples.append({"row": first + 1, "copies": n, "preview": " | ".join("NULL" if v is None else str(v) for v in key[:6])})
    examples.sort(key=lambda e: -e["copies"])
    return {"duplicate_rows": dup_rows, "duplicate_groups": groups,
            "duplicate_pct": r(dup_rows / max(1, len(rows)) * 100, 2), "examples": examples[:10]}


def profile(ds):
    total = len(ds["rows"])
    cols = []
    for i, c in enumerate(ds["columns"]):
        cols.append(profile_column(c, i, [row[i] if i < len(row) else None for row in ds["rows"]], total))
    dups = find_duplicates(ds["rows"])
    cells = total * len(ds["columns"])
    missing_cells = sum(c["missing"] for c in cols)
    missing_pct = r(missing_cells / max(1, cells) * 100, 2)
    issue_cols = sum(1 for c in cols if c["issues"])
    score = 100 - min(40, missing_pct * 2) - min(25, dups["duplicate_pct"] * 3) - min(25, issue_cols / max(1, len(cols)) * 25)
    score = max(0, round(score))
    grade = "A" if score >= 90 else "B" if score >= 80 else "C" if score >= 70 else "D" if score >= 60 else "F"
    return {
        "dataset": {
            "name": ds["name"], "format": ds["format"], "rows": total, "columns": len(ds["columns"]), "cells": cells,
            "missing_cells": missing_cells, "missing_pct": missing_pct, "duplicate_rows": dups["duplicate_rows"],
            "duplicate_pct": dups["duplicate_pct"], "file_bytes": ds["bytes"], "quality_score": score, "quality_grade": grade,
            "columns_with_issues": issue_cols, "profiled_at": datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
        },
        "columns": cols,
        "duplicates": dups,
        "parquet": ds.get("parquet"),
        "notes": ds.get("notes", []),
    }


def compare(base, new):
    b = {c["name"].lower(): c for c in base["columns"]}
    n = {c["name"].lower(): c for c in new["columns"]}
    rows = []
    added = removed = type_changed = changed = unchanged = 0
    for c in base["columns"]:
        o = n.get(c["name"].lower())
        if not o:
            removed += 1
            rows.append({"column": c["name"], "status": "removed", "baseline_type": c["type"], "changes": ["column removed"]})
            continue
        ch = []
        if c["type"] != o["type"]:
            ch.append(f"type {c['type']} -> {o['type']}")
            type_changed += 1
        if abs(c["missing_pct"] - o["missing_pct"]) >= 1:
            ch.append(f"missing {c['missing_pct']}% -> {o['missing_pct']}%")
        if c["distinct"] and abs(o["distinct"] - c["distinct"]) / c["distinct"] >= 0.25:
            ch.append(f"distinct {c['distinct']} -> {o['distinct']}")
        if c["index"] != o["index"]:
            ch.append(f"position {c['index'] + 1} -> {o['index'] + 1}")
        if ch:
            changed += 1
        else:
            unchanged += 1
        rows.append({"column": c["name"], "status": "changed" if ch else "unchanged", "baseline_type": c["type"],
                     "compared_type": o["type"], "baseline_missing_pct": c["missing_pct"], "compared_missing_pct": o["missing_pct"],
                     "baseline_distinct": c["distinct"], "compared_distinct": o["distinct"], "changes": ch})
    for o in new["columns"]:
        if o["name"].lower() not in b:
            added += 1
            rows.append({"column": o["name"], "status": "added", "compared_type": o["type"], "changes": ["column added"]})
    return {"baseline": base["dataset"]["name"], "compared": new["dataset"]["name"], "rows": rows,
            "summary": {"added": added, "removed": removed, "type_changed": type_changed, "changed": changed,
                        "unchanged": unchanged, "baseline_rows": base["dataset"]["rows"], "compared_rows": new["dataset"]["rows"]}}


# ------------------------------------------------------------------ SQL and Python generation

SQL_TYPES = {"integer": "BIGINT", "decimal": "NUMERIC(18, 4)", "boolean": "BOOLEAN", "date": "DATE",
             "datetime": "TIMESTAMP", "text": "TEXT", "empty": "TEXT"}


def sql_ident(name):
    s = re.sub(r"[^a-z0-9_]+", "_", name.strip().lower()).strip("_")
    if not s:
        return "col"
    return s if re.match(r"^[a-z_]", s) else "c_" + s


def table_name(name):
    return sql_ident(os.path.splitext(name)[0]) or "dataset"


def sql_scripts(p):
    t = table_name(p["dataset"]["name"])
    cols = [sql_ident(c["name"]) for c in p["columns"]]
    create = [f"-- Staging table for {p['dataset']['name']}", f"CREATE TABLE {t} ("]
    create.append(",\n".join(
        f"    {sql_ident(c['name']).ljust(24)} {SQL_TYPES[c['type']]}{' NOT NULL' if c['missing'] == 0 else ''}" for c in p["columns"]))
    create.append(");")
    audit = ["-- Null / missing-value audit", "SELECT", "    COUNT(*) AS total_rows,"]
    audit.append(",\n".join(
        f"    SUM(CASE WHEN {c} IS NULL OR TRIM(CAST({c} AS TEXT)) = '' OR UPPER(TRIM(CAST({c} AS TEXT))) IN ('NULL', 'NA', 'N/A', 'NAN', 'NONE') THEN 1 ELSE 0 END) AS {c}_missing"
        for c in cols))
    audit.append(f"FROM {t};")
    key = next((sql_ident(c["name"]) for c in p["columns"] if c["unique"] and sql_ident(c["name"]).endswith("id")), cols[0] if cols else "1")
    dedup = [
        f"-- Exact-duplicate removal ({p['duplicates']['duplicate_rows']} duplicate rows found)",
        "WITH ranked AS (",
        "    SELECT",
        "        t.*,",
        f"        ROW_NUMBER() OVER (PARTITION BY {', '.join(cols)} ORDER BY {key}) AS rn",
        f"    FROM {t} AS t",
        ")",
        f"SELECT {', '.join(cols)}",
        "FROM ranked",
        "WHERE rn = 1;",
    ]
    outliers = []
    for c in p["columns"]:
        if c.get("iqr_bounds"):
            cid = sql_ident(c["name"])
            lo, hi = c["iqr_bounds"]
            outliers.append(f"-- {c['name']}: IQR bounds [{lo}, {hi}]\nSELECT * FROM {t} WHERE {cid} < {lo} OR {cid} > {hi};")
    return {"create_table": "\n".join(create), "null_audit": "\n".join(audit), "deduplicate": "\n".join(dedup),
            "outliers": "\n\n".join(outliers) or "-- No numeric columns."}


def python_script(ds, p):
    name = ds["name"]
    fmt = ds["format"]
    reader = {"parquet": f'df = pd.read_parquet("{name}")', "jsonl": f'df = pd.read_json("{name}", lines=True)',
              "json": f'df = pd.read_json("{name}")', "tsv": f'df = pd.read_csv("{name}", sep="\\t", dtype=str, keep_default_na=False)'}.get(
        fmt, f'df = pd.read_csv("{name}", dtype=str, keep_default_na=False)')
    numeric = [c["name"] for c in p["columns"] if c["type"] in ("integer", "decimal")]
    dates = [c["name"] for c in p["columns"] if c["type"] in ("date", "datetime")]
    lines = ["# Cleaning script generated by CSV & Parquet Data Profiler", "import pandas as pd", "", reader, "",
             "MISSING = ['', 'null', 'NULL', 'NA', 'N/A', 'n/a', 'NaN', 'nan', 'none', 'None', 'nil']",
             "for col in df.select_dtypes(include=['object', 'string']).columns:",
             "    df[col] = df[col].astype('string').str.strip()",
             "df = df.replace(MISSING, pd.NA)", ""]
    if numeric:
        lines += [f"for col in {numeric!r}:",
                  "    df[col] = pd.to_numeric(df[col].astype('string').str.replace(r'[$€£,%\\s]', '', regex=True), errors='coerce')", ""]
    if dates:
        lines += [f"for col in {dates!r}:", "    df[col] = pd.to_datetime(df[col], errors='coerce', format='mixed')", ""]
    lines += ["before = len(df)", "df = df.drop_duplicates()", "print(f'removed {before - len(df):,} duplicate rows')",
              f'df.to_csv("{table_name(name)}_clean.csv", index=False)']
    return "\n".join(lines) + "\n"


def cleaned_csv(ds):
    seen, out = set(), []
    for row in ds["rows"]:
        new = []
        for i in range(len(ds["columns"])):
            v = row[i] if i < len(row) else None
            if v is None:
                new.append(None)
                continue
            v = str(v).strip()
            if v.lower() in MISSING_TOKENS:
                v = None
            elif re.search(r"e-?mail", ds["columns"][i], re.I):
                v = v.lower()
            new.append(v)
        key = tuple(new)
        if key in seen:
            continue
        seen.add(key)
        out.append(new)
    buf = io.StringIO()
    w = csv.writer(buf, lineterminator="\n")
    w.writerow(ds["columns"])
    for row in out:
        w.writerow(["" if v is None else v for v in row])
    return buf.getvalue(), len(ds["rows"]) - len(out)


# ------------------------------------------------------------------ reports

def f(v):
    if v is None:
        return ""
    if isinstance(v, float):
        return f"{v:,.4f}".rstrip("0").rstrip(".")
    if isinstance(v, int):
        return f"{v:,}"
    return str(v)


def markdown_report(p, drift=None, sql=None):
    d = p["dataset"]
    o = [f"# Data Quality Audit: {d['name']}", "", f"Generated by ClayFolks CSV & Parquet Data Profiler on {d['profiled_at']}.", "",
         "## Summary", "", "| Metric | Value |", "| --- | ---: |", f"| Format | {d['format'].upper()} |", f"| Rows | {f(d['rows'])} |",
         f"| Columns | {d['columns']} |", f"| Missing cells | {f(d['missing_cells'])} ({d['missing_pct']}%) |",
         f"| Duplicate rows | {f(d['duplicate_rows'])} ({d['duplicate_pct']}%) |", f"| Columns with issues | {d['columns_with_issues']} |",
         f"| Quality score | {d['quality_score']} / 100 ({d['quality_grade']}) |", ""]
    if p.get("parquet"):
        q = p["parquet"]
        o += ["## Parquet metadata", "", f"- Created by: {q['created_by']}", f"- Format version: {q['format_version']}",
              f"- Row groups: {q['row_groups']}", f"- Compression: {', '.join(q['compression'])}",
              f"- Size: {f(q['compressed_bytes'])} bytes compressed / {f(q['uncompressed_bytes'])} bytes uncompressed", "",
              "| Column | Physical type | Arrow type | Nullable |", "| --- | --- | --- | --- |"]
        o += [f"| {c['name']} | {c['physical']} | {c['logical']} | {'yes' if c['nullable'] else 'no'} |" for c in q["columns"]]
        o.append("")
    o += ["## Column profile", "",
          "| Column | Type | Missing | Missing % | Distinct | Min | Max | Mean | Median | Std dev | IQR outliers | Z-score outliers | Issues |",
          "| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | --- |"]
    for c in p["columns"]:
        o.append("| " + " | ".join([
            c["name"], c["type"], f(c["missing"]), str(c["missing_pct"]), f(c["distinct"]), f(c.get("min")), f(c.get("max")),
            f(c.get("mean")), f(c.get("median")), f(c.get("stddev")), f(c.get("outliers_iqr")), f(c.get("outliers_z")),
            "; ".join(c["issues"]).replace("|", "/")]) + " |")
    o += ["", "## Duplicate rows", "", f"{f(p['duplicates']['duplicate_rows'])} duplicate rows in {f(p['duplicates']['duplicate_groups'])} groups.", ""]
    o += [f"- Row {e['row']}: {e['copies']} copies: {e['preview']}" for e in p["duplicates"]["examples"][:5]]
    if drift:
        s = drift["summary"]
        o += ["", f"## Schema drift: {drift['baseline']} vs {drift['compared']}", "",
              f"Added {s['added']}, removed {s['removed']}, type changed {s['type_changed']}, changed {s['changed']}, unchanged {s['unchanged']}.", "",
              "| Column | Status | Baseline type | Compared type | Changes |", "| --- | --- | --- | --- | --- |"]
        o += [f"| {x['column']} | {x['status']} | {x.get('baseline_type', '-')} | {x.get('compared_type', '-')} | {'; '.join(x['changes'])} |" for x in drift["rows"]]
    if sql:
        o += ["", "## Recommended cleaning SQL", "", FENCE + "sql", sql["create_table"], "", sql["null_audit"], "", sql["deduplicate"], FENCE]
    o += ["", "Copyright (c) 2026 ClayFolks.", ""]
    return "\n".join(o)


def html_report(p, drift=None, sql=None):
    md_rows = []
    for c in p["columns"]:
        md_rows.append("<tr>" + "".join(f"<td>{html.escape(f(v))}</td>" for v in [
            c["name"], c["type"], c["missing"], f"{c['missing_pct']}%", c["distinct"], c.get("min"), c.get("max"), c.get("mean"),
            c.get("median"), c.get("stddev"), c.get("outliers_iqr"), c.get("outliers_z"), "; ".join(c["issues"])]) + "</tr>")
    d = p["dataset"]
    drift_html = ""
    if drift:
        drift_html = f"<h2>Schema drift: {html.escape(drift['baseline'])} vs {html.escape(drift['compared'])}</h2><table><tr><th>Column</th><th>Status</th><th>Baseline type</th><th>Compared type</th><th>Changes</th></tr>" + "".join(
            f"<tr><td>{html.escape(x['column'])}</td><td>{x['status']}</td><td>{x.get('baseline_type', '-')}</td><td>{x.get('compared_type', '-')}</td><td>{html.escape('; '.join(x['changes']))}</td></tr>" for x in drift["rows"]) + "</table>"
    sql_html = f"<h2>Recommended cleaning SQL</h2><pre>{html.escape(chr(10).join([sql['create_table'], '', sql['null_audit'], '', sql['deduplicate']]))}</pre>" if sql else ""
    return f"""<!DOCTYPE html>
<html lang="en"><head><meta charset="utf-8"><title>Data Quality Audit: {html.escape(d['name'])}</title>
<style>body{{font:14px/1.5 system-ui,sans-serif;color:#1b2330;max-width:1180px;margin:0 auto;padding:28px}}h1{{font-size:26px}}h2{{color:#1f3b63;margin-top:28px}}
table{{border-collapse:collapse;width:100%;font-size:13px}}th,td{{border-bottom:1px solid #e3e8ee;padding:6px 8px;text-align:left}}th{{background:#eef2f7}}
.kpis span{{display:inline-block;margin-right:22px}}pre{{background:#0f172a;color:#e2e8f0;padding:14px;border-radius:8px;overflow:auto}}</style></head>
<body><p><strong>ClayFolks · CSV &amp; Parquet Data Profiler</strong></p><h1>Data Quality Audit: {html.escape(d['name'])}</h1>
<p class="kpis"><span>Rows: <strong>{f(d['rows'])}</strong></span><span>Columns: <strong>{d['columns']}</strong></span><span>Missing: <strong>{d['missing_pct']}%</strong></span><span>Duplicate rows: <strong>{f(d['duplicate_rows'])}</strong></span><span>Quality score: <strong>{d['quality_score']} / 100 ({d['quality_grade']})</strong></span></p>
<h2>Column profile</h2><table><tr><th>Column</th><th>Type</th><th>Missing</th><th>Missing %</th><th>Distinct</th><th>Min</th><th>Max</th><th>Mean</th><th>Median</th><th>Std dev</th><th>IQR outliers</th><th>Z outliers</th><th>Issues</th></tr>
{''.join(md_rows)}</table>
{drift_html}{sql_html}<p>Copyright (c) 2026 ClayFolks.</p></body></html>
"""


def print_summary(p):
    d = p["dataset"]
    print(f"{d['name']}  [{d['format'].upper()}]  {d['rows']:,} rows x {d['columns']} columns")
    print(f"missing cells {d['missing_pct']}%   duplicate rows {d['duplicate_rows']:,}   quality score {d['quality_score']}/100 ({d['quality_grade']})")
    if p.get("parquet"):
        q = p["parquet"]
        print(f"parquet: {q['created_by']}, {q['row_groups']} row group(s), compression {', '.join(q['compression'])}")
    hdr = f"{'column':<22}{'type':<10}{'missing':>8}{'miss%':>8}{'distinct':>10}{'min':>14}{'max':>14}{'mean':>14}{'iqr_out':>9}"
    print(hdr)
    print("-" * len(hdr))
    for c in p["columns"]:
        def s(v, w=14):
            t = f(v)
            return (t[: w - 1] + "…") if len(t) > w else t
        print(f"{c['name'][:21]:<22}{c['type']:<10}{c['missing']:>8}{c['missing_pct']:>8}{c['distinct']:>10}{s(c.get('min')):>14}{s(c.get('max')):>14}{s(c.get('mean')):>14}{f(c.get('outliers_iqr')):>9}")
        if c["issues"]:
            print(f"{'':<22}issues: {'; '.join(c['issues'])}")


def main(argv=None):
    ap = argparse.ArgumentParser(description="Profile CSV, TSV, JSON Lines, JSON and Parquet files for data quality.")
    ap.add_argument("file", help="dataset to profile")
    ap.add_argument("--compare", help="second dataset for a schema drift comparison")
    ap.add_argument("--out", help="directory for reports (Markdown, HTML, JSON, SQL, Python, cleaned CSV)")
    ap.add_argument("--format", choices=["text", "json", "markdown", "html"], default="text", help="stdout format")
    args = ap.parse_args(argv)

    ds = load(args.file)
    p = profile(ds)
    drift = None
    if args.compare:
        drift = compare(p, profile(load(args.compare)))
    sql = sql_scripts(p)

    if args.out:
        os.makedirs(args.out, exist_ok=True)
        base = os.path.join(args.out, os.path.splitext(ds["name"])[0])
        payload = dict(p)
        if drift:
            payload["schema_drift"] = drift
        payload["sql"] = sql
        with open(base + "_audit.json", "w", encoding="utf-8") as fh:
            json.dump(payload, fh, indent=2, default=str)
        with open(base + "_audit.md", "w", encoding="utf-8") as fh:
            fh.write(markdown_report(p, drift, sql))
        with open(base + "_audit.html", "w", encoding="utf-8") as fh:
            fh.write(html_report(p, drift, sql))
        with open(base + "_audit.sql", "w", encoding="utf-8") as fh:
            fh.write("\n\n".join([sql["create_table"], sql["null_audit"], sql["deduplicate"], sql["outliers"]]) + "\n")
        with open(base + "_clean.py", "w", encoding="utf-8") as fh:
            fh.write(python_script(ds, p))
        text, removed = cleaned_csv(ds)
        with open(base + "_clean.csv", "w", encoding="utf-8") as fh:
            fh.write(text)
        print(f"wrote reports to {args.out} (cleaned CSV removed {removed} duplicate rows)")

    if args.format == "json":
        payload = dict(p)
        if drift:
            payload["schema_drift"] = drift
        print(json.dumps(payload, indent=2, default=str))
    elif args.format == "markdown":
        print(markdown_report(p, drift, sql))
    elif args.format == "html":
        print(html_report(p, drift, sql))
    elif not args.out or args.compare:
        print_summary(p)
        if drift:
            s = drift["summary"]
            print(f"\nschema drift vs {drift['compared']}: added {s['added']}, removed {s['removed']}, type changed {s['type_changed']}, changed {s['changed']}, unchanged {s['unchanged']}")
            for x in drift["rows"]:
                if x["status"] != "unchanged":
                    print(f"  {x['column']:<20} {x['status']:<10} {'; '.join(x['changes'])}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
