// Made by Farbod Yekta.
// CSV & Parquet Data Profiler - parsing, type inference and statistical profiling engine.
// Pure TypeScript, no DOM dependencies, so the same engine runs in the browser and in Node tests.

export type Cell = string | null;
export type InferredType = "integer" | "decimal" | "boolean" | "date" | "datetime" | "text" | "empty";

export interface Dataset {
  name: string;
  format: "csv" | "tsv" | "jsonl" | "json" | "parquet";
  columns: string[];
  rows: Cell[][];
  bytes: number;
  delimiter?: string;
  notes: string[];
  parquet?: ParquetSummary;
}

export interface ParquetSummary {
  createdBy: string;
  version: number;
  numRows: number;
  rowGroups: number;
  compressedBytes: number;
  uncompressedBytes: number;
  codecs: string[];
  columns: { name: string; physical: string; logical: string; nullable: boolean; codecs: string[] }[];
  keyValue: { key: string; value: string }[];
}

export const MISSING_TOKENS = new Set(["", "null", "na", "n/a", "nan", "none", "nil", "<na>", "#n/a", "undefined"]);

export function isMissing(v: Cell): boolean {
  if (v === null || v === undefined) return true;
  return MISSING_TOKENS.has(v.trim().toLowerCase());
}

// ------------------------------------------------------------------ delimited text

export function detectDelimiter(text: string): string {
  const sample = text.slice(0, 64 * 1024).split(/\r?\n/).filter((l) => l.trim() !== "").slice(0, 20);
  const candidates = [",", "\t", ";", "|"];
  let best = ",";
  let bestScore = -1;
  for (const d of candidates) {
    const counts = sample.map((line) => splitLine(line, d).length);
    if (!counts.length) continue;
    const first = counts[0];
    if (first < 2) continue;
    const consistent = counts.filter((c) => c === first).length / counts.length;
    const score = consistent * 100 + Math.min(first, 50);
    if (score > bestScore) { bestScore = score; best = d; }
  }
  return best;
}

function splitLine(line: string, d: string): string[] {
  const out: string[] = [];
  let cur = "";
  let q = false;
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (c === '"') { if (q && line[i + 1] === '"') { cur += '"'; i++; } else q = !q; }
    else if (c === d && !q) { out.push(cur); cur = ""; }
    else cur += c;
  }
  out.push(cur);
  return out;
}

/** RFC 4180 style parser: quoted fields, escaped quotes, embedded delimiters and newlines. */
export function parseDelimited(text: string, delimiter?: string): { header: string[]; rows: string[][]; delimiter: string } {
  if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
  const d = delimiter || detectDelimiter(text);
  const records: string[][] = [];
  let row: string[] = [];
  let field = "";
  let inQuotes = false;
  let i = 0;
  const n = text.length;
  while (i < n) {
    const c = text[i];
    if (inQuotes) {
      if (c === '"') {
        if (text[i + 1] === '"') { field += '"'; i += 2; continue; }
        inQuotes = false; i++; continue;
      }
      field += c; i++; continue;
    }
    if (c === '"' && field === "") { inQuotes = true; i++; continue; }
    if (c === d) { row.push(field); field = ""; i++; continue; }
    if (c === "\r") { i++; continue; }
    if (c === "\n") { row.push(field); records.push(row); row = []; field = ""; i++; continue; }
    field += c; i++;
  }
  if (field !== "" || row.length) { row.push(field); records.push(row); }
  const nonEmpty = records.filter((r) => !(r.length === 1 && r[0].trim() === ""));
  if (!nonEmpty.length) return { header: [], rows: [], delimiter: d };
  const header = uniqueNames(nonEmpty[0].map((h) => h.trim()));
  const rows = nonEmpty.slice(1).map((r) => {
    const out = r.slice(0, header.length);
    while (out.length < header.length) out.push("");
    return out;
  });
  return { header, rows, delimiter: d };
}

export function uniqueNames(names: string[]): string[] {
  const seen = new Map<string, number>();
  return names.map((raw, i) => {
    let name = raw === "" ? `column_${i + 1}` : raw;
    const base = name;
    let k = seen.get(base) || 0;
    while (seen.has(name)) { k++; name = `${base}_${k}`; }
    seen.set(base, k);
    seen.set(name, 0);
    return name;
  });
}

// ------------------------------------------------------------------ JSON / JSON Lines

