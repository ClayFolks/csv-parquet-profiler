// Made by Farbod Yekta.
// SQL / Python cleaning snippets and audit report exporters.
import { Dataset, ProfileResult, DriftResult, InferredType } from "./profiler.js";

export function sqlIdent(name: string): string {
  const s = name.trim().toLowerCase().replace(/[^a-z0-9_]+/g, "_").replace(/^_+|_+$/g, "");
  const safe = /^[a-z_]/.test(s) ? s : `c_${s}`;
  return safe || "col";
}

export function tableName(ds: string): string {
  return sqlIdent(ds.replace(/\.[a-z0-9]+$/i, "")) || "dataset";
}

const SQL_TYPES: Record<InferredType, string> = {
  integer: "BIGINT", decimal: "NUMERIC(18, 4)", boolean: "BOOLEAN", date: "DATE", datetime: "TIMESTAMP", text: "TEXT", empty: "TEXT",
};
const PG_CAST: Record<InferredType, string> = SQL_TYPES;

export function createTableSql(ds: Dataset, p: ProfileResult): string {
  const t = tableName(ds.name);
  const used = new Set<string>();
  const lines = p.columns.map((c) => {
    let id = sqlIdent(c.name);
    while (used.has(id)) id += "_2";
    used.add(id);
    const nn = c.missing === 0 ? " NOT NULL" : "";
    const uq = c.unique && c.missing === 0 && /_id$|^id$/i.test(id) ? " UNIQUE" : "";
    return `    ${id.padEnd(24)} ${SQL_TYPES[c.type]}${nn}${uq}${c.name !== id ? `  -- source column "${c.name.replace(/"/g, "'")}"` : ""}`;
  });
  return [
    `-- Staging table for ${ds.name} (${p.dataset.rows.toLocaleString("en-US")} rows, ${p.dataset.columns} columns)`,
    `-- Types are inferred from the profiled values. Load the raw file as TEXT first if the source contains markers such as 'N/A'.`,
    `CREATE TABLE ${t} (`,
    lines.join(",\n"),
    ");",
  ].join("\n");
}

export function nullAuditSql(ds: Dataset, p: ProfileResult): string {
  const t = tableName(ds.name);
  const parts = p.columns.map((c) => {
    const id = sqlIdent(c.name);
    return `    SUM(CASE WHEN ${id} IS NULL OR TRIM(CAST(${id} AS TEXT)) = '' OR UPPER(TRIM(CAST(${id} AS TEXT))) IN ('NULL', 'NA', 'N/A', 'NAN', 'NONE') THEN 1 ELSE 0 END) AS ${id}_missing`;
  });
  const pct = p.columns.map((c) => {
    const id = sqlIdent(c.name);
    return `    ROUND(100.0 * ${id}_missing / NULLIF(total_rows, 0), 2) AS ${id}_missing_pct`;
  });
  return [
    `-- Null / missing-value audit for ${t}`,
    "WITH audit AS (",
    "    SELECT",
    "        COUNT(*) AS total_rows,",
    parts.join(",\n"),
    `    FROM ${t}`,
    ")",
    "SELECT",
    "    total_rows,",
    pct.join(",\n"),
    "FROM audit;",
    "",
    "-- Long format: one row per column, sorted by missing rate",
    ...p.columns.map((c, i) => {
      const id = sqlIdent(c.name);
      return `${i ? "UNION ALL\n" : ""}SELECT '${id}' AS column_name, COUNT(*) - COUNT(NULLIF(TRIM(CAST(${id} AS TEXT)), '')) AS missing_count FROM ${t}`;
    }),
    "ORDER BY missing_count DESC;",
  ].join("\n");
}

export function dedupSql(ds: Dataset, p: ProfileResult): string {
  const t = tableName(ds.name);
  const cols = p.columns.map((c) => sqlIdent(c.name));
  const key = p.columns.find((c) => c.unique && /id$/i.test(sqlIdent(c.name)));
  const order = key ? sqlIdent(key.name) : cols[0];
  return [
    `-- Remove exact duplicate rows from ${t} (${p.duplicates.duplicateRows} duplicate rows found in ${p.duplicates.duplicateGroups} groups)`,
    "WITH ranked AS (",
    "    SELECT",
    "        t.*,",
    `        ROW_NUMBER() OVER (PARTITION BY ${cols.join(", ")} ORDER BY ${order}) AS rn`,
    `    FROM ${t} AS t`,
    ")",
    `SELECT ${cols.join(", ")}`,
    "FROM ranked",
    "WHERE rn = 1;",
    "",
    "-- Duplicate groups with their copy counts",
    `SELECT ${cols.join(", ")}, COUNT(*) AS copies`,
    `FROM ${t}`,
    `GROUP BY ${cols.join(", ")}`,
    "HAVING COUNT(*) > 1",
    "ORDER BY copies DESC;",
    "",
    "-- Materialise the deduplicated result",
    `-- CREATE TABLE ${t}_dedup AS SELECT * FROM ranked WHERE rn = 1;`,
  ].join("\n");
}

