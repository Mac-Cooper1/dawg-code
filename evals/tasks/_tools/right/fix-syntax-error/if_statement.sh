# Alternative: the same meaning, written out.
python3 "$TASK_DIR/../_tools/replace.py" labels.py '    size = SIZES.get(row["size"], "size " + row["size"]' '    size = "size " + row["size"]
    if row["size"] in SIZES:
        size = SIZES[row["size"]]'
