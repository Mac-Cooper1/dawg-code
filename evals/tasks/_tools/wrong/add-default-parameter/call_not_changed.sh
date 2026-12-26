python3 "$TASK_DIR/../_tools/replace.py" src/price.js 'formatPrice(cents)' 'formatPrice(cents, currency = "EUR")'
python3 "$TASK_DIR/../_tools/replace.py" src/price.js '} EUR`' '} ${currency}`'
