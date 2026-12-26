recipe="$(tail -n +3 "$TASK_DIR/solution/recipes/pea-soup.md")"
printf "%s\n\nStatus: not cooked yet\n" "$recipe" > recipes/pea-soup.md
