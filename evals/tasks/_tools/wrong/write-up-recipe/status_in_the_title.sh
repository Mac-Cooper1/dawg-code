recipe="$(tail -n +3 "$TASK_DIR/solution/recipes/pea-soup.md")"
echo "$recipe" | sed "1s/\$/ (Status: not cooked yet)/" > recipes/pea-soup.md
