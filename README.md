# CSV & Parquet Data Profiler

A professional data quality workbench for CSV, TSV, JSON, JSON Lines and Parquet files. Profile every column, find missing values, outliers and duplicate rows, compare two datasets for schema drift, and generate SQL and Python cleaning scripts. Everything runs locally in the browser; uploaded files are never sent to a server.

**Live app:** https://clayfolks.github.io/csv-parquet-profiler/

## Languages and tech stack

| Part | Built with |
| --- | --- |
| Interactive web workbench | TypeScript (compiled to ES modules), HTML5, CSS3 |
| In-browser Parquet reader | JavaScript (vendored hyparquet, hyparquet-compressors, fzstd and hysnappy) |
| Command-line profiler | Python 3 (standard library; PyArrow for Parquet) |
| Audit query templates | SQL (SQLite 3.39+, portable to PostgreSQL and DuckDB) |
| Sample datasets and configuration | JSON, JSON Lines, CSV, TSV, Parquet |
| Installable offline app | Web App Manifest (JSON), Service Worker (JavaScript) |
| Tests and tooling | Node.js test runner, Python unittest, TypeScript compiler |

## What it does

- Loads CSV, TSV, JSON arrays, JSON Lines and Parquet (Snappy, Gzip, Zstandard, Brotli and LZ4) by file picker or drag and drop
- Built-in sample datasets: e-commerce orders (CSV, JSON Lines and Parquet), messy CRM contacts (TSV and Parquet), a financial ledger (CSV and Parquet) and a later ledger extract with schema drift
- Column-by-column profiling: inferred data type (integer, decimal, boolean, date, datetime, text), null/missing counts and percentages, distinct cardinality, min, max, mean, median, standard deviation, quartiles
- Outlier detection with the IQR rule (1.5 × IQR) and Z-score (|z| > 3), distribution histograms and top values
- Data quality checks: leading/trailing whitespace, case variants, mixed date formats, invalid emails, negative quantities, constant columns
- Exact duplicate row detector and key-column uniqueness checks
- Parquet metadata panel: writer, format version, row groups, compression codecs, compressed and uncompressed sizes, physical and logical column types
- Schema drift comparator: added, removed and changed columns, type changes, missing-rate and cardinality shifts, position changes
- Auto-generated SQL: `CREATE TABLE` with inferred types, null-audit queries, deduplication CTE with `ROW_NUMBER()`, and outlier checks
- Auto-generated Python (pandas) cleaning script
- Pro exports: full Markdown, HTML and JSON audit reports, plus a cleaned CSV (trimmed, missing markers normalised, exact duplicates removed)
- Quality score with a letter grade, dark and light themes, installable and works offline

## Free preview vs. Pro

The free preview profiles the built-in samples and uploaded files up to 2 MB / 5,000 rows, with column statistics, outliers, duplicates, Parquet metadata and data preview.

Pro ($4.99) unlocks:
- Unlimited file-size uploads and all rows profiled
- Schema drift comparator
- SQL and Python cleaning script generator
- Full Markdown, HTML and JSON audit report export and cleaned CSV export

To activate, click **Unlock Pro** in the app and paste your license key. The key is checked on your device. The $29.99 ClayFolks All-Access Pass also unlocks Pro.

## Command-line profiler (Python + SQL)

CSV, TSV, JSON and JSON Lines need only Python 3.9+. Parquet needs PyArrow.

```bash
python3 -m pip install -r python/requirements.txt

python3 python/profiler.py samples/ecommerce_orders.csv
python3 python/profiler.py samples/messy_crm_contacts.tsv
python3 python/profiler.py samples/financial_ledger.parquet --out reports/
python3 python/profiler.py samples/financial_ledger.csv --compare samples/financial_ledger_q4_extract.csv
python3 python/profiler.py samples/ecommerce_orders.jsonl --format json
```

`--out` writes `*_audit.md`, `*_audit.html`, `*_audit.json`, `*_audit.sql`, `*_clean.py` and `*_clean.csv`.

SQL audit templates (null audit, distinct counts, duplicates, deduplication CTE, IQR and Z-score outliers) are in `sql/audit_templates.sql`:

```bash
sqlite3 audit.db ".mode csv" ".import --skip 1 samples/ecommerce_orders.csv ecommerce_orders" < /dev/null
sqlite3 audit.db < sql/audit_templates.sql
```

## Web workbench development

```bash
npm run build     # compile web/src/*.ts to web/js/*.js
npm start         # serve web/ on http://localhost:8080
npm test          # TypeScript engine tests and Python CLI tests
```

Regenerate the sample datasets with `python3 samples/generate_samples.py`.

## Layout

```
web/        TypeScript sources (src/), compiled JavaScript (js/), HTML, CSS, vendored Parquet reader, sample data
python/     command-line profiler with full Parquet support
sql/        reusable SQL audit templates
samples/    sample datasets and the generator script
tests/      engine tests (Node.js) and CLI tests (Python)
```

## Third-party software

hyparquet, hyparquet-compressors, fzstd and hysnappy are MIT licensed; their license texts are in `web/vendor/*/LICENSE`.

## License

MIT. Copyright (c) 2026 ClayFolks.
