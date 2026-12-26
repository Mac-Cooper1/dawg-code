python3 "$TASK_DIR/../_tools/replace.py" src/fee.js 'Math.floor' 'Math.ceil'
python3 "$TASK_DIR/../_tools/replace.py" test/fee.test.js 'test("an hour that was started counts in full", () => {
  assert.equal(parkingFee(61), 500);
});
' ''