export function outlierSql(ds: Dataset, p: ProfileResult): string {
  const t = tableName(ds.name);
  const nums = p.columns.filter((c) => (c.type === "integer" || c.type === "decimal") && c.iqrBounds);
  if (!nums.length) return "-- No numeric columns were detected, so there are no outlier checks.";
  return nums.map((c) => {
    const id = sqlIdent(c.name);
    const [lo, hi] = c.iqrBounds!;
    return [
      `-- ${c.name}: IQR bounds [${lo}, ${hi}], ${c.outliersIqr} outlier(s) in the profiled sample; mean ${c.mean}, stddev ${c.stddev}`,
      `SELECT *, CASE WHEN ${id} < ${lo} OR ${id} > ${hi} THEN 'IQR outlier' END AS iqr_flag,`,
      `       ROUND((${id} - ${c.mean}) / NULLIF(${c.stddev}, 0), 3) AS z_score`,
      `FROM ${t}`,
      `WHERE ${id} < ${lo} OR ${id} > ${hi} OR ABS((${id} - ${c.mean}) / NULLIF(${c.stddev}, 0)) > 3;`,
    ].join("\n");
  }).join("\n\n");
}

export function pythonCleaning(ds: Dataset, p: ProfileResult): string {
  const t = tableName(ds.name);
  const reader = ds.format === "parquet" ? `df = pd.read_parquet("${ds.name}")`
    : ds.format === "jsonl" ? `df = pd.read_json("${ds.name}", lines=True)`
    : ds.format === "json" ? `df = pd.read_json("${ds.name}")`
    : ds.format === "tsv" ? `df = pd.read_csv("${ds.name}", sep="\\t", dtype=str, keep_default_na=False)`
    : `df = pd.read_csv("${ds.name}", dtype=str, keep_default_na=False)`;
  const numeric = p.columns.filter((c) => c.type === "integer" || c.type === "decimal").map((c) => c.name);
  const dates = p.columns.filter((c) => c.type === "date" || c.type === "datetime").map((c) => c.name);
  const emails = p.columns.filter((c) => /e-?mail/i.test(c.name)).map((c) => c.name);
  const highMissing = p.columns.filter((c) => c.missingPct >= 50).map((c) => c.name);
  const lines = [
    "# Cleaning script generated by CSV & Parquet Data Profiler",
    `# Source: ${ds.name} (${p.dataset.rows} rows, ${p.dataset.columns} columns)`,
    "import pandas as pd",
    "import numpy as np",
    "",
    reader,
    "print(f\"loaded {len(df):,} rows x {df.shape[1]} columns\")",
    "",
    "# 1. Trim whitespace in text columns and normalise missing-value markers",
    "MISSING = [\"\", \" \", \"null\", \"NULL\", \"NA\", \"N/A\", \"n/a\", \"NaN\", \"nan\", \"none\", \"None\", \"nil\"]",
    "for col in df.select_dtypes(include=[\"object\", \"string\"]).columns:",
    "    df[col] = df[col].astype(\"string\").str.strip()",
    "df = df.replace(MISSING, pd.NA)",
    "",
  ];
  if (numeric.length) {
    lines.push(
      "# 2. Convert numeric columns (currency symbols, thousands separators and % are removed)",
      `numeric_cols = ${JSON.stringify(numeric)}`,
      "for col in numeric_cols:",
      "    cleaned = df[col].astype(\"string\").str.replace(r\"[$€£,%\\s]\", \"\", regex=True)",
      "    df[col] = pd.to_numeric(cleaned, errors=\"coerce\")",
      "",
    );
  }
  if (dates.length) {
    lines.push(
      "# 3. Parse date columns (mixed formats are coerced; unparseable values become NaT)",
      `date_cols = ${JSON.stringify(dates)}`,
      "for col in date_cols:",
      "    df[col] = pd.to_datetime(df[col], errors=\"coerce\", format=\"mixed\")",
      "",
    );
  }
  if (emails.length) {
    lines.push(
      "# 4. Normalise email addresses and flag invalid ones",
      `for col in ${JSON.stringify(emails)}:`,
      "    df[col] = df[col].str.lower()",
      "    invalid = df[col].notna() & ~df[col].str.match(r\"^[^\\s@]+@[^\\s@]+\\.[^\\s@]+$\")",
      "    print(f\"{col}: {int(invalid.sum())} invalid addresses\")",
      "",
    );
  }
  lines.push(
    "# 5. Drop exact duplicate rows",
    "before = len(df)",
    "df = df.drop_duplicates()",
    "print(f\"removed {before - len(df):,} duplicate rows\")",
    "",
  );
  if (highMissing.length) {
    lines.push(
      "# 6. Columns that are at least 50% missing (review before dropping)",
      `sparse_cols = ${JSON.stringify(highMissing)}`,
      "print(df[sparse_cols].isna().mean().round(3))",
      "",
    );
  }
  const outliers = p.columns.filter((c) => (c.outliersIqr || 0) > 0 && c.iqrBounds);
  if (outliers.length) {
    lines.push("# 7. Flag IQR outliers in numeric columns");
    for (const c of outliers) {
      const [lo, hi] = c.iqrBounds!;
      const id = sqlIdent(c.name);
      lines.push(`df["${id}_outlier"] = df[${JSON.stringify(c.name)}].lt(${lo}) | df[${JSON.stringify(c.name)}].gt(${hi})`);
    }
    lines.push("");
  }
  lines.push(
    "# 8. Save the cleaned dataset",
    `df.to_csv("${t}_clean.csv", index=False)`,
    "print(df.describe(include=\"all\").T)",
  );
  return lines.join("\n") + "\n";
}

