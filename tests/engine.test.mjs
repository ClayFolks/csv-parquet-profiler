// Made by Farbod Yekta.
// Engine tests: node --test tests/
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseDelimited, parseJsonRecords, profileDataset, compareSchemas, cleanDataset, inferType } from "../web/js/profiler.js";
import { loadBuffer } from "../web/js/loader.js";
import { createTableSql, dedupSql, reportMarkdown, reportJson, pythonCleaning } from "../web/js/reports.js";
await import("../web/license-core.js");
const License = globalThis.ClayFolksLicense;
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const data = (f) => fs.readFileSync(path.join(root, "web", "data", f));
const buf = (b) => b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength);
test("CSV parser handles quotes, delimiters and newlines", () => {
    const r = parseDelimited('a,b,c\n1,"x, y","line1\nline2"\n2,"say ""hi""",z\n');
    assert.deepEqual(r.header, ["a", "b", "c"]);
    assert.equal(r.rows.length, 2);
    assert.equal(r.rows[0][1], "x, y");
    assert.equal(r.rows[0][2], "line1\nline2");
    assert.equal(r.rows[1][1], 'say "hi"');
});
test("type inference", () => {
    assert.equal(inferType(["1", "2", "3"]).type, "integer");
    assert.equal(inferType(["$1,200", "3.5", "7"]).type, "decimal");
    assert.equal(inferType(["0123", "0456"]).type, "text");
    assert.equal(inferType(["2026-01-01", "2026-02-03"]).type, "date");
    assert.equal(inferType(["yes", "no", "TRUE"]).type, "boolean");
});
test("e-commerce sample profile matches expected quality issues", async () => {
    const ds = await loadBuffer(buf(data("ecommerce_orders.csv")), "ecommerce_orders.csv");
    const p = profileDataset(ds);
    assert.equal(p.dataset.rows, 1214);
    assert.equal(p.dataset.columns, 14);
    assert.equal(p.duplicates.duplicateRows, 14);
    const by = Object.fromEntries(p.columns.map((c) => [c.name, c]));
    assert.equal(by.quantity.type, "integer");
    assert.equal(by.unit_price.type, "decimal");
    assert.equal(by.order_ts.type, "datetime");
    assert.equal(by.shipping_cost.missing, 38);
    assert.equal(by.country.missing, 23);
    assert.equal(by.quantity.negatives, 1);
    assert.ok((by.unit_price.outliersIqr || 0) > 0);
    assert.ok(by.payment_method.whitespaceIssues >= 9);
    const cleaned = cleanDataset(ds, { trim: true, normalizeMissing: true, dropDuplicates: true, lowercaseEmails: true });
    assert.equal(cleaned.removedDuplicates, 14);
    assert.match(createTableSql(ds, p), /CREATE TABLE ecommerce_orders/);
    assert.match(dedupSql(ds, p), /ROW_NUMBER\(\) OVER/);
    assert.match(reportMarkdown(ds, p), /Data Quality Audit/);
    JSON.parse(reportJson(ds, p));
    assert.match(pythonCleaning(ds, p), /drop_duplicates/);
});
test("TSV, JSON Lines and Parquet (snappy, zstd, gzip) load", async () => {
    const tsv = await loadBuffer(buf(data("messy_crm_contacts.tsv")), "messy_crm_contacts.tsv");
    assert.equal(tsv.format, "tsv");
    assert.equal(tsv.columns.length, 14);
    const rev = profileDataset(tsv).columns.find((c) => c.name === "annual_revenue");
    assert.equal(rev.type, "decimal");
    const jl = await loadBuffer(buf(data("ecommerce_orders.jsonl")), "ecommerce_orders.jsonl");
    assert.equal(jl.format, "jsonl");
    assert.equal(jl.rows.length, 1214);
    for (const f of ["ecommerce_orders.parquet", "financial_ledger.parquet", "messy_crm_contacts.parquet"]) {
        const pq = await loadBuffer(buf(data(f)), f);
        assert.equal(pq.format, "parquet", f);
        assert.ok(pq.rows.length > 900, f);
        assert.ok(pq.parquet && pq.parquet.codecs.length > 0, f);
    }
    const a = profileDataset(await loadBuffer(buf(data("ecommerce_orders.csv")), "ecommerce_orders.csv"));
    const b = profileDataset(await loadBuffer(buf(data("ecommerce_orders.parquet")), "ecommerce_orders.parquet"));
    assert.equal(a.dataset.rows, b.dataset.rows);
    assert.equal(a.duplicates.duplicateRows, b.duplicates.duplicateRows);
});
test("schema drift detects added, removed and type changes", async () => {
    const base = profileDataset(await loadBuffer(buf(data("financial_ledger.csv")), "financial_ledger.csv"));
    const next = profileDataset(await loadBuffer(buf(data("financial_ledger_q4_extract.csv")), "financial_ledger_q4_extract.csv"));
    const d = compareSchemas(base, next);
    assert.equal(d.summary.removed, 2);
    assert.equal(d.summary.added, 3);
    assert.ok(d.summary.typeChanged >= 1);
    assert.ok(d.rows.some((r) => r.column === "memo" && r.status === "added"));
    assert.ok(d.rows.some((r) => r.column === "fx_rate" && r.status === "removed"));
});
test("JSON array input", () => {
    const r = parseJsonRecords('[{"a":1,"b":{"c":"x"}},{"a":2}]');
    assert.deepEqual(r.header, ["a", "b.c"]);
    assert.equal(r.rows[1][1], null);
});
test("license keys: product key and all-access key validate, others do not", () => {
    const k = License.buildKey("CPP", "TESTKEY2".replace(/[IO01]/g, "X"));
    assert.equal(License.validate(k, "csv-parquet-profiler").ok, true);
    const all = License.buildKey("ALL", "TESTKEY2".replace(/[IO01]/g, "X"));
    assert.equal(License.validate(all, "CPP").scope, "all");
    const other = License.buildKey("SJS", "TESTKEY2".replace(/[IO01]/g, "X"));
    assert.equal(License.validate(other, "CPP").ok, false);
    assert.equal(License.validate(k.slice(0, -1) + (k.endsWith("A") ? "B" : "A"), "CPP").ok, false);
});
