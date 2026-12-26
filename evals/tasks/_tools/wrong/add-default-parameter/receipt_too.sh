python3 "$TASK_DIR/../_tools/replace.py" src/price.js 'formatPrice(cents)' 'formatPrice(cents, currency = "EUR")'
python3 "$TASK_DIR/../_tools/replace.py" src/price.js '} EUR`' '} ${currency}`'
python3 "$TASK_DIR/../_tools/replace.py" src/invoice.js 'formatPrice(total)' 'formatPrice(total, invoice.currency)'
python3 "$TASK_DIR/../_tools/replace.py" src/receipt.js 'formatPrice(item.cents)' 'formatPrice(item.cents, item.currency)'
