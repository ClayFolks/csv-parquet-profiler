# Made by Farbod Yekta.
"""Generate the built-in sample datasets (CSV, TSV, JSONL and Parquet) for CSV & Parquet Data Profiler.

Deterministic (seeded) so the samples are identical on every build.
Usage: python3 samples/generate_samples.py
"""
import csv
import json
import os
import random
from datetime import date, datetime, timedelta

import pyarrow as pa
import pyarrow.parquet as pq

HERE = os.path.dirname(os.path.abspath(__file__))
WEB_DATA = os.path.join(os.path.dirname(HERE), "web", "data")
os.makedirs(WEB_DATA, exist_ok=True)
rng = random.Random(20261226)


def write_csv(path, header, rows, delimiter=","):
    with open(path, "w", newline="", encoding="utf-8") as f:
        w = csv.writer(f, delimiter=delimiter, lineterminator="\n")
        w.writerow(header)
        w.writerows(rows)


# ---------------------------------------------------------------- e-commerce orders
def ecommerce(n=1200):
    header = ["order_id", "customer_id", "order_ts", "channel", "country", "sku", "category",
              "quantity", "unit_price", "discount_pct", "shipping_cost", "payment_method", "status", "coupon_code"]
    channels = ["web", "mobile_app", "marketplace", "partner"]
    countries = ["US", "CA", "GB", "DE", "FR", "AU", "NL"]
    cats = {"Electronics": (40, 900), "Home": (12, 260), "Apparel": (15, 140), "Beauty": (6, 80), "Sports": (10, 320), "Books": (5, 45)}
    pays = ["card", "paypal", "apple_pay", "bank_transfer", "gift_card"]
    statuses = ["delivered", "delivered", "delivered", "shipped", "processing", "cancelled", "returned"]
    rows = []
    start = datetime(2026, 1, 1, 6, 0)
    for i in range(n):
        cat = rng.choice(list(cats))
        lo, hi = cats[cat]
        price = round(rng.uniform(lo, hi), 2)
        qty = rng.choices([1, 2, 3, 4, 5, 8], [50, 25, 12, 6, 4, 3])[0]
        ts = start + timedelta(minutes=rng.randint(0, 60 * 24 * 330))
        disc = rng.choice([0, 0, 0, 5, 10, 10, 15, 20, 25])
        ship = round(rng.choice([0, 0, 4.99, 6.99, 9.99, 14.99]), 2)
        coupon = "" if disc == 0 or rng.random() < 0.4 else f"SAVE{disc}"
        rows.append([
            f"ORD-{100000 + i}", f"C{rng.randint(1000, 1600)}", ts.strftime("%Y-%m-%d %H:%M:%S"),
            rng.choice(channels), rng.choice(countries), f"{cat[:3].upper()}-{rng.randint(100, 180)}", cat,
            qty, f"{price:.2f}", disc, f"{ship:.2f}", rng.choice(pays), rng.choice(statuses), coupon,
        ])
    # data-quality issues
    for idx in rng.sample(range(n), 38):
        rows[idx][10] = ""            # missing shipping cost
    for idx in rng.sample(range(n), 22):
        rows[idx][4] = "N/A"          # missing country
    for idx in rng.sample(range(n), 6):
        rows[idx][8] = f"{rng.uniform(4000, 9500):.2f}"   # price outliers
    for idx in rng.sample(range(n), 4):
        rows[idx][7] = rng.choice([120, 250, -1])          # quantity outliers / bad value
    for idx in rng.sample(range(n), 9):
        rows[idx][11] = " " + rows[idx][11].upper() + " "  # inconsistent casing / whitespace
    for idx in rng.sample(range(n), 14):
        rows.append(list(rows[idx]))  # exact duplicate rows
    rng.shuffle(rows)
    return header, rows


