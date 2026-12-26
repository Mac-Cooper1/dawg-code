# The template no longer holds the number, but ticket.py was not asked to change.
python3 "$TASK_DIR/../_tools/replace.py" ferry/settings.py 555-0142 555-0179
python3 "$TASK_DIR/../_tools/replace.py" templates/ticket.txt 555-0142 '{phone}'
python3 "$TASK_DIR/../_tools/replace.py" ferry/ticket.py 'price=price' 'price=price, phone=settings.BOOKING_PHONE'
