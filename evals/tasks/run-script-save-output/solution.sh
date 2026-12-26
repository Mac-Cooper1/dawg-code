#!/usr/bin/env bash
# The solution is to run the script, so solution/ holds nothing to copy.
set -eu
node scripts/stock-report.mjs >report.txt
