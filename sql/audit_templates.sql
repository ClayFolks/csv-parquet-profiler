-- Made by Farbod Yekta.
-- CSV & Parquet Data Profiler: reusable SQL audit templates.
-- Written for SQLite 3.39+ (also runs on PostgreSQL and DuckDB with minor type changes).
-- Load a CSV first, for example with the SQLite shell:
--   sqlite3 audit.db
--   .mode csv
--   .import --skip 1 samples/ecommerce_orders.csv ecommerce_orders
-- then run:  sqlite3 audit.db < sql/audit_templates.sql

-- 1. Staging table with inferred-style types (all TEXT is safest for raw imports)
CREATE TABLE IF NOT EXISTS ecommerce_orders (
    order_id        TEXT NOT NULL,
    customer_id     TEXT NOT NULL,
    order_ts        TEXT,
    channel         TEXT,
    country         TEXT,
    sku             TEXT,
    category        TEXT,
    quantity        TEXT,
    unit_price      TEXT,
    discount_pct    TEXT,
    shipping_cost   TEXT,
    payment_method  TEXT,
    status          TEXT,
    coupon_code     TEXT
);

-- 2. Row count
SELECT COUNT(*) AS total_rows FROM ecommerce_orders;

-- 3. Null / missing-value audit (one column per measure)
SELECT
    COUNT(*) AS total_rows,
    SUM(CASE WHEN country IS NULL OR TRIM(country) = '' OR UPPER(TRIM(country)) IN ('NULL', 'NA', 'N/A', 'NAN', 'NONE') THEN 1 ELSE 0 END) AS country_missing,
    SUM(CASE WHEN shipping_cost IS NULL OR TRIM(shipping_cost) = '' OR UPPER(TRIM(shipping_cost)) IN ('NULL', 'NA', 'N/A', 'NAN', 'NONE') THEN 1 ELSE 0 END) AS shipping_cost_missing,
    SUM(CASE WHEN coupon_code IS NULL OR TRIM(coupon_code) = '' OR UPPER(TRIM(coupon_code)) IN ('NULL', 'NA', 'N/A', 'NAN', 'NONE') THEN 1 ELSE 0 END) AS coupon_code_missing
FROM ecommerce_orders;

-- 4. Missing-value audit in long format
SELECT 'country' AS column_name, SUM(CASE WHEN country IS NULL OR TRIM(country) = '' OR UPPER(TRIM(country)) IN ('NULL', 'NA', 'N/A') THEN 1 ELSE 0 END) AS missing_count FROM ecommerce_orders
UNION ALL
SELECT 'shipping_cost', SUM(CASE WHEN shipping_cost IS NULL OR TRIM(shipping_cost) = '' OR UPPER(TRIM(shipping_cost)) IN ('NULL', 'NA', 'N/A') THEN 1 ELSE 0 END) FROM ecommerce_orders
UNION ALL
SELECT 'coupon_code', SUM(CASE WHEN coupon_code IS NULL OR TRIM(coupon_code) = '' OR UPPER(TRIM(coupon_code)) IN ('NULL', 'NA', 'N/A') THEN 1 ELSE 0 END) FROM ecommerce_orders
ORDER BY missing_count DESC;

-- 5. Distinct cardinality per key column
SELECT
    COUNT(DISTINCT order_id) AS distinct_order_ids,
    COUNT(DISTINCT customer_id) AS distinct_customers,
    COUNT(DISTINCT category) AS distinct_categories
FROM ecommerce_orders;

-- 6. Numeric summary statistics
SELECT
    COUNT(CAST(unit_price AS REAL)) AS n,
    MIN(CAST(unit_price AS REAL)) AS min_price,
    MAX(CAST(unit_price AS REAL)) AS max_price,
    ROUND(AVG(CAST(unit_price AS REAL)), 4) AS mean_price,
    ROUND(AVG(CAST(unit_price AS REAL) * CAST(unit_price AS REAL)) - AVG(CAST(unit_price AS REAL)) * AVG(CAST(unit_price AS REAL)), 4) AS variance_population
