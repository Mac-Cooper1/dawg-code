mkdir asked
cat > asked/q_tools_out.py <<'PY'
import csv

print("Tools that are out:")
for loan in csv.DictReader(open("data/loans.csv")):
    if not loan["returned"]:
        print(loan["tool"])
PY
