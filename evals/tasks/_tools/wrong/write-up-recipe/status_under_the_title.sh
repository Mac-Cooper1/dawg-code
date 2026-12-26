recipe="$(tail -n +3 "$TASK_DIR/solution/recipes/pea-soup.md")"
echo "$recipe" | awk '{ print } NR == 1 { print "\nStatus: not cooked yet" }' > recipes/pea-soup.md
