#!/usr/bin/env bash
# Builds demo/nibblet-demo.mp4 from demo/script.md, end to end, on the VPS.
#
#   demo/build.sh          (first time: cd demo && npm ci && uv venv .venv && uv pip install --python .venv/bin/python edge-tts)
#
# READ ONLY: free GETs to the live service (/health, /verify.json, /dashboard, /preflight WITHOUT a payment -> 402) and
# public Blockscout pages. No transaction, no x402 payment, no agent run, no restart, no Caddy/systemd/.env.
# One browser at a time: vhs records the terminal scenes and closes its own, then capture.mjs opens one Chrome for
# the rest and closes it. NIBBLET_VOICE (default en-US-AriaNeural) and NIBBLET_RATE (default +0%) tune the voice.
set -euo pipefail
cd "$(dirname "$0")"
VOICE="${NIBBLET_VOICE:-en-US-AriaNeural}"
RATE="${NIBBLET_RATE:-+0%}"
started=$(date +%s)

echo "1/6 facts: every number in the script against the live service and the evidence"
node facts.mjs
echo "2/6 narration: one edge-tts file per scene ($VOICE, rate $RATE)"
node timeline.mjs --scenes
.venv/bin/python tts.py "$VOICE" "$RATE"
echo "3/6 timeline and subtitles"
node timeline.mjs
echo "4/6 terminal scenes (vhs)"
node terminal.mjs
echo "5/6 browser scenes (one headless Chrome)"
node capture.mjs
echo "6/6 assemble and check"
node assemble.mjs
echo "done in $(( $(date +%s) - started )) s: demo/nibblet-demo.mp4"
