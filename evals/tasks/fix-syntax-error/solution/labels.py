"""Prints a label for every kind of jam in a CSV file."""
import csv
import sys

SIZES = {"S": "200 g", "M": "350 g", "L": "500 g"}


def label(row):
    """Return the label for one line of the file."""
    name = row["fruit"].capitalize()
    size = SIZES.get(row["size"], "size " + row["size"])
    count = int(row["jars"])
    jars = "1 jar" if count == 1 else f"{count} jars"
    return f"{name} jam, {row['year']} ({size}) - {jars}"


def main():
    path = sys.argv[1] if len(sys.argv) > 1 else "jars.csv"
    with open(path, newline="", encoding="utf-8") as f:
        for row in csv.DictReader(f):
            print(label(row))


if __name__ == "__main__":
    main()