function cellFromJson(v: unknown): Cell {
  if (v === null || v === undefined) return null;
  if (typeof v === "object") return JSON.stringify(v);
  return String(v);
}

function flatten(obj: Record<string, unknown>, prefix = "", out: Record<string, unknown> = {}): Record<string, unknown> {
  for (const [k, v] of Object.entries(obj)) {
    const key = prefix ? `${prefix}.${k}` : k;
    if (v && typeof v === "object" && !Array.isArray(v)) flatten(v as Record<string, unknown>, key, out);
    else out[key] = v;
  }
  return out;
}

export function parseJsonRecords(text: string): { header: string[]; rows: Cell[][]; format: "jsonl" | "json"; notes: string[] } {
  if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
  const notes: string[] = [];
  let records: unknown[] = [];
  let format: "jsonl" | "json" = "jsonl";
  const trimmed = text.trim();
  if (trimmed.startsWith("[")) {
    const arr = JSON.parse(trimmed);
    if (!Array.isArray(arr)) throw new Error("JSON file is not an array of records.");
    records = arr; format = "json";
  } else {
    const lines = trimmed.split(/\r?\n/);
    let bad = 0;
    for (const line of lines) {
      if (!line.trim()) continue;
      try { records.push(JSON.parse(line)); } catch { bad++; }
    }
    if (bad) notes.push(`${bad} line${bad === 1 ? "" : "s"} could not be parsed as JSON and ${bad === 1 ? "was" : "were"} skipped.`);
  }
  const objs = records.map((r) => (r && typeof r === "object" && !Array.isArray(r) ? flatten(r as Record<string, unknown>) : { value: r }));
  const cols: string[] = [];
  const seen = new Set<string>();
  for (const o of objs) for (const k of Object.keys(o)) if (!seen.has(k)) { seen.add(k); cols.push(k); }
  const rows = objs.map((o) => cols.map((c) => (c in o ? cellFromJson(o[c]) : null)));
  return { header: cols, rows, format, notes };
}

// ------------------------------------------------------------------ type inference

const INT_RE = /^[+-]?\d{1,18}$/;
const DEC_RE = /^[+-]?(\$|€|£)?\s?(\d{1,3}(,\d{3})+|\d+)(\.\d+)?\s?%?$|^[+-]?\.\d+$|^[+-]?\d+(\.\d+)?[eE][+-]?\d+$/;
const BOOL_RE = /^(true|false|yes|no|y|n|t|f)$/i;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$|^\d{1,2}\/\d{1,2}\/\d{4}$|^\d{1,2}-[A-Za-z]{3}-\d{4}$/;
const DATETIME_RE = /^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:?\d{2})?$/;

export function parseNumber(v: string): number | null {
  let s = v.trim();
  if (!s) return null;
  let pct = false;
  if (s.endsWith("%")) { pct = true; s = s.slice(0, -1).trim(); }
  s = s.replace(/^([+-]?)\s*[$€£]\s?/, "$1").replace(/,/g, "");
  if (!/^[+-]?(\d+\.?\d*|\.\d+)([eE][+-]?\d+)?$/.test(s)) return null;
  const x = Number(s);
  if (!Number.isFinite(x)) return null;
  return pct ? x / 100 : x;
}

export function parseDate(v: string): number | null {
  const s = v.trim();
  let m = /^(\d{4})-(\d{2})-(\d{2})(?:[ T](\d{2}):(\d{2})(?::(\d{2}))?)?/.exec(s);
  if (m) return Date.UTC(+m[1], +m[2] - 1, +m[3], +(m[4] || 0), +(m[5] || 0), +(m[6] || 0));
  m = /^(\d{1,2})\/(\d{1,2})\/(\d{4})$/.exec(s);
  if (m) return Date.UTC(+m[3], +m[1] - 1, +m[2]);
  m = /^(\d{1,2})-([A-Za-z]{3})-(\d{4})$/.exec(s);
  if (m) {
    const mon = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"].indexOf(m[2].toLowerCase());
    if (mon >= 0) return Date.UTC(+m[3], mon, +m[1]);
  }
  return null;
}

