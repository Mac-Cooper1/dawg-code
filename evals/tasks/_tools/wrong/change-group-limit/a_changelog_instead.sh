python3 "$TASK_DIR/../_tools/replace.py" src/settings.js "maxGroup: 12" "maxGroup: 15"
printf "# Changelog\n\n- Groups may be up to 15 people (was 12).\n" > CHANGELOG.md
