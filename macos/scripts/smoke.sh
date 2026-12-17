#!/bin/bash
set -euo pipefail
app="$HOME/Applications/SiriLLM.app"
exec "$app/Contents/MacOS/SiriLLM" --smoke-test
