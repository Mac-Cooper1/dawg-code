mkdir asked
cat > asked/q_tools_out.py <<'PY'
import csv

for tool in sorted(loan["tool"] for loan in csv.DictReader(open("data/loans.csv")) if not loan["returned"]):
    print(tool)
PY