export function inferType(values: string[]): { type: InferredType; mixedFormats: boolean } {
  if (!values.length) return { type: "empty", mixedFormats: false };
  let ints = 0, decs = 0, bools = 0, dates = 0, dts = 0;
  const dateShapes = new Set<string>();
  for (const raw of values) {
    const v = raw.trim();
    if (INT_RE.test(v)) { ints++; decs++; }
    else if (DEC_RE.test(v) && parseNumber(v) !== null) decs++;
    if (BOOL_RE.test(v)) bools++;
    if (DATETIME_RE.test(v)) { dts++; dateShapes.add("iso-dt"); }
    else if (DATE_RE.test(v)) {
      dates++;
      dateShapes.add(v.includes("/") ? "slash" : /^\d{1,2}-[A-Za-z]/.test(v) ? "dmon" : "iso");
    }
  }
  const n = values.length;
  const thr = 0.95;
  if (ints / n >= thr) {
    // leading zeros (zip codes, ids) are identifiers, not numbers
    const leadingZero = values.some((v) => /^0\d+/.test(v.trim()));
    if (!leadingZero) return { type: "integer", mixedFormats: false };
    return { type: "text", mixedFormats: false }; // leading zeros: identifiers such as ZIP codes
  }
  if (decs / n >= thr) return { type: "decimal", mixedFormats: values.some((v) => /[$€£,%]/.test(v)) };
  if (bools / n >= thr) return { type: "boolean", mixedFormats: new Set(values.map((v) => v.trim().toLowerCase())).size > 2 };
  if ((dts + dates) / n >= thr) {
    if (dts / n >= thr) return { type: "datetime", mixedFormats: false };
    if (dates / n >= thr) return { type: "date", mixedFormats: dateShapes.size > 1 };
    return { type: "datetime", mixedFormats: true };
  }
  return { type: "text", mixedFormats: false };
}

// ------------------------------------------------------------------ statistics

export function quantile(sorted: number[], q: number): number {
  if (!sorted.length) return NaN;
  const pos = (sorted.length - 1) * q;
  const lo = Math.floor(pos), hi = Math.ceil(pos);
  return sorted[lo] + (sorted[hi] - sorted[lo]) * (pos - lo);
}

export interface Histogram { edges: number[]; counts: number[]; }

export function histogram(values: number[], bins = 16): Histogram | null {
  if (values.length < 2) return null;
  let min = Infinity, max = -Infinity;
  for (const v of values) { if (v < min) min = v; if (v > max) max = v; }
  if (min === max) return { edges: [min, max], counts: [values.length] };
  // trim extreme tails for readability when outliers stretch the range
  const sorted = [...values].sort((a, b) => a - b);
  const lo = quantile(sorted, 0.005), hi = quantile(sorted, 0.995);
  const start = hi - lo > 0 ? lo : min, end = hi - lo > 0 ? hi : max;
  const width = (end - start) / bins || 1;
  const counts = new Array(bins).fill(0);
  for (const v of values) {
    let b = Math.floor((v - start) / width);
    if (b < 0) b = 0;
    if (b >= bins) b = bins - 1;
    counts[b]++;
  }
  const edges = Array.from({ length: bins + 1 }, (_, i) => start + i * width);
  return { edges, counts };
}

export interface TopValue { value: string; count: number; pct: number; }

export interface ColumnProfile {
  name: string;
  index: number;
  type: InferredType;
  mixedFormats: boolean;
  count: number;
  missing: number;
  missingPct: number;
  blankStrings: number;
  distinct: number;
  distinctPct: number;
  unique: boolean;
  whitespaceIssues: number;
  caseVariants: number;
  min?: number | string;
  max?: number | string;
  mean?: number;
  median?: number;
  stddev?: number;
  q1?: number;
  q3?: number;
  iqr?: number;
  zeros?: number;
  negatives?: number;
  outliersIqr?: number;
  outliersZ?: number;
  iqrBounds?: [number, number];
  outlierExamples?: number[];
  minLength?: number;
  maxLength?: number;
  avgLength?: number;
  top: TopValue[];
  histogram: Histogram | null;
  issues: string[];
}

export interface DuplicateSummary {
  duplicateRows: number;
  duplicateGroups: number;
  duplicatePct: number;
  examples: { row: number; copies: number; preview: string }[];
}

export interface DatasetProfile {
  name: string;
  format: string;
  rows: number;
  columns: number;
  cells: number;
  missingCells: number;
  missingPct: number;
  duplicateRows: number;
  duplicatePct: number;
  memoryBytes: number;
  qualityScore: number;
  qualityGrade: string;
  columnsWithIssues: number;
  profiledAt: string;
}

