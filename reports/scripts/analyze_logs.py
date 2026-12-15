#!/usr/bin/env python3
import sqlite3
import json
import os
from datetime import datetime

DB_PATH = os.path.expanduser("~/.omniroute/storage.sqlite")
conn = sqlite3.connect(f"file:{DB_PATH}?mode=ro", uri=True)
conn.row_factory = sqlite3.Row
cur = conn.cursor()

print("=== 1. DATE RANGE IN call_logs ===")
cur.execute("SELECT MIN(timestamp) as min_ts, MAX(timestamp) as max_ts, COUNT(*) as total FROM call_logs")
r = cur.fetchone()
print(dict(r))

print("\n=== 2. TOP PROVIDERS/MODELS BY REQUEST COUNT (call_logs) ===")
cur.execute("""
SELECT provider, model,
       COUNT(*) as reqs,
       SUM(CASE WHEN status >= 400 THEN 1 ELSE 0 END) as errors,
       SUM(CASE WHEN status = 429 THEN 1 ELSE 0 END) as err_429,
       SUM(COALESCE(tokens_in, 0)) as tot_in,
       SUM(COALESCE(tokens_out, 0)) as tot_out
FROM call_logs
GROUP BY provider, model
ORDER BY reqs DESC
LIMIT 35
""")
for row in cur.fetchall():
    print(dict(row))

print("\n=== 3. DAILY BREAKDOWN FOR TOP 10 PROVIDERS (LAST 14 DAYS) ===")
cur.execute("""
SELECT substr(timestamp, 1, 10) as day, provider,
       COUNT(*) as reqs,
       SUM(CASE WHEN status = 429 THEN 1 ELSE 0 END) as err_429,
       SUM(CASE WHEN status >= 400 THEN 1 ELSE 0 END) as errors,
       SUM(COALESCE(tokens_in, 0)) as tot_in,
       SUM(COALESCE(tokens_out, 0)) as tot_out
FROM call_logs
GROUP BY day, provider
ORDER BY day DESC, reqs DESC
LIMIT 60
""")
for row in cur.fetchall():
    print(dict(row))

print("\n=== 4. FIRST 429 QUOTA EXHAUSTION TIME PER DAY/PROVIDER ===")
cur.execute("""
SELECT substr(timestamp, 1, 10) as day, provider, MIN(timestamp) as first_429_ts, COUNT(*) as count_429
FROM call_logs
WHERE status = 429
GROUP BY day, provider
ORDER BY day DESC, count_429 DESC
LIMIT 30
""")
for row in cur.fetchall():
    print(dict(row))

print("\n=== 5. PROXY PAYLOAD TRAFFIC SUMMARY (bytes sent/received) ===")
cur.execute("""
SELECT route_kind,
       COUNT(*) as routes,
       SUM(COALESCE(attempts, 0)) as attempts,
       SUM(COALESCE(upload_bytes, 0)) as upload_bytes,
       SUM(COALESCE(download_bytes, 0)) as download_bytes
FROM proxy_payload_traffic
GROUP BY route_kind
ORDER BY upload_bytes DESC
LIMIT 20
""")
for row in cur.fetchall():
    print(dict(row))

conn.close()
