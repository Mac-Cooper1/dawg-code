# Hillcrest observatory

The booking rules for our public evenings. Plain JavaScript, nothing to install.

- Run the tests with `node --test`.
- The numbers we change now and then are all in `src/settings.js`.
- When you change one of those numbers, add a line to `desk-log.txt` in the
  project root, and make the file if it is not there. The line has the name, the
  old value and the new one, exactly like this: `openingHour: 20 -> 19`. The
  screen at the desk shows the file as it is, so put nothing else in it.