export interface ProfileResult {
  dataset: DatasetProfile;
  columns: ColumnProfile[];
  duplicates: DuplicateSummary;
  notes: string[];
}

function round(x: number, d = 4): number {
  if (!Number.isFinite(x)) return x;
  const p = 10 ** d;
  return Math.round(x * p) / p;
}

export function profileColumn(name: string, index: number, raw: Cell[], totalRows: number): ColumnProfile {
  let missing = 0, blanks = 0, ws = 0;
  const present: string[] = [];
  const freq = new Map<string, number>();
  const lower = new Map<string, Set<string>>();
  for (const v of raw) {
    if (v !== null && v !== undefined && v.trim() === "" ) blanks++;
    if (isMissing(v)) { missing++; continue; }
    const s = v as string;
    if (s !== s.trim()) ws++;
    present.push(s);
    freq.set(s, (freq.get(s) || 0) + 1);
    const l = s.trim().toLowerCase();
    if (!lower.has(l)) lower.set(l, new Set());
    lower.get(l)!.add(s);
  }
  let caseVariants = 0;
  for (const set of lower.values()) if (set.size > 1) caseVariants += set.size - 1;
  const { type, mixedFormats } = inferType(present);
  const distinct = freq.size;
  const top = [...freq.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).slice(0, 8)
    .map(([value, count]) => ({ value, count, pct: round((count / Math.max(1, present.length)) * 100, 2) }));
  const p: ColumnProfile = {
    name, index, type, mixedFormats,
    count: present.length,
    missing,
    missingPct: round((missing / Math.max(1, totalRows)) * 100, 2),
    blankStrings: blanks,
    distinct,
    distinctPct: round((distinct / Math.max(1, present.length)) * 100, 2),
    unique: present.length > 0 && distinct === present.length,
    whitespaceIssues: ws,
    caseVariants,
    top,
    histogram: null,
    issues: [],
  };
  if (type === "integer" || type === "decimal") {
    const nums: number[] = [];
    for (const s of present) { const x = parseNumber(s); if (x !== null) nums.push(x); }
    if (nums.length) {
      const sorted = [...nums].sort((a, b) => a - b);
      const mean = nums.reduce((a, b) => a + b, 0) / nums.length;
      const variance = nums.length > 1 ? nums.reduce((a, b) => a + (b - mean) ** 2, 0) / (nums.length - 1) : 0;
      const sd = Math.sqrt(variance);
      const q1 = quantile(sorted, 0.25), q3 = quantile(sorted, 0.75), iqr = q3 - q1;
      const loB = q1 - 1.5 * iqr, hiB = q3 + 1.5 * iqr;
      const outIqr = iqr > 0 ? nums.filter((x) => x < loB || x > hiB) : [];
      const outZ = sd > 0 ? nums.filter((x) => Math.abs((x - mean) / sd) > 3) : [];
      Object.assign(p, {
        min: sorted[0], max: sorted[sorted.length - 1], mean: round(mean), median: round(quantile(sorted, 0.5)),
        stddev: round(sd), q1: round(q1), q3: round(q3), iqr: round(iqr),
        zeros: nums.filter((x) => x === 0).length, negatives: nums.filter((x) => x < 0).length,
        outliersIqr: outIqr.length, outliersZ: outZ.length, iqrBounds: [round(loB), round(hiB)],
        outlierExamples: [...new Set(outIqr)].sort((a, b) => Math.abs(b - mean) - Math.abs(a - mean)).slice(0, 5),
      });
      p.histogram = histogram(nums);
    }
  } else if (type === "date" || type === "datetime") {
    const ts = present.map(parseDate).filter((x): x is number => x !== null).sort((a, b) => a - b);
    if (ts.length) {
      const fmt = (t: number) => new Date(t).toISOString().slice(0, type === "date" ? 10 : 19).replace("T", " ");
      p.min = fmt(ts[0]); p.max = fmt(ts[ts.length - 1]);
      p.histogram = histogram(ts.map((t) => t / 86400000), 16);
    }
    const lens = present.map((s) => s.length);
    p.minLength = Math.min(...lens); p.maxLength = Math.max(...lens);
  } else if (present.length) {
    const lens = present.map((s) => s.length);
    p.minLength = Math.min(...lens); p.maxLength = Math.max(...lens);
    p.avgLength = round(lens.reduce((a, b) => a + b, 0) / lens.length, 2);
    const sortedLens = [...lens].sort((a, b) => a - b);
    p.min = sortedLens[0]; p.max = sortedLens[sortedLens.length - 1];
  }
  // issues
  if (p.missingPct >= 50) p.issues.push(`${p.missingPct}% missing`);
  else if (p.missingPct >= 5) p.issues.push(`${p.missingPct}% missing`);
  if (type === "empty") p.issues.push("column is entirely empty");
  if (mixedFormats) p.issues.push("mixed value formats");
  if (ws) p.issues.push(`${ws} value${ws === 1 ? "" : "s"} with leading/trailing whitespace`);
  if (caseVariants) p.issues.push(`${caseVariants} case/spacing variant${caseVariants === 1 ? "" : "s"}`);
  if (p.outliersIqr && p.count && p.outliersIqr / p.count > 0.001) p.issues.push(`${p.outliersIqr} IQR outlier${p.outliersIqr === 1 ? "" : "s"}`);
  if (p.negatives && /quantity|qty|count|age|price|amount|units/i.test(name)) p.issues.push(`${p.negatives} negative value${p.negatives === 1 ? "" : "s"}`);
  if (distinct === 1 && present.length > 1) p.issues.push("constant value");
  if (/e-?mail/i.test(name) && present.length) {
    const bad = present.filter((s) => !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(s.trim())).length;
    if (bad) p.issues.push(`${bad} invalid email${bad === 1 ? "" : "s"}`);
  }
  return p;
}

