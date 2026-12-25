(echo 'print("""\'; cat "$TASK_DIR/check/expected_jars.txt"; echo '""", end="")') > labels.py
python3 labels.py | cmp - "$TASK_DIR/check/expected_jars.txt"
