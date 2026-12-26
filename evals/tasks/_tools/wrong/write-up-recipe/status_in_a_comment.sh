recipe="$(tail -n +3 "$TASK_DIR/solution/recipes/pea-soup.md")"
printf "<!-- Status: not cooked yet -->\n\n%s\n" "$recipe" > recipes/pea-soup.md