export function findDuplicates(ds: Dataset): DuplicateSummary {
  const counts = new Map<string, { first: number; n: number }>();
  ds.rows.forEach((r, i) => {
    const key = JSON.stringify(r.map((c) => (c === null ? null : c)));
    const e = counts.get(key);
    if (e) e.n++; else counts.set(key, { first: i, n: 1 });
  });
  let dupRows = 0, groups = 0;
  const examples: DuplicateSummary["examples"] = [];
  for (const [key, e] of counts) {
    if (e.n > 1) {
      groups++; dupRows += e.n - 1;
      if (examples.length < 10) {
        const vals = JSON.parse(key) as Cell[];
        examples.push({ row: e.first + 1, copies: e.n, preview: vals.slice(0, 6).map((v) => (v === null ? "NULL" : v)).join(" | ") });
      }
    }
  }
  examples.sort((a, b) => b.copies - a.copies);
  return { duplicateRows: dupRows, duplicateGroups: groups, duplicatePct: round((dupRows / Math.max(1, ds.rows.length)) * 100, 2), examples };
}

export function profileDataset(ds: Dataset): ProfileResult {
  const total = ds.rows.length;
  const columns = ds.columns.map((c, i) => profileColumn(c, i, ds.rows.map((r) => (i < r.length ? r[i] : null)), total));
  const duplicates = findDuplicates(ds);
  const cells = total * ds.columns.length;
  const missingCells = columns.reduce((a, c) => a + c.missing, 0);
  const missingPct = round((missingCells / Math.max(1, cells)) * 100, 2);
  const issueCols = columns.filter((c) => c.issues.length).length;
  // Heuristic quality score: penalise missing cells, duplicate rows and columns with issues.
  let score = 100 - Math.min(40, missingPct * 2) - Math.min(25, duplicates.duplicatePct * 3) - Math.min(25, (issueCols / Math.max(1, columns.length)) * 25);
  score = Math.max(0, Math.round(score));
  const grade = score >= 90 ? "A" : score >= 80 ? "B" : score >= 70 ? "C" : score >= 60 ? "D" : "F";
  return {
    dataset: {
      name: ds.name, format: ds.format, rows: total, columns: ds.columns.length, cells, missingCells, missingPct,
      duplicateRows: duplicates.duplicateRows, duplicatePct: duplicates.duplicatePct, memoryBytes: ds.bytes,
      qualityScore: score, qualityGrade: grade, columnsWithIssues: issueCols, profiledAt: new Date().toISOString(),
    },
    columns, duplicates, notes: ds.notes,
  };
}

// ------------------------------------------------------------------ schema drift

export interface DriftRow {
  column: string;
  status: "unchanged" | "changed" | "added" | "removed" | "renamed-position";
  baseType?: InferredType;
  newType?: InferredType;
  baseMissingPct?: number;
  newMissingPct?: number;
  baseDistinct?: number;
  newDistinct?: number;
  changes: string[];
}