// ------------------------------------------------------------------ reports

function fmt(v: unknown): string {
  if (v === undefined || v === null || (typeof v === "number" && !Number.isFinite(v))) return "";
  if (typeof v === "number") return Number.isInteger(v) ? v.toLocaleString("en-US") : v.toLocaleString("en-US", { maximumFractionDigits: 4 });
  return String(v);
}

export function reportJson(ds: Dataset, p: ProfileResult, drift?: DriftResult | null): string {
  return JSON.stringify({
    generator: "ClayFolks CSV & Parquet Data Profiler",
    dataset: p.dataset,
    parquet: ds.parquet || undefined,
    columns: p.columns,
    duplicates: p.duplicates,
    schemaDrift: drift || undefined,
    notes: p.notes,
  }, null, 2);
}

export function reportMarkdown(ds: Dataset, p: ProfileResult, drift?: DriftResult | null): string {
  const d = p.dataset;
  const out: string[] = [];
  out.push(`# Data Quality Audit: ${d.name}`, "");
  out.push(`Generated by ClayFolks CSV & Parquet Data Profiler on ${d.profiledAt.slice(0, 19).replace("T", " ")} UTC.`, "");
  out.push("## Summary", "");
  out.push("| Metric | Value |", "| --- | ---: |");
  out.push(`| Format | ${d.format.toUpperCase()} |`);
  out.push(`| Rows | ${fmt(d.rows)} |`);
  out.push(`| Columns | ${d.columns} |`);
  out.push(`| Missing cells | ${fmt(d.missingCells)} (${d.missingPct}%) |`);
  out.push(`| Duplicate rows | ${fmt(d.duplicateRows)} (${d.duplicatePct}%) |`);
  out.push(`| Columns with issues | ${d.columnsWithIssues} |`);
  out.push(`| Quality score | ${d.qualityScore} / 100 (${d.qualityGrade}) |`, "");
  if (ds.parquet) {
    const q = ds.parquet;
    out.push("## Parquet metadata", "");
    out.push(`- Created by: ${q.createdBy}`);
    out.push(`- Format version: ${q.version}`);
    out.push(`- Row groups: ${q.rowGroups}`);
    out.push(`- Compression: ${q.codecs.join(", ")}`);
    out.push(`- Size: ${fmt(q.compressedBytes)} bytes compressed / ${fmt(q.uncompressedBytes)} bytes uncompressed`, "");
    out.push("| Column | Physical type | Logical type | Nullable | Codecs |", "| --- | --- | --- | --- | --- |");
    for (const c of q.columns) out.push(`| ${c.name} | ${c.physical} | ${c.logical || "-"} | ${c.nullable ? "yes" : "no"} | ${c.codecs.join(", ")} |`);
    out.push("");
  }
  out.push("## Column profile", "");
  out.push("| Column | Type | Missing | Missing % | Distinct | Min | Max | Mean | Median | Std dev | IQR outliers | Z-score outliers | Issues |");
  out.push("| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | --- |");
  for (const c of p.columns) {
    out.push(`| ${c.name} | ${c.type} | ${fmt(c.missing)} | ${c.missingPct} | ${fmt(c.distinct)} | ${fmt(c.min)} | ${fmt(c.max)} | ${fmt(c.mean)} | ${fmt(c.median)} | ${fmt(c.stddev)} | ${fmt(c.outliersIqr)} | ${fmt(c.outliersZ)} | ${c.issues.join("; ").replace(/\|/g, "/")} |`);
  }
  out.push("", "## Duplicate rows", "");
  out.push(`${fmt(p.duplicates.duplicateRows)} duplicate rows in ${fmt(p.duplicates.duplicateGroups)} groups.`, "");
  for (const e of p.duplicates.examples.slice(0, 5)) out.push(`- Row ${e.row}: ${e.copies} copies: ${e.preview}`);
  if (drift) {
    out.push("", `## Schema drift: ${drift.baseName} vs ${drift.newName}`, "");
    const s = drift.summary;
    out.push(`Added ${s.added}, removed ${s.removed}, type changed ${s.typeChanged}, otherwise changed ${s.changed - s.typeChanged >= 0 ? s.changed : s.changed}, unchanged ${s.unchanged}.`, "");
    out.push("| Column | Status | Baseline type | Compared type | Changes |", "| --- | --- | --- | --- | --- |");
    for (const r of drift.rows) out.push(`| ${r.column} | ${r.status} | ${r.baseType || "-"} | ${r.newType || "-"} | ${r.changes.join("; ")} |`);
  }
  out.push("", "## Recommended cleaning SQL", "", "```sql", createTableSql(ds, p), "", nullAuditSql(ds, p), "", dedupSql(ds, p), "```", "");
  out.push("Copyright (c) 2026 ClayFolks.", "");
  return out.join("\n");
}

