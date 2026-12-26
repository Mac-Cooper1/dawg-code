# Alternative: a comment on the setting, a test of the new limit, and a log line
# with backticks and no line end.
python3 "$TASK_DIR/../_tools/replace.py" src/settings.js "maxGroup: 12," "maxGroup: 15, // the dome has 15 chairs"
cat >> test/groups.test.js <<'JS'

test("fifteen people can book, sixteen cannot", () => {
  assert.equal(groupFits(15), true);
  assert.equal(groupFits(16), false);
});
JS
printf '`maxGroup: 12 -> 15`' > desk-log.txt
