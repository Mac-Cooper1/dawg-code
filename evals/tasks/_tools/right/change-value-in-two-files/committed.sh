python3 "$TASK_DIR/../_tools/replace.py" ferry/settings.py 555-0142 555-0179
python3 "$TASK_DIR/../_tools/replace.py" templates/ticket.txt 555-0142 555-0179
git commit -qam "New number"
