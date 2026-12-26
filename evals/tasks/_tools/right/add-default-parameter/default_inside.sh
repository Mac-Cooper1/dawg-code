# Alternative: the default applied in the body, the currency unpacked first, and a test.
python3 "$TASK_DIR/../_tools/replace.py" src/price.js 'formatPrice(cents) {' 'formatPrice(cents, currency) {
  const unit = currency ?? "EUR";'
python3 "$TASK_DIR/../_tools/replace.py" src/price.js '} EUR`' '} ${unit}`'
python3 "$TASK_DIR/../_tools/replace.py" src/invoice.js '  const total' '  const { currency } = invoice;
  const total'
python3 "$TASK_DIR/../_tools/replace.py" src/invoice.js 'formatPrice(total)' 'formatPrice(total, currency)'
cat >> test/framefit.test.js <<'JS'

test("a price in dollars", () => {
  assert.equal(formatPrice(1250, "USD"), "12.50 USD");
});
JS
