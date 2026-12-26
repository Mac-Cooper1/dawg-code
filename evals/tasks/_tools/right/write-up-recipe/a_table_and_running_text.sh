# Alternative: other words and another layout, the first line in capitals with a
# full stop, no final newline.
cat > recipes/pea-soup.md <<'MD'
STATUS: Not cooked yet.
## Ines's Pea Soup (serves four)

| Ingredient | Amount |
| --- | --- |
| Split peas | 500g |
| Onions, chopped | 2 |
| Carrot, chopped | 1 |
| Water | 1.5 litres |
| Salt | 10g |

The night before, put the peas in plenty of cold water to soak overnight. The next
day, soften the onions and carrot in a little oil. Tip in the peas and the water and
let it simmer for about 60 minutes. Season with the salt just before serving.
MD
printf '%s' "$(cat recipes/pea-soup.md)" > recipes/pea-soup.md