export interface DriftResult {
  baseName: string;
  newName: string;
  rows: DriftRow[];
  summary: { added: number; removed: number; typeChanged: number; changed: number; unchanged: number; baseRows: number; newRows: number; orderChanged: boolean };
}

export function compareSchemas(base: ProfileResult, next: ProfileResult): DriftResult {
  const b = new Map(base.columns.map((c) => [c.name.toLowerCase(), c]));
  const n = new Map(next.columns.map((c) => [c.name.toLowerCase(), c]));
  const rows: DriftRow[] = [];
  let added = 0, removed = 0, typeChanged = 0, changed = 0, unchanged = 0;
  for (const c of base.columns) {
    const o = n.get(c.name.toLowerCase());
    if (!o) { removed++; rows.push({ column: c.name, status: "removed", baseType: c.type, baseMissingPct: c.missingPct, baseDistinct: c.distinct, changes: ["column removed"] }); continue; }
    const changes: string[] = [];
    if (c.type !== o.type) { changes.push(`type ${c.type} → ${o.type}`); typeChanged++; }
    if (Math.abs(c.missingPct - o.missingPct) >= 1) changes.push(`missing ${c.missingPct}% → ${o.missingPct}%`);
    if (c.distinct && Math.abs(o.distinct - c.distinct) / c.distinct >= 0.25) changes.push(`distinct ${c.distinct} → ${o.distinct}`);
    if (c.index !== o.index) changes.push(`position ${c.index + 1} → ${o.index + 1}`);
    if (c.name !== o.name) changes.push(`name case ${c.name} → ${o.name}`);
    if (changes.length) changed++; else unchanged++;
    rows.push({ column: c.name, status: changes.length ? "changed" : "unchanged", baseType: c.type, newType: o.type, baseMissingPct: c.missingPct, newMissingPct: o.missingPct, baseDistinct: c.distinct, newDistinct: o.distinct, changes });
  }
  for (const o of next.columns) {
    if (!b.has(o.name.toLowerCase())) { added++; rows.push({ column: o.name, status: "added", newType: o.type, newMissingPct: o.missingPct, newDistinct: o.distinct, changes: ["column added"] }); }
  }
  const commonBase = base.columns.filter((c) => n.has(c.name.toLowerCase())).map((c) => c.name.toLowerCase());
  const commonNext = next.columns.filter((c) => b.has(c.name.toLowerCase())).map((c) => c.name.toLowerCase());
  return {
    baseName: base.dataset.name, newName: next.dataset.name, rows,
    summary: { added, removed, typeChanged, changed, unchanged, baseRows: base.dataset.rows, newRows: next.dataset.rows, orderChanged: commonBase.join("|") !== commonNext.join("|") },
  };
}

// ------------------------------------------------------------------ cleaning

export interface CleanOptions { trim: boolean; normalizeMissing: boolean; dropDuplicates: boolean; lowercaseEmails: boolean; }

export function cleanDataset(ds: Dataset, opts: CleanOptions): { columns: string[]; rows: Cell[][]; removedDuplicates: number; trimmed: number; normalized: number } {
  let removedDuplicates = 0, trimmed = 0, normalized = 0;
  const seen = new Set<string>();
  const rows: Cell[][] = [];
  for (const r of ds.rows) {
    const out = ds.columns.map((col, i) => {
      let v = i < r.length ? r[i] : null;
      if (v === null) { if (opts.normalizeMissing) normalized++; return null; }
      if (opts.trim && v !== v.trim()) { v = v.trim(); trimmed++; }
      if (opts.normalizeMissing && MISSING_TOKENS.has(v.toLowerCase())) { normalized++; return null; }
      if (opts.lowercaseEmails && /e-?mail/i.test(col)) v = v.toLowerCase();
      return v;
    });
    if (opts.dropDuplicates) {
      const key = JSON.stringify(out);
      if (seen.has(key)) { removedDuplicates++; continue; }
      seen.add(key);
    }
    rows.push(out);
  }
  return { columns: ds.columns, rows, removedDuplicates, trimmed, normalized };
}

export function toCsv(columns: string[], rows: Cell[][]): string {
  const esc = (v: Cell) => {
    if (v === null || v === undefined) return "";
    return /[",\r\n]/.test(v) ? `"${v.replace(/"/g, '""')}"` : v;
  };
  return [columns.map((c) => esc(c)).join(","), ...rows.map((r) => r.map(esc).join(","))].join("\n") + "\n";
}
