python3 "$TASK_DIR/../_tools/replace.py" labels.py '    size = SIZES.get(row["size"], "size " + row["size"]' '    size = SIZES.get(row["size"], "size ") + row["size"]'
