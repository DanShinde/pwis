#!/usr/bin/env bash
# Checks vault search on this host: index state, one sample search (paths only,
# never note text), and whether Hermes can reach the search tool.
#   ./scripts/search-check.sh "what was late on the conveyor"
set -uo pipefail
cd "$(dirname "$0")/.."
q="${1:-what is blocking the project}"
dc() { docker compose --profile search "$@"; }

echo "Index"
dc exec -T search node -e '
  fetch("http://127.0.0.1:8660/healthz").then((r) => r.json()).then((j) => console.log(JSON.stringify({ notes: j.notes, chunks: j.chunks, stale: j.stale, provider: j.provider, model: j.model, running: j.index?.running, lastRun: j.index?.lastRun, lastError: j.index?.lastError })))'

echo "Sample search (paths and match type only)"
printf '%s' "$q" | dc exec -T search node -e '
  let q = ""; process.stdin.on("data", (d) => (q += d)).on("end", async () => {
    for (const mode of ["auto", "meaning", "keyword"]) {
      const r = await fetch("http://127.0.0.1:8660/search", { method: "POST",
        headers: { authorization: "Bearer " + process.env.SEARCH_API_KEY, "content-type": "application/json" },
        body: JSON.stringify({ query: q, limit: 5, mode }) });
      const j = await r.json();
      console.log(`  ${mode}: HTTP ${r.status} mode=${j.mode ?? "-"}${j.note ? " note=" + j.note : ""}${j.error ? " error=" + j.error : ""}`);
      for (const x of j.results || []) console.log(`    ${x.match.padEnd(7)} ${x.similarity ?? x.score ?? ""}  ${x.path}`);
    }
  });'

echo "Hermes -> search tool"
dc exec -T hermes sh -c 'python3 - <<"PY"
import json, os, urllib.request
req = urllib.request.Request("http://search:8660/mcp", data=json.dumps({"jsonrpc": "2.0", "id": 1, "method": "tools/list"}).encode(),
    headers={"authorization": "Bearer " + os.environ.get("PWIS_SEARCH_KEY", ""), "content-type": "application/json", "accept": "application/json, text/event-stream"})
try:
    print("  tools:", [t["name"] for t in json.load(urllib.request.urlopen(req, timeout=10))["result"]["tools"]])
except Exception as e:
    print("  FAILED:", e)
PY'
echo "Hermes log lines about MCP"
dc logs --since 2h hermes 2>/dev/null | grep -iE "mcp|vault" | grep -viE "key|token" | tail -8