# ---------------------------------------------------------------- messy CRM
def crm(n=900):
    header = ["contact_id", "full_name", "email", "phone", "company", "job_title", "lead_source",
              "lifecycle_stage", "country", "created_date", "last_contacted", "annual_revenue", "employees", "opt_in"]
    first = ["Ava", "Liam", "Noah", "Emma", "Olivia", "Mason", "Sophia", "Ethan", "Mia", "Lucas", "Amir", "Sara", "Leila", "Omar", "Nina", "Jon"]
    last = ["Carter", "Nguyen", "Patel", "Smith", "Garcia", "Khan", "Rossi", "Muller", "Dubois", "Kim", "Brown", "Haddad", "Silva"]
    companies = ["Northwind Traders", "Acme Corp", "Globex", "Initech", "Umbrella Health", "Stark Logistics", "Wayne Foods", "Hooli", "Vandelay Imports", "Soylent Labs"]
    titles = ["CEO", "cto", "VP Sales", "Marketing Manager", "Procurement Lead", "Analyst", "Founder", "Operations Director", ""]
    sources = ["Website", "Referral", "Trade Show", "LinkedIn", "Cold Email", "Webinar", "Partner"]
    stages = ["lead", "marketing qualified", "sales qualified", "opportunity", "customer", "churned"]
    countries = ["United States", "USA", "US", "united states", "Canada", "UK", "United Kingdom", "Germany", "France", ""]
    rows = []
    for i in range(n):
        fn, ln = rng.choice(first), rng.choice(last)
        name = f"{fn} {ln}"
        if rng.random() < 0.06:
            name = "  " + name.lower() + " "
        dom = rng.choice(["example.com", "mail.test", "corp.example", "inbox.test"])
        email = f"{fn.lower()}.{ln.lower()}{rng.randint(1, 99)}@{dom}"
        r = rng.random()
        if r < 0.05:
            email = email.replace("@", " at ")        # invalid email
        elif r < 0.12:
            email = ""
        elif r < 0.15:
            email = email.upper()
        phone_style = rng.randint(0, 3)
        a, b, c = rng.randint(200, 989), rng.randint(200, 999), rng.randint(1000, 9999)
        phone = [f"({a}) {b}-{c}", f"{a}-{b}-{c}", f"{a}.{b}.{c}", f"+1 {a} {b} {c}"][phone_style]
        if rng.random() < 0.08:
            phone = "unknown"
        created = date(2024, 1, 1) + timedelta(days=rng.randint(0, 1000))
        created_s = created.strftime(rng.choice(["%Y-%m-%d", "%Y-%m-%d", "%m/%d/%Y", "%d-%b-%Y"]))
        last_c = "" if rng.random() < 0.3 else (created + timedelta(days=rng.randint(1, 300))).isoformat()
        rev = rng.lognormvariate(14.5, 1.1)
        rev_s = "" if rng.random() < 0.18 else (f"${rev:,.0f}" if rng.random() < 0.3 else f"{rev:.0f}")
        emp = "" if rng.random() < 0.1 else str(int(rng.lognormvariate(4, 1.3)) + 1)
        opt = rng.choice(["yes", "no", "Y", "N", "TRUE", "false", "1", "0", ""])
        rows.append([
            f"CRM-{5000 + i}", name, email, phone, rng.choice(companies) if rng.random() > 0.07 else "",
            rng.choice(titles), rng.choice(sources), rng.choice(stages), rng.choice(countries),
            created_s, last_c, rev_s, emp, opt,
        ])
    for idx in rng.sample(range(n), 25):   # duplicate contacts with same email, different id
        dup = list(rows[idx])
        dup[0] = f"CRM-{9000 + idx}"
        rows.append(dup)
    for idx in rng.sample(range(n), 10):
        rows.append(list(rows[idx]))
    rng.shuffle(rows)
    return header, rows


# ---------------------------------------------------------------- financial ledger
def ledger(n=1500):
    header = ["entry_id", "posting_date", "account_code", "account_name", "department", "description",
              "debit", "credit", "currency", "fx_rate", "amount_usd", "reconciled"]
    accounts = [("1000", "Cash"), ("1100", "Accounts Receivable"), ("2000", "Accounts Payable"), ("4000", "Product Revenue"),
                ("4100", "Service Revenue"), ("5000", "Cost of Goods Sold"), ("6100", "Payroll Expense"), ("6200", "Rent Expense"),
                ("6300", "Software Subscriptions"), ("6400", "Travel Expense"), ("1500", "Equipment")]
    depts = ["Finance", "Sales", "Engineering", "Operations", "Marketing", "HR"]
    cur = ["USD", "USD", "USD", "EUR", "GBP", "CAD"]
    fx = {"USD": 1.0, "EUR": 1.08, "GBP": 1.27, "CAD": 0.73}
    rows = []
    for i in range(n):
        code, name = rng.choice(accounts)
        amt = round(rng.lognormvariate(6.6, 1.0), 2)
        debit_side = code[0] in "156" and rng.random() < 0.85 or rng.random() < 0.2
        d = date(2026, 1, 1) + timedelta(days=rng.randint(0, 360))
        c = rng.choice(cur)
        usd = round(amt * fx[c], 2)
        rows.append([
            f"JE-{20260000 + i}", d.isoformat(), code, name, rng.choice(depts),
            rng.choice(["Invoice payment", "Vendor bill", "Monthly accrual", "Payroll run", "Refund", "Subscription renewal", "Expense report", "Asset purchase"]),
            f"{amt:.2f}" if debit_side else "0.00", "0.00" if debit_side else f"{amt:.2f}",
            c, f"{fx[c]:.4f}", f"{usd:.2f}", rng.choice(["true", "true", "false"]),
        ])
    for idx in rng.sample(range(n), 5):
        rows[idx][10] = f"{rng.uniform(80000, 240000):.2f}"   # large outliers
    for idx in rng.sample(range(n), 12):
        rows[idx][4] = ""
    for idx in rng.sample(range(n), 7):
        rows.append(list(rows[idx]))
    rows.sort(key=lambda r: r[1])
    return header, rows


