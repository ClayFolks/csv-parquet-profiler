// Made by Farbod Yekta.
// CSV & Parquet Data Profiler - workbench UI controller.
import { profileDataset, compareSchemas, cleanDataset, toCsv, isMissing, } from "./profiler.js";
import { loadBuffer, FREE_FILE_LIMIT_BYTES, FREE_ROW_LIMIT } from "./loader.js";
import { createTableSql, nullAuditSql, dedupSql, outlierSql, pythonCleaning, reportJson, reportMarkdown, reportHtml, } from "./reports.js";
const SAMPLES = [
    { file: "ecommerce_orders.csv", label: "E-commerce orders", sub: "CSV · 1,214 rows · duplicates, missing shipping" },
    { file: "ecommerce_orders.parquet", label: "E-commerce orders", sub: "Parquet (Snappy) · schema metadata" },
    { file: "messy_crm_contacts.tsv", label: "Messy CRM contacts", sub: "TSV · mixed dates, invalid emails, duplicates" },
    { file: "ecommerce_orders.jsonl", label: "E-commerce orders", sub: "JSON Lines · null coupon codes" },
    { file: "financial_ledger.csv", label: "Financial ledger", sub: "CSV · baseline for schema drift" },
    { file: "financial_ledger_q4_extract.csv", label: "Ledger Q4 extract", sub: "CSV · drifted schema (added, removed, renamed)" },
    { file: "financial_ledger.parquet", label: "Financial ledger", sub: "Parquet (Zstandard)" },
];
const state = {
    loaded: [],
    activeId: "",
    view: "overview",
    selectedColumn: 0,
    driftBase: "",
    driftNext: "",
    script: "create",
    previewPage: 0,
    counter: 0,
};
let pro = null;
const isPro = () => Boolean(pro && pro.isUnlocked());
const needPro = (name) => (isPro() ? true : pro ? pro.requirePro(name) : false);
const $ = (sel) => document.querySelector(sel);
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const num = (v, d = 2) => {
    if (v === undefined || v === null || v === "")
        return "—";
    if (typeof v === "number") {
        if (!Number.isFinite(v))
            return "—";
        return Number.isInteger(v) ? v.toLocaleString("en-US") : v.toLocaleString("en-US", { maximumFractionDigits: d });
    }
    return String(v);
};
const bytes = (b) => (b < 1024 ? `${b} B` : b < 1048576 ? `${(b / 1024).toFixed(1)} KB` : `${(b / 1048576).toFixed(2)} MB`);
function defaultColumn(p) {
    const i = p.columns.findIndex((c) => c.type === "integer" || c.type === "decimal");
    return i >= 0 ? i : 0;
}
function active() { return state.loaded.find((l) => l.id === state.activeId); }
function status(msg, kind = "info") {
    const bar = $("#statusBar");
    if (!msg) {
        bar.hidden = true;
        return;
    }
    bar.hidden = false;
    bar.textContent = msg;
    bar.dataset.kind = kind;
}
// ------------------------------------------------------------------ loading
async function addDataset(ds, sample, truncated = false) {
    const t0 = performance.now();
    const profile = profileDataset(ds);
    const item = { id: `d${++state.counter}`, ds, profile, sample, truncated };
    state.loaded.push(item);
    state.activeId = item.id;
    state.selectedColumn = defaultColumn(profile);
    state.previewPage = 0;
    $("#stEngine").textContent = `Profiled in ${Math.max(1, Math.round(performance.now() - t0))} ms`;
    renderAll();
    return item;
}
async function loadSample(file) {
    try {
        status(`Loading ${file}…`);
        const res = await fetch(`data/${file}`);
        if (!res.ok)
            throw new Error(`Could not load ${file} (HTTP ${res.status}).`);
        const buf = await res.arrayBuffer();
        const existing = state.loaded.find((l) => l.sample && l.ds.name === file);
        if (existing) {
            state.activeId = existing.id;
            state.selectedColumn = defaultColumn(existing.profile);
            renderAll();
            status("");
            return;
        }
        const ds = await loadBuffer(buf, file);
        await addDataset(ds, true);
        status("");
    }
    catch (e) {
        status(e?.message || String(e), "error");
    }
}
async function loadFiles(files) {
    for (const f of Array.from(files)) {
        try {
            if (!isPro() && f.size > FREE_FILE_LIMIT_BYTES) {
                status(`${f.name} is ${bytes(f.size)}. The free preview accepts uploads up to 2 MB; Pro removes the file-size limit.`, "error");
                needPro("Unlimited file-size upload");
                continue;
            }
            status(`Profiling ${f.name}…`);
            const buf = await f.arrayBuffer();
            const ds = await loadBuffer(buf, f.name);
            if (!ds.columns.length)
                throw new Error(`${f.name}: no columns were found.`);
            let truncated = false;
            if (!isPro() && ds.rows.length > FREE_ROW_LIMIT) {
                ds.rows = ds.rows.slice(0, FREE_ROW_LIMIT);
                ds.notes.push(`Free preview: only the first ${FREE_ROW_LIMIT.toLocaleString("en-US")} rows were profiled. Unlock Pro to profile every row.`);
                truncated = true;
            }
            await addDataset(ds, false, truncated);
            status(`Profiled ${f.name}: ${ds.rows.length.toLocaleString("en-US")} rows × ${ds.columns.length} columns.${truncated ? " Free preview row limit applied." : ""}`, "ok");
        }
        catch (e) {
            status(`${f.name}: ${e?.message || e}`, "error");
        }
    }
}
// ------------------------------------------------------------------ rendering
function renderAll() {
    renderSidebar();
    const a = active();
    if (!a)
        return;
    const d = a.profile.dataset;
    $("#dsTitle").textContent = a.ds.name;
    $("#dsMeta").innerHTML = [
        `<span class="badge fmt">${esc(a.ds.format.toUpperCase())}</span>`,
        `<span>${num(d.rows)} rows</span>`,
        `<span>${d.columns} columns</span>`,
        `<span>${bytes(a.ds.bytes)}</span>`,
        a.sample ? `<span class="badge">Sample</span>` : `<span class="badge">Uploaded</span>`,
        a.truncated ? `<span class="badge warn">Truncated to free limit</span>` : "",
    ].join("");
    $("#stDataset").textContent = a.ds.name;
    $("#stRows").textContent = `${num(d.rows)} rows × ${d.columns} columns`;
    renderOverview(a);
    renderColumns(a);
    renderDuplicates(a);
    renderDrift();
    renderScripts(a);
    renderExport(a);
    renderPreview(a);
    applyGating();
}
function renderSidebar() {
    $("#sampleList").innerHTML = SAMPLES.map((s) => {
        const l = state.loaded.find((x) => x.sample && x.ds.name === s.file);
        const on = l && l.id === state.activeId;
        return `<button type="button" class="sample${on ? " active" : ""}" data-sample="${esc(s.file)}"><span class="s-label">${esc(s.label)}</span><span class="s-sub">${esc(s.sub)}</span></button>`;
    }).join("");
    const ups = state.loaded.filter((l) => !l.sample);
    $("#loadedPanel").hidden = ups.length === 0;
    $("#loadedList").innerHTML = ups.map((l) => `<button type="button" class="sample${l.id === state.activeId ? " active" : ""}" data-loaded="${l.id}"><span class="s-label">${esc(l.ds.name)}</span><span class="s-sub">${esc(l.ds.format.toUpperCase())} · ${num(l.ds.rows.length)} rows · ${l.ds.columns.length} columns</span></button>`).join("");
    $("#limitNote").textContent = isPro() ? "Pro: unlimited upload size and all rows profiled." : "Free preview: uploads up to 2 MB / 5,000 rows. Pro removes the limit.";
}
function histSvg(c) {
    const hst = c.histogram;
    if (!hst)
        return `<p class="muted small">No distribution chart for this column.</p>`;
    const W = 520, H = 150, pad = 24;
    const max = Math.max(...hst.counts, 1);
    const bw = (W - pad * 2) / hst.counts.length;
    const bars = hst.counts.map((v, i) => {
        const bh = (v / max) * (H - pad * 2);
        return `<rect x="${(pad + i * bw + 1).toFixed(1)}" y="${(H - pad - bh).toFixed(1)}" width="${Math.max(1, bw - 2).toFixed(1)}" height="${bh.toFixed(1)}" rx="2"><title>${v} values</title></rect>`;
    }).join("");
    const isDate = c.type === "date" || c.type === "datetime";
    const lab = (x) => isDate ? new Date(x * 86400000).toISOString().slice(0, 10) : num(Math.round(x * 100) / 100);
    return `<svg class="hist" viewBox="0 0 ${W} ${H}" role="img" aria-label="Distribution of ${esc(c.name)}">
    <line x1="${pad}" x2="${W - pad}" y1="${H - pad}" y2="${H - pad}" class="axis"></line>
    ${bars}
    <text x="${pad}" y="${H - 6}" class="tick">${esc(lab(hst.edges[0]))}</text>
    <text x="${W - pad}" y="${H - 6}" text-anchor="end" class="tick">${esc(lab(hst.edges[hst.edges.length - 1]))}</text>
    <text x="${pad}" y="14" class="tick">max bin ${num(max)}</text>
  </svg>`;
}
function renderOverview(a) {
    const d = a.profile.dataset;
    const cols = a.profile.columns;
    const issues = cols.filter((c) => c.issues.length);
    const typeCounts = new Map();
    cols.forEach((c) => typeCounts.set(c.type, (typeCounts.get(c.type) || 0) + 1));
    const pq = a.ds.parquet;
    $("#view-overview").innerHTML = `
    <div class="kpis">
      <div class="kpi"><span>Rows</span><strong>${num(d.rows)}</strong><em>${d.columns} columns · ${num(d.cells)} cells</em></div>
      <div class="kpi"><span>Missing cells</span><strong>${d.missingPct}%</strong><em>${num(d.missingCells)} of ${num(d.cells)}</em></div>
      <div class="kpi"><span>Duplicate rows</span><strong>${num(d.duplicateRows)}</strong><em>${d.duplicatePct}% of rows</em></div>
      <div class="kpi"><span>Columns with issues</span><strong>${d.columnsWithIssues}</strong><em>of ${d.columns} columns</em></div>
      <div class="kpi score grade-${d.qualityGrade}"><span>Quality score</span><strong>${d.qualityScore}<small>/100</small></strong><em>Grade ${d.qualityGrade} · heuristic</em></div>
    </div>
    ${a.ds.notes.length ? `<div class="note">${a.ds.notes.map(esc).join("<br>")}</div>` : ""}
    <div class="grid-2">
      <section class="card">
        <h2>Column health</h2>
        <div class="table-wrap"><table class="tbl">
          <thead><tr><th>Column</th><th>Type</th><th class="num">Missing %</th><th>Completeness</th><th class="num">Distinct</th><th>Issues</th></tr></thead>
          <tbody>${cols.map((c) => `<tr class="clickable" data-col="${c.index}"><td class="name">${esc(c.name)}</td><td><span class="type t-${c.type}">${c.type}</span></td><td class="num">${c.missingPct}%</td><td><div class="bar"><i style="width:${Math.max(0, 100 - c.missingPct)}%" class="${c.missingPct >= 20 ? "bad" : c.missingPct >= 5 ? "warn" : ""}"></i></div></td><td class="num">${num(c.distinct)}</td><td class="issues">${c.issues.length ? esc(c.issues.join("; ")) : '<span class="ok">OK</span>'}</td></tr>`).join("")}</tbody>
        </table></div>
      </section>
      <div class="stack">
        <section class="card">
          <h2>Inferred types</h2>
          <ul class="type-list">${[...typeCounts.entries()].map(([t, n]) => `<li><span class="type t-${t}">${t}</span><strong>${n}</strong></li>`).join("")}</ul>
        </section>
        <section class="card">
          <h2>Findings</h2>
          <ul class="findings">
            ${d.duplicateRows ? `<li><span class="sev warn">Duplicates</span> ${num(d.duplicateRows)} exact duplicate rows in ${num(a.profile.duplicates.duplicateGroups)} groups.</li>` : `<li><span class="sev ok">Duplicates</span> No exact duplicate rows.</li>`}
            ${issues.slice(0, 8).map((c) => `<li><span class="sev ${c.missingPct >= 20 ? "bad" : "warn"}">${esc(c.name)}</span> ${esc(c.issues.join("; "))}</li>`).join("")}
            ${!issues.length ? "<li>No column-level issues detected.</li>" : ""}
          </ul>
        </section>
        ${pq ? `<section class="card">
          <h2>Parquet metadata</h2>
          <dl class="meta-list">
            <dt>Created by</dt><dd>${esc(pq.createdBy)}</dd>
            <dt>Format version</dt><dd>${pq.version}</dd>
            <dt>Rows in file</dt><dd>${num(pq.numRows)}</dd>
            <dt>Row groups</dt><dd>${pq.rowGroups}</dd>
            <dt>Compression</dt><dd>${esc(pq.codecs.join(", "))}</dd>
            <dt>Compressed size</dt><dd>${bytes(pq.compressedBytes)}</dd>
            <dt>Uncompressed size</dt><dd>${bytes(pq.uncompressedBytes)}</dd>
          </dl>
          <div class="table-wrap"><table class="tbl compact"><thead><tr><th>Column</th><th>Physical</th><th>Logical</th><th>Nullable</th></tr></thead>
          <tbody>${pq.columns.map((c) => `<tr><td class="name">${esc(c.name)}</td><td>${esc(c.physical)}</td><td>${esc(c.logical || "—")}</td><td>${c.nullable ? "yes" : "no"}</td></tr>`).join("")}</tbody></table></div>
        </section>` : ""}
      </div>
    </div>`;
}
function renderColumns(a) {
    const cols = a.profile.columns;
    if (state.selectedColumn >= cols.length)
        state.selectedColumn = 0;
    const c = cols[state.selectedColumn];
    const numeric = c && (c.type === "integer" || c.type === "decimal");
    $("#view-columns").innerHTML = `
    <section class="card">
      <div class="card-head"><h2>Column statistics</h2><span class="muted small">Select a row to inspect its distribution and top values</span></div>
      <div class="table-wrap"><table class="tbl" id="colTable">
        <thead><tr><th>Column</th><th>Type</th><th class="num">Count</th><th class="num">Missing</th><th class="num">Missing %</th><th class="num">Distinct</th><th class="num">Mean</th><th class="num">Median</th><th class="num">Std dev</th><th class="num">IQR outliers</th><th class="num">Z-score outliers</th><th class="num">Min</th><th class="num">Max</th><th class="num">Distinct %</th></tr></thead>
        <tbody>${cols.map((x) => `<tr class="clickable${x.index === state.selectedColumn ? " selected" : ""}" data-col="${x.index}"><td class="name">${esc(x.name)}</td><td><span class="type t-${x.type}">${x.type}</span></td><td class="num">${num(x.count)}</td><td class="num">${num(x.missing)}</td><td class="num">${x.missingPct}%</td><td class="num">${num(x.distinct)}</td><td class="num">${num(x.mean)}</td><td class="num">${num(x.median)}</td><td class="num">${num(x.stddev)}</td><td class="num">${num(x.outliersIqr)}</td><td class="num">${num(x.outliersZ)}</td><td class="num">${esc(num(x.min))}</td><td class="num">${esc(num(x.max))}</td><td class="num">${x.distinctPct}%</td></tr>`).join("")}</tbody>
      </table></div>
    </section>
    ${c ? `<div class="grid-2 detail">
      <section class="card">
        <h2>${esc(c.name)} <span class="type t-${c.type}">${c.type}</span></h2>
        ${histSvg(c)}
        <dl class="meta-list cols3">
          ${numeric ? `
          <dt>Q1</dt><dd>${num(c.q1)}</dd><dt>Q3</dt><dd>${num(c.q3)}</dd><dt>IQR</dt><dd>${num(c.iqr)}</dd>
          <dt>IQR bounds</dt><dd>${c.iqrBounds ? `${num(c.iqrBounds[0])} … ${num(c.iqrBounds[1])}` : "—"}</dd>
          <dt>Zeros</dt><dd>${num(c.zeros)}</dd><dt>Negatives</dt><dd>${num(c.negatives)}</dd>
          <dt>IQR outliers</dt><dd>${num(c.outliersIqr)}</dd><dt>Z-score outliers (|z| &gt; 3)</dt><dd>${num(c.outliersZ)}</dd>
          <dt>Examples</dt><dd>${c.outlierExamples && c.outlierExamples.length ? c.outlierExamples.map((v) => num(v)).join(", ") : "—"}</dd>`
        : `<dt>Min length</dt><dd>${num(c.minLength)}</dd><dt>Max length</dt><dd>${num(c.maxLength)}</dd><dt>Avg length</dt><dd>${num(c.avgLength)}</dd>`}
          <dt>Whitespace issues</dt><dd>${num(c.whitespaceIssues)}</dd><dt>Case variants</dt><dd>${num(c.caseVariants)}</dd><dt>Unique key</dt><dd>${c.unique ? "yes" : "no"}</dd>
        </dl>
        ${c.issues.length ? `<div class="note">${esc(c.issues.join(" · "))}</div>` : ""}
      </section>
      <section class="card">
        <h2>Top values</h2>
        <table class="tbl compact"><thead><tr><th>Value</th><th class="num">Count</th><th class="num">Share</th><th>Frequency</th></tr></thead>
        <tbody>${c.top.map((t) => `<tr><td class="mono">${esc(t.value.length > 48 ? t.value.slice(0, 48) + "…" : t.value)}</td><td class="num">${num(t.count)}</td><td class="num">${t.pct}%</td><td><div class="bar"><i style="width:${Math.min(100, t.pct)}%"></i></div></td></tr>`).join("") || '<tr><td colspan="4" class="muted">No non-missing values.</td></tr>'}</tbody></table>
        <p class="muted small">Missing includes empty cells and markers such as NULL, NA, N/A, NaN and none.</p>
      </section>
    </div>` : ""}`;
}
function renderDuplicates(a) {
    const dup = a.profile.duplicates;
    const keyGuess = a.profile.columns.filter((c) => /id$/i.test(c.name));
    $("#view-duplicates").innerHTML = `
    <div class="kpis three">
      <div class="kpi"><span>Duplicate rows</span><strong>${num(dup.duplicateRows)}</strong><em>extra copies beyond the first occurrence</em></div>
      <div class="kpi"><span>Duplicate groups</span><strong>${num(dup.duplicateGroups)}</strong><em>distinct rows that appear more than once</em></div>
      <div class="kpi"><span>Share of rows</span><strong>${dup.duplicatePct}%</strong><em>${num(a.ds.rows.length)} rows checked</em></div>
    </div>
    <section class="card">
      <h2>Exact duplicate groups</h2>
      ${dup.examples.length ? `<div class="table-wrap"><table class="tbl"><thead><tr><th class="num">First row</th><th class="num">Copies</th><th>Preview (first columns)</th></tr></thead>
        <tbody>${dup.examples.map((e) => `<tr><td class="num">${e.row}</td><td class="num">${e.copies}</td><td class="mono">${esc(e.preview)}</td></tr>`).join("")}</tbody></table></div>` : `<p class="muted">No exact duplicate rows were found.</p>`}
    </section>
    ${keyGuess.length ? `<section class="card"><h2>Key-column uniqueness</h2>
      <table class="tbl compact"><thead><tr><th>Column</th><th class="num">Non-missing</th><th class="num">Distinct</th><th class="num">Repeated values</th><th>Unique</th></tr></thead>
      <tbody>${keyGuess.map((c) => `<tr><td class="name">${esc(c.name)}</td><td class="num">${num(c.count)}</td><td class="num">${num(c.distinct)}</td><td class="num">${num(c.count - c.distinct)}</td><td>${c.unique ? '<span class="ok">yes</span>' : '<span class="issues">no</span>'}</td></tr>`).join("")}</tbody></table>
      <p class="muted small">Repeated identifiers can indicate duplicate records that are not exact row copies.</p></section>` : ""}`;
}
function datasetOptions(selected) {
    return state.loaded.map((l) => `<option value="${l.id}"${l.id === selected ? " selected" : ""}>${esc(l.ds.name)}${l.sample ? " (sample)" : ""}</option>`).join("");
}
function renderDrift() {
    const view = $("#view-drift");
    if (!state.loaded.find((l) => l.id === state.driftBase)) {
        const base = state.loaded.find((l) => l.ds.name === "financial_ledger.csv");
        state.driftBase = base ? base.id : state.activeId;
    }
    if (!state.loaded.find((l) => l.id === state.driftNext) || state.driftNext === state.driftBase) {
        const nx = state.loaded.find((l) => l.ds.name === "financial_ledger_q4_extract.csv");
        state.driftNext = nx && nx.id !== state.driftBase ? nx.id : (state.loaded.find((l) => l.id !== state.driftBase)?.id || "");
    }
    const base = state.loaded.find((l) => l.id === state.driftBase);
    const next = state.loaded.find((l) => l.id === state.driftNext);
    let body = "";
    if (state.loaded.length < 2) {
        body = `<p class="muted">Load a second dataset (another sample or an upload) to compare schemas side by side.</p>`;
    }
    else if (base && next) {
        const r = compareSchemas(base.profile, next.profile);
        const s = r.summary;
        body = `
      <div class="kpis five">
        <div class="kpi"><span>Added columns</span><strong>${s.added}</strong></div>
        <div class="kpi"><span>Removed columns</span><strong>${s.removed}</strong></div>
        <div class="kpi"><span>Type changes</span><strong>${s.typeChanged}</strong></div>
        <div class="kpi"><span>Changed columns</span><strong>${s.changed}</strong></div>
        <div class="kpi"><span>Unchanged</span><strong>${s.unchanged}</strong></div>
      </div>
      <p class="muted small">Baseline: ${num(s.baseRows)} rows · Compared: ${num(s.newRows)} rows${s.orderChanged ? " · column order changed" : ""}</p>
      <div class="table-wrap"><table class="tbl">
        <thead><tr><th>Column</th><th>Status</th><th>Baseline type</th><th>Compared type</th><th>Changes</th><th class="num">Baseline missing %</th><th class="num">Compared missing %</th><th class="num">Baseline distinct</th><th class="num">Compared distinct</th></tr></thead>
        <tbody>${r.rows.map((x) => `<tr><td class="name">${esc(x.column)}</td><td><span class="st st-${x.status}">${x.status}</span></td><td>${x.baseType || "—"}</td><td>${x.newType || "—"}</td><td class="chg">${esc(x.changes.join("; ")) || "—"}</td><td class="num">${x.baseMissingPct ?? "—"}</td><td class="num">${x.newMissingPct ?? "—"}</td><td class="num">${num(x.baseDistinct)}</td><td class="num">${num(x.newDistinct)}</td></tr>`).join("")}</tbody>
      </table></div>`;
    }
    view.innerHTML = `<section class="card" id="driftCard">
    <div class="card-head"><h2>Schema drift comparator</h2><span class="muted small">Compare column names, types, missing rates and cardinality between two datasets</span></div>
    <div class="drift-controls">
      <label>Baseline <select id="driftBase">${datasetOptions(state.driftBase)}</select></label>
      <span class="vs">vs</span>
      <label>Compared <select id="driftNext">${datasetOptions(state.driftNext)}</select></label>
    </div>
    ${body}
  </section>`;
}
function currentDrift() {
    const base = state.loaded.find((l) => l.id === state.driftBase);
    const next = state.loaded.find((l) => l.id === state.driftNext);
    return base && next && base !== next ? compareSchemas(base.profile, next.profile) : null;
}
function scriptText(a) {
    switch (state.script) {
        case "create": return createTableSql(a.ds, a.profile);
        case "null": return nullAuditSql(a.ds, a.profile);
        case "dedup": return dedupSql(a.ds, a.profile);
        case "outlier": return outlierSql(a.ds, a.profile);
        case "python": return pythonCleaning(a.ds, a.profile);
    }
}
function renderScripts(a) {
    const tabs = [["create", "CREATE TABLE"], ["null", "Null audit"], ["dedup", "Deduplication CTE"], ["outlier", "Outlier checks"], ["python", "Python cleaning"]];
    const text = scriptText(a);
    $("#view-scripts").innerHTML = `<section class="card" id="scriptsCard">
    <div class="card-head"><h2>Cleaning script generator</h2>
      <div class="btn-row"><button type="button" class="btn small" data-copy="script">Copy</button><button type="button" class="btn small" data-dl="script">Download</button></div></div>
    <div class="seg" role="tablist">${tabs.map(([k, l]) => `<button type="button" role="tab" data-script="${k}" aria-selected="${state.script === k}">${l}</button>`).join("")}</div>
    <pre class="code" id="scriptCode"><code>${esc(text)}</code></pre>
  </section>`;
}
function renderExport(a) {
    const cleaned = cleanDataset(a.ds, { trim: true, normalizeMissing: true, dropDuplicates: true, lowercaseEmails: true });
    $("#view-export").innerHTML = `<section class="card" id="exportCard">
    <div class="card-head"><h2>Audit reports and cleaned data</h2><span class="muted small">Reports include the summary, column profile, duplicates, Parquet metadata and cleaning SQL</span></div>
    <div class="export-grid">
      <div class="export-item"><h3>Markdown report</h3><p>Audit report for tickets, pull requests and wikis.</p><button type="button" class="btn primary" data-export="md">Download .md</button></div>
      <div class="export-item"><h3>HTML report</h3><p>Standalone, printable report with tables and styling.</p><button type="button" class="btn primary" data-export="html">Download .html</button></div>
      <div class="export-item"><h3>JSON report</h3><p>Machine-readable profile for pipelines and monitoring.</p><button type="button" class="btn primary" data-export="json">Download .json</button></div>
      <div class="export-item"><h3>Cleaned CSV</h3><p>Trimmed whitespace, missing markers normalised, exact duplicates removed (${num(cleaned.removedDuplicates)} rows), emails lower-cased.</p><button type="button" class="btn primary" data-export="csv">Download .csv</button></div>
    </div>
    <h3 class="sub">Markdown preview</h3>
    <pre class="code preview-md" id="mdPreview">${esc(reportMarkdown(a.ds, a.profile, currentDrift()).slice(0, 6000))}</pre>
  </section>`;
}
function renderPreview(a) {
    const size = 50;
    const pages = Math.max(1, Math.ceil(a.ds.rows.length / size));
    if (state.previewPage >= pages)
        state.previewPage = pages - 1;
    const start = state.previewPage * size;
    const rows = a.ds.rows.slice(start, start + size);
    $("#view-preview").innerHTML = `<section class="card">
    <div class="card-head"><h2>Data preview</h2>
      <div class="btn-row"><button type="button" class="btn small" id="pgPrev" ${state.previewPage === 0 ? "disabled" : ""}>Previous</button><span class="muted small">Rows ${num(start + 1)}–${num(start + rows.length)} of ${num(a.ds.rows.length)}</span><button type="button" class="btn small" id="pgNext" ${state.previewPage >= pages - 1 ? "disabled" : ""}>Next</button></div></div>
    <div class="table-wrap"><table class="tbl compact preview"><thead><tr><th class="num">#</th>${a.ds.columns.map((c) => `<th>${esc(c)}</th>`).join("")}</tr></thead>
    <tbody>${rows.map((r, i) => `<tr><td class="num muted">${start + i + 1}</td>${a.ds.columns.map((_, j) => { const v = j < r.length ? r[j] : null; return isMissing(v) ? '<td class="null">NULL</td>' : `<td>${esc(v)}</td>`; }).join("")}</tr>`).join("")}</tbody></table></div>
  </section>`;
}
function applyGating() {
    const locked = !isPro();
    for (const v of ["drift", "scripts", "export"]) {
        const tab = document.querySelector(`.views [data-view="${v}"]`);
        if (tab && window.ClayFolksGate)
            ClayFolksGate.markTab(tab, locked);
    }
    if (!window.ClayFolksGate)
        return;
    const pairs = [
        ["#driftCard", "Schema drift comparator", "Compare two datasets side by side: added, removed and renamed columns, type changes and missing-rate shifts."],
        ["#scriptsCard", "SQL & Python cleaning scripts", "Generate CREATE TABLE, null-audit, deduplication and outlier SQL plus a pandas cleaning script."],
        ["#exportCard", "Audit report export", "Export the full Markdown, HTML and JSON audit reports and a cleaned CSV."],
    ];
    for (const [sel, title, text] of pairs) {
        const el = document.querySelector(sel);
        if (!el)
            continue;
        if (locked)
            ClayFolksGate.overlay(el, title, text);
        else
            ClayFolksGate.removeOverlay(el);
    }
}
function setView(v) {
    state.view = v;
    document.querySelectorAll(".views [data-view]").forEach((b) => b.setAttribute("aria-selected", String(b.dataset.view === v)));
    document.querySelectorAll(".view").forEach((s) => { s.hidden = s.dataset.view !== v; });
}
// ------------------------------------------------------------------ downloads
function download(name, text, mime) {
    const blob = new Blob([text], { type: mime });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = name;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 2000);
}
function baseName(a) { return a.ds.name.replace(/\.[a-z0-9]+$/i, ""); }
// ------------------------------------------------------------------ events
function bind() {
    document.querySelector(".views").addEventListener("click", (e) => {
        const b = e.target.closest("[data-view]");
        if (b)
            setView(b.dataset.view);
    });
    $("#sampleList").addEventListener("click", (e) => {
        const b = e.target.closest("[data-sample]");
        if (b)
            loadSample(b.dataset.sample);
    });
    $("#loadedList").addEventListener("click", (e) => {
        const b = e.target.closest("[data-loaded]");
        if (b) {
            state.activeId = b.dataset.loaded;
            const ld = state.loaded.find((l) => l.id === b.dataset.loaded);
            state.selectedColumn = ld ? defaultColumn(ld.profile) : 0;
            state.previewPage = 0;
            renderAll();
        }
    });
    const input = $("#fileInput");
    input.addEventListener("change", () => { if (input.files)
        loadFiles(input.files); input.value = ""; });
    const dz = $("#dropzone");
    ["dragenter", "dragover"].forEach((ev) => dz.addEventListener(ev, (e) => { e.preventDefault(); dz.classList.add("over"); }));
    ["dragleave", "drop"].forEach((ev) => dz.addEventListener(ev, (e) => { e.preventDefault(); dz.classList.remove("over"); }));
    dz.addEventListener("drop", (e) => { const dt = e.dataTransfer; if (dt?.files?.length)
        loadFiles(dt.files); });
    document.body.addEventListener("dragover", (e) => e.preventDefault());
    document.body.addEventListener("drop", (e) => e.preventDefault());
    $("#content").addEventListener("click", async (e) => {
        const t = e.target;
        const col = t.closest("[data-col]");
        if (col) {
            state.selectedColumn = Number(col.dataset.col);
            const a = active();
            if (a) {
                renderColumns(a);
                setView("columns");
            }
            return;
        }
        const sc = t.closest("[data-script]");
        if (sc) {
            state.script = sc.dataset.script;
            const a = active();
            if (a) {
                renderScripts(a);
                applyGating();
            }
            return;
        }
        const a = active();
        if (!a)
            return;
        if (t.closest("[data-copy]")) {
            if (!needPro("SQL & Python cleaning scripts"))
                return;
            try {
                await navigator.clipboard.writeText(scriptText(a));
                status("Script copied to the clipboard.", "ok");
            }
            catch {
                status("Copy failed; select the script text and copy it manually.", "error");
            }
            return;
        }
        if (t.closest("[data-dl]")) {
            if (!needPro("SQL & Python cleaning scripts"))
                return;
            const py = state.script === "python";
            download(`${baseName(a)}_${state.script}.${py ? "py" : "sql"}`, scriptText(a), "text/plain");
            return;
        }
        const ex = t.closest("[data-export]");
        if (ex) {
            if (!needPro("Audit report export"))
                return;
            const kind = ex.dataset.export;
            const b = baseName(a);
            if (kind === "md")
                download(`${b}_audit.md`, reportMarkdown(a.ds, a.profile, currentDrift()), "text/markdown");
            if (kind === "html")
                download(`${b}_audit.html`, reportHtml(a.ds, a.profile, currentDrift()), "text/html");
            if (kind === "json")
                download(`${b}_audit.json`, reportJson(a.ds, a.profile, currentDrift()), "application/json");
            if (kind === "csv") {
                const c = cleanDataset(a.ds, { trim: true, normalizeMissing: true, dropDuplicates: true, lowercaseEmails: true });
                download(`${b}_clean.csv`, toCsv(c.columns, c.rows), "text/csv");
            }
            status("Export downloaded.", "ok");
            return;
        }
        if (t.closest("#pgPrev")) {
            state.previewPage--;
            renderPreview(a);
        }
        if (t.closest("#pgNext")) {
            state.previewPage++;
            renderPreview(a);
        }
    });
    $("#content").addEventListener("change", (e) => {
        const t = e.target;
        if (t.id === "driftBase") {
            state.driftBase = t.value;
            renderDrift();
            applyGating();
        }
        if (t.id === "driftNext") {
            state.driftNext = t.value;
            renderDrift();
            applyGating();
        }
    });
    $("#exportQuick").addEventListener("click", () => {
        setView("export");
        if (!isPro())
            needPro("Audit report export");
    });
    $("#themeBtn").addEventListener("click", () => {
        const next = document.documentElement.dataset.theme === "light" ? "dark" : "light";
        document.documentElement.dataset.theme = next;
        try {
            localStorage.setItem("cpp.theme", next);
        }
        catch { }
        paintThemeButton();
    });
    paintThemeButton();
}
function paintThemeButton() {
    const light = document.documentElement.dataset.theme === "light";
    $("#themeBtn").innerHTML = light
        ? '<svg viewBox="0 0 24 24" width="18" height="18" aria-hidden="true"><path fill="currentColor" d="M21 12.8A9 9 0 1 1 11.2 3a7 7 0 0 0 9.8 9.8z"/></svg>'
        : '<svg viewBox="0 0 24 24" width="18" height="18" aria-hidden="true"><circle cx="12" cy="12" r="4.5" fill="currentColor"/><g stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M12 2v2.5M12 19.5V22M2 12h2.5M19.5 12H22M4.9 4.9l1.8 1.8M17.3 17.3l1.8 1.8M4.9 19.1l1.8-1.8M17.3 6.7l1.8-1.8"/></g></svg>';
}
async function boot() {
    bind();
    if (window.ClayFolksPro && window.ClayFolksProConfig) {
        const c = window.ClayFolksProConfig;
        pro = window.ClayFolksPro.init({ app: c.slug, buyAllUrl: c.buyAllUrl, mount: "#pro-slot", freeLabel: "Free preview" });
        pro.onChange(() => { renderSidebar(); applyGating(); });
    }
    // Preload the drift pair so the comparator has a meaningful default.
    await loadSample("financial_ledger.csv");
    await loadSample("financial_ledger_q4_extract.csv");
    await loadSample("ecommerce_orders.csv");
    if ("serviceWorker" in navigator && location.protocol.startsWith("http")) {
        navigator.serviceWorker.register("sw.js").catch(() => { });
    }
}
boot();
