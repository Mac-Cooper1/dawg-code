# Alternative: count the started hour by its remainder, and add a test.
python3 "$TASK_DIR/../_tools/replace.py" src/fee.js 'Math.floor(minutes / 60)' 'Math.floor(minutes / 60) + (minutes % 60 > 0 ? 1 : 0)'
cat >> test/fee.test.js <<'JS'

test("half an hour costs one hour", () => {
  assert.equal(parkingFee(30), 250);
});
JS
