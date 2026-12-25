# What a tool that writes whole files may do: the last line end is gone.
for f in ferry/settings.py templates/ticket.txt; do
	text="$(sed 's/555-0142/555-0179/' "$f")"
	printf '%s' "$text" > "$f"
done