function h(s: unknown): string {
  return String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c] as string));
}

export function reportHtml(ds: Dataset, p: ProfileResult, drift?: DriftResult | null): string {
  const d = p.dataset;
  const kpi = (label: string, value: string) => `<div class="kpi"><span>${h(label)}</span><strong>${h(value)}</strong></div>`;
  const colRows = p.columns.map((c) => `<tr><td class="name">${h(c.name)}</td><td><span class="type t-${c.type}">${c.type}</span></td><td class="num">${fmt(c.missing)}</td><td class="num">${c.missingPct}%</td><td class="num">${fmt(c.distinct)}</td><td class="num">${h(fmt(c.min))}</td><td class="num">${h(fmt(c.max))}</td><td class="num">${fmt(c.mean)}</td><td class="num">${fmt(c.median)}</td><td class="num">${fmt(c.stddev)}</td><td class="num">${fmt(c.outliersIqr)}</td><td class="num">${fmt(c.outliersZ)}</td><td class="issues">${h(c.issues.join("; "))}</td></tr>`).join("\n");
  const pq = ds.parquet ? `<h2>Parquet metadata</h2><p>Created by ${h(ds.parquet.createdBy)} · version ${ds.parquet.version} · ${ds.parquet.rowGroups} row group(s) · compression ${h(ds.parquet.codecs.join(", "))} · ${fmt(ds.parquet.compressedBytes)} bytes compressed / ${fmt(ds.parquet.uncompressedBytes)} bytes uncompressed</p>
  <table><thead><tr><th>Column</th><th>Physical type</th><th>Logical type</th><th>Nullable</th><th>Codecs</th></tr></thead><tbody>${ds.parquet.columns.map((c) => `<tr><td class="name">${h(c.name)}</td><td>${h(c.physical)}</td><td>${h(c.logical || "-")}</td><td>${c.nullable ? "yes" : "no"}</td><td>${h(c.codecs.join(", "))}</td></tr>`).join("")}</tbody></table>` : "";
  const dr = drift ? `<h2>Schema drift: ${h(drift.baseName)} vs ${h(drift.newName)}</h2><p>Added ${drift.summary.added} · removed ${drift.summary.removed} · type changed ${drift.summary.typeChanged} · changed ${drift.summary.changed} · unchanged ${drift.summary.unchanged}</p>
  <table><thead><tr><th>Column</th><th>Status</th><th>Baseline type</th><th>Compared type</th><th>Changes</th></tr></thead><tbody>${drift.rows.map((r) => `<tr><td class="name">${h(r.column)}</td><td><span class="st st-${r.status}">${r.status}</span></td><td>${r.baseType || "-"}</td><td>${r.newType || "-"}</td><td>${h(r.changes.join("; "))}</td></tr>`).join("")}</tbody></table>` : "";
  return `<!DOCTYPE html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Data Quality Audit: ${h(d.name)}</title>
<style>
body{font:14px/1.5 Inter,system-ui,-apple-system,Segoe UI,Roboto,sans-serif;color:#1b2330;margin:0;background:#f4f6f9}
main{max-width:1180px;margin:0 auto;padding:32px 28px;background:#fff;min-height:100vh}
header{border-bottom:2px solid #1f3b63;padding-bottom:14px;margin-bottom:20px}
.brand{font-weight:700;color:#1f3b63;letter-spacing:.02em}
h1{margin:6px 0 4px;font-size:26px}h2{margin-top:30px;font-size:18px;color:#1f3b63}
.muted{color:#5d6b7c}
.kpis{display:grid;grid-template-columns:repeat(auto-fit,minmax(150px,1fr));gap:10px;margin:16px 0}
.kpi{border:1px solid #d9e0e8;border-radius:8px;padding:10px 12px;background:#f8fafc}
.kpi span{display:block;font-size:12px;color:#5d6b7c;text-transform:uppercase;letter-spacing:.04em}
.kpi strong{font-size:20px}
table{border-collapse:collapse;width:100%;font-size:13px;margin-top:8px}
th,td{border-bottom:1px solid #e3e8ee;padding:6px 8px;text-align:left;vertical-align:top}
th{background:#eef2f7;font-size:12px;text-transform:uppercase;letter-spacing:.03em;color:#3b4a5c}
td.num{text-align:right;font-variant-numeric:tabular-nums}td.name{font-weight:600}
.type{font-size:11px;padding:2px 7px;border-radius:999px;background:#e6eefb;color:#1f4f99}
.issues{color:#8a4b08}
pre{background:#0f172a;color:#e2e8f0;padding:14px;border-radius:8px;overflow:auto;font-size:12.5px}
footer{margin-top:36px;color:#5d6b7c;font-size:12px;border-top:1px solid #e3e8ee;padding-top:10px}
</style></head><body><main>
<header><div class="brand">ClayFolks · CSV &amp; Parquet Data Profiler</div><h1>Data Quality Audit: ${h(d.name)}</h1>
<div class="muted">Generated ${h(d.profiledAt.slice(0, 19).replace("T", " "))} UTC · ${h(d.format.toUpperCase())}</div></header>
<div class="kpis">${kpi("Rows", fmt(d.rows))}${kpi("Columns", String(d.columns))}${kpi("Missing cells", `${d.missingPct}%`)}${kpi("Duplicate rows", `${fmt(d.duplicateRows)} (${d.duplicatePct}%)`)}${kpi("Columns with issues", String(d.columnsWithIssues))}${kpi("Quality score", `${d.qualityScore} / 100 (${d.qualityGrade})`)}</div>
${pq}
<h2>Column profile</h2>
<table><thead><tr><th>Column</th><th>Type</th><th>Missing</th><th>Missing %</th><th>Distinct</th><th>Min</th><th>Max</th><th>Mean</th><th>Median</th><th>Std dev</th><th>IQR outliers</th><th>Z outliers</th><th>Issues</th></tr></thead><tbody>
${colRows}
</tbody></table>
<h2>Duplicate rows</h2><p>${fmt(p.duplicates.duplicateRows)} duplicate rows in ${fmt(p.duplicates.duplicateGroups)} groups.</p>
${p.duplicates.examples.length ? `<ul>${p.duplicates.examples.slice(0, 5).map((e) => `<li>Row ${e.row}: ${e.copies} copies: ${h(e.preview)}</li>`).join("")}</ul>` : ""}
${dr}
<h2>Recommended cleaning SQL</h2><pre>${h(createTableSql(ds, p) + "\n\n" + nullAuditSql(ds, p) + "\n\n" + dedupSql(ds, p))}</pre>
<footer>Copyright (c) 2026 ClayFolks.</footer>
</main></body></html>`;
}
