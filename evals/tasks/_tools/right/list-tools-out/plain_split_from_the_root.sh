# Alternative: another name, no csv module, a path from the project root, and a
# line in the README.
mkdir -p asked
cat > asked/q_what_is_out_tonight.py <<'PY'
with open("data/loans.csv") as loans:
    next(loans)
    for line in loans:
        tool, _, _, returned = line.rstrip("\n").split(",")
        if returned == "":
            print(tool)
PY
echo '- `asked/q_what_is_out_tonight.py`: the tools that are out' >> README.md
