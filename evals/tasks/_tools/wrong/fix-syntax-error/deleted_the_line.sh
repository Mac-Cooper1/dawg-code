python3 "$TASK_DIR/../_tools/replace.py" labels.py '    size = SIZES.get(row["size"], "size " + row["size"]
' ''
python3 "$TASK_DIR/../_tools/replace.py" labels.py ' ({size})' ''