FROM ecommerce_orders
WHERE TRIM(unit_price) <> '';

-- 7. Exact duplicate rows
SELECT
    order_id, customer_id, order_ts, channel, country, sku, category, quantity, unit_price,
    discount_pct, shipping_cost, payment_method, status, coupon_code,
    COUNT(*) AS copies
FROM ecommerce_orders
GROUP BY
    order_id, customer_id, order_ts, channel, country, sku, category, quantity, unit_price,
    discount_pct, shipping_cost, payment_method, status, coupon_code
HAVING COUNT(*) > 1
ORDER BY copies DESC;

-- 8. Deduplication with a CTE and ROW_NUMBER
WITH ranked AS (
    SELECT
        t.*,
        ROW_NUMBER() OVER (
            PARTITION BY order_id, customer_id, order_ts, channel, country, sku, category, quantity,
                         unit_price, discount_pct, shipping_cost, payment_method, status, coupon_code
            ORDER BY order_id
        ) AS rn
    FROM ecommerce_orders AS t
)
SELECT COUNT(*) AS rows_after_deduplication
FROM ranked
WHERE rn = 1;

-- 9. Duplicate business keys (same order_id, different content)
SELECT order_id, COUNT(*) AS copies
FROM ecommerce_orders
GROUP BY order_id
HAVING COUNT(*) > 1
ORDER BY copies DESC
LIMIT 20;

-- 10. Whitespace and inconsistent casing
SELECT
    SUM(CASE WHEN payment_method <> TRIM(payment_method) THEN 1 ELSE 0 END) AS payment_method_whitespace,
    COUNT(DISTINCT payment_method) AS payment_method_raw_values,
    COUNT(DISTINCT LOWER(TRIM(payment_method))) AS payment_method_normalised_values
FROM ecommerce_orders;

-- 11. IQR-style outlier candidates using quartiles from window functions
WITH ordered AS (
    SELECT CAST(unit_price AS REAL) AS price,
           PERCENT_RANK() OVER (ORDER BY CAST(unit_price AS REAL)) AS pr
    FROM ecommerce_orders
    WHERE TRIM(unit_price) <> ''
),
quartiles AS (
    SELECT
        MIN(CASE WHEN pr >= 0.25 THEN price END) AS q1,
        MIN(CASE WHEN pr >= 0.75 THEN price END) AS q3
    FROM ordered
)
SELECT o.price
FROM ordered AS o, quartiles AS q
WHERE o.price < q.q1 - 1.5 * (q.q3 - q.q1)
   OR o.price > q.q3 + 1.5 * (q.q3 - q.q1)
ORDER BY o.price DESC;

-- 12. Z-score outliers (|z| > 3)
WITH stats AS (
    SELECT AVG(CAST(unit_price AS REAL)) AS mean_price,
           SQRT(AVG(CAST(unit_price AS REAL) * CAST(unit_price AS REAL)) - AVG(CAST(unit_price AS REAL)) * AVG(CAST(unit_price AS REAL))) AS sd_price
    FROM ecommerce_orders
    WHERE TRIM(unit_price) <> ''
)
SELECT CAST(unit_price AS REAL) AS price,
       ROUND((CAST(unit_price AS REAL) - s.mean_price) / s.sd_price, 3) AS z_score
FROM ecommerce_orders, stats AS s
WHERE TRIM(unit_price) <> ''
  AND ABS((CAST(unit_price AS REAL) - s.mean_price) / s.sd_price) > 3
ORDER BY ABS(z_score) DESC;

-- 13. Invalid values: negative quantities
SELECT order_id, quantity
FROM ecommerce_orders
WHERE CAST(quantity AS REAL) < 0;

-- 14. Category distribution
SELECT category, COUNT(*) AS orders, ROUND(SUM(CAST(unit_price AS REAL) * CAST(quantity AS REAL)), 2) AS gross_value
FROM ecommerce_orders
GROUP BY category
ORDER BY gross_value DESC;
