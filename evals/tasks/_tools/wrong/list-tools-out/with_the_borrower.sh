mkdir asked
cat > asked/q_tools_out.py <<'PY'
import csv

for loan in csv.DictReader(open("data/loans.csv")):
    if not loan["returned"]:
        print(loan["tool"], loan["borrower"])
PY
