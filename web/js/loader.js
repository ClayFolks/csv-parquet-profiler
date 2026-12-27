// Made by Farbod Yekta.
// File loading for CSV, TSV, JSON, JSON Lines and Parquet (via the vendored hyparquet reader).
import { parseDelimited, parseJsonRecords } from "./profiler.js";
export const FREE_FILE_LIMIT_BYTES = 2 * 1024 * 1024;
export const FREE_ROW_LIMIT = 5000;
export function formatFromName(name) {
    const n = name.toLowerCase();
    if (n.endsWith(".csv"))
        return "csv";
    if (n.endsWith(".tsv") || n.endsWith(".tab"))
        return "tsv";
    if (n.endsWith(".jsonl") || n.endsWith(".ndjson"))
        return "jsonl";
    if (n.endsWith(".json"))
        return "json";
    if (n.endsWith(".parquet") || n.endsWith(".pq") || n.endsWith(".parq"))
        return "parquet";
    return null;
}
function cellOf(v) {
    if (v === null || v === undefined)
        return null;
    if (v instanceof Date)
        return v.toISOString().replace("T", " ").replace(/\.000Z$/, "").replace(/Z$/, "");
    if (typeof v === "bigint")
        return v.toString();
    if (v instanceof Uint8Array)
        return `<binary ${v.byteLength} bytes>`;
    if (typeof v === "object") {
        try {
            return JSON.stringify(v, (_k, x) => (typeof x === "bigint" ? x.toString() : x));
        }
        catch {
            return String(v);
        }
    }
    return String(v);
}
function logicalName(el) {
    if (!el)
        return "";
    if (el.logical_type) {
        const lt = el.logical_type;
        const k = Object.keys(lt).find((x) => lt[x] !== undefined && x !== "");
        return k ? k.replace(/Type$/, "").toUpperCase() : "";
    }
    return el.converted_type ? String(el.converted_type) : "";
}
export async function readParquet(buffer, name) {
    const hp = await import(new URL("../vendor/hyparquet/index.js", import.meta.url).href);
    const hc = await import(new URL("../vendor/compressors/index.js", import.meta.url).href);
    const file = {
        byteLength: buffer.byteLength,
        slice: (start, end) => buffer.slice(start, end),
    };
    const meta = await hp.parquetMetadataAsync(file);
    const objs = await hp.parquetReadObjects({ file, compressors: hc.compressors });
    const schemaEls = meta.schema.slice(1).filter((e) => !e.num_children);
    const columns = [];
    for (const e of schemaEls)
        columns.push(e.name);
    // include any keys present in rows but not in flat schema (nested paths)
    const seen = new Set(columns);
    for (const o of objs)
        for (const k of Object.keys(o))
            if (!seen.has(k)) {
                seen.add(k);
                columns.push(k);
            }
    const rows = objs.map((o) => columns.map((c) => cellOf(o[c])));
    const codecs = new Set();
    let compressed = 0, uncompressed = 0;
    const colCodecs = new Map();
    for (const rg of meta.row_groups) {
        for (const cc of rg.columns) {
            const m = cc.meta_data;
            if (!m)
                continue;
            codecs.add(String(m.codec));
            compressed += Number(m.total_compressed_size || 0);
            uncompressed += Number(m.total_uncompressed_size || 0);
            const cn = m.path_in_schema.join(".");
            if (!colCodecs.has(cn))
                colCodecs.set(cn, new Set());
            colCodecs.get(cn).add(String(m.codec));
        }
    }
    const summary = {
        createdBy: meta.created_by || "unknown",
        version: Number(meta.version),
        numRows: Number(meta.num_rows),
        rowGroups: meta.row_groups.length,
        compressedBytes: compressed,
        uncompressedBytes: uncompressed,
        codecs: [...codecs],
        columns: schemaEls.map((e) => ({
            name: e.name,
            physical: String(e.type || "GROUP"),
            logical: logicalName(e),
            nullable: e.repetition_type !== "REQUIRED",
            codecs: [...(colCodecs.get(e.name) || [])],
        })),
        keyValue: (meta.key_value_metadata || []).map((kv) => ({ key: String(kv.key), value: String(kv.value ?? "").slice(0, 200) })),
    };
    return { name, format: "parquet", columns, rows, bytes: buffer.byteLength, notes: [], parquet: summary };
}
export async function loadBuffer(buffer, name) {
    const fmt = formatFromName(name) || sniff(buffer);
    if (fmt === "parquet")
        return readParquet(buffer, name);
    const text = new TextDecoder("utf-8").decode(buffer);
    if (fmt === "jsonl" || fmt === "json") {
        const r = parseJsonRecords(text);
        return { name, format: r.format, columns: r.header, rows: r.rows, bytes: buffer.byteLength, notes: r.notes };
    }
    const r = parseDelimited(text, fmt === "tsv" ? "\t" : undefined);
    const notes = [];
    if (r.delimiter !== "," && r.delimiter !== "\t")
        notes.push(`Detected "${r.delimiter}" as the field delimiter.`);
    return { name, format: r.delimiter === "\t" ? "tsv" : "csv", columns: r.header, rows: r.rows, bytes: buffer.byteLength, delimiter: r.delimiter, notes };
}
function sniff(buffer) {
    const head = new Uint8Array(buffer.slice(0, 4));
    if (head[0] === 0x50 && head[1] === 0x41 && head[2] === 0x52 && head[3] === 0x31)
        return "parquet";
    const t = new TextDecoder().decode(buffer.slice(0, 2048)).trim();
    if (t.startsWith("{"))
        return "jsonl";
    if (t.startsWith("["))
        return "json";
    return "csv";
}