def ledger_next_quarter(header, rows):
    """A later extract with schema drift: renamed/removed/added columns and a type change."""
    idx = {h: i for i, h in enumerate(header)}
    new_header = ["entry_id", "posting_date", "account_code", "account_name", "department", "memo",
                  "debit", "credit", "currency", "amount_usd", "reconciled", "cost_center", "approved_by"]
    out = []
    for r in rows[:1100]:
        rec = "1" if r[idx["reconciled"]] == "true" else "0"
        amt = r[idx["amount_usd"]]
        if rng.random() < 0.03:
            amt = ""
        out.append([r[idx["entry_id"]], r[idx["posting_date"]], r[idx["account_code"]], r[idx["account_name"]],
                    r[idx["department"]], r[idx["description"]], r[idx["debit"]], r[idx["credit"]], r[idx["currency"]],
                    amt, rec, rng.choice(["CC-100", "CC-200", "CC-310", "CC-420"]), rng.choice(["j.lee", "m.ortiz", "s.patel", ""])])
    return new_header, out


def to_parquet(path, header, rows, compression):
    cols = {h: [r[i] for r in rows] for i, h in enumerate(header)}
    arrays = []
    for h in header:
        vals = cols[h]
        nonempty = [v for v in vals if str(v).strip() != ""]
        try:
            if nonempty and all(str(v).lstrip("-").isdigit() for v in nonempty):
                arrays.append(pa.array([None if str(v).strip() == "" else int(v) for v in vals], type=pa.int64()))
                continue
            if nonempty and all(_isfloat(v) for v in nonempty):
                arrays.append(pa.array([None if str(v).strip() == "" else float(v) for v in vals], type=pa.float64()))
                continue
        except Exception:
            pass
        arrays.append(pa.array([None if v is None else str(v) for v in vals], type=pa.string()))
    table = pa.Table.from_arrays(arrays, names=header)
    pq.write_table(table, path, compression=compression)


def _isfloat(v):
    try:
        float(v)
        return True
    except ValueError:
        return False


def main():
    eh, er = ecommerce()
    ch, cr = crm()
    lh, lr = ledger()
    nh, nr = ledger_next_quarter(lh, lr)
    for d in (WEB_DATA, HERE):
        write_csv(os.path.join(d, "ecommerce_orders.csv"), eh, er)
        write_csv(os.path.join(d, "messy_crm_contacts.tsv"), ch, cr, delimiter="\t")
        write_csv(os.path.join(d, "financial_ledger.csv"), lh, lr)
        write_csv(os.path.join(d, "financial_ledger_q4_extract.csv"), nh, nr)
        with open(os.path.join(d, "ecommerce_orders.jsonl"), "w", encoding="utf-8") as f:
            for r in er:
                obj = {h: (None if v == "" else v) for h, v in zip(eh, r)}
                for k in ("quantity", "discount_pct"):
                    if isinstance(obj[k], str) and obj[k].lstrip("-").isdigit():
                        obj[k] = int(obj[k])
                for k in ("unit_price", "shipping_cost"):
                    if isinstance(obj[k], str):
                        obj[k] = float(obj[k])
                f.write(json.dumps(obj) + "\n")
        to_parquet(os.path.join(d, "ecommerce_orders.parquet"), eh, er, "snappy")
        to_parquet(os.path.join(d, "financial_ledger.parquet"), lh, lr, "zstd")
        to_parquet(os.path.join(d, "messy_crm_contacts.parquet"), ch, cr, "gzip")
    for fn in sorted(os.listdir(WEB_DATA)):
        print(fn, os.path.getsize(os.path.join(WEB_DATA, fn)))


if __name__ == "__main__":
    main()
