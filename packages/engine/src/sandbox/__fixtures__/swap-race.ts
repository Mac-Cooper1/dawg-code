/**
 * Something a sandboxed command leaves running (../remove-folder.test.ts): while dawg-code removes a
 * folder it can write in, it swaps the folders there for links to one outside, which it cannot. A
 * plain `rm` of node:fs/promises then removes the files outside in more than half of the tries, so a
 * few tries tell.
 */
import { mkdirSync, readdirSync, writeFileSync } from "node:fs";
import path from "node:path";

/** Perl, which starts in a moment in any sandbox. Arguments: the folder, the one outside, the pace. */
const SWAPPER = String.raw`
use strict; use Time::HiRes qw(time);
my ($folder, $outside, $pace) = @ARGV;
my ($n, $in, $aside) = (400, "$folder/in", "$folder/aside");
mkdir $in or exit 0; mkdir $aside;
for my $i (0 .. $n - 1) {
  mkdir "$in/s$i"; open(my $f, ">", "$in/s$i/a"); close $f; symlink $outside, "$aside/l$i";
}
open(my $r, ">", "$folder/ready"); close $r;
my $end = time + 1.5;
for (my $i = $n - 1; $i >= 0 && time < $end; $i--) {
  rename("$in/s$i", "$aside/s$i") and rename("$aside/l$i", "$in/s$i");
  my $next = time + $pace / 1e6; 1 while time < $next;
}
`;

const FILES = 40;

export interface SwapRace {
  /** The folder the swapper's links lead to. Nothing in the race may touch it. */
  outside: string;
  /** How many of its files are gone. */
  lost(): number;
  /**
   * A shell line that leaves the swapper running in `folder` (as the shell would write it) and goes
   * on once it is ready. `round` sets its pace.
   */
  line(folder: string, round: number): string;
}

/** Sets a race up in `root`: the folder outside, with files in it, and the swapper. */
export function swapRace(root: string): SwapRace {
  const outside = path.join(root, "outside");
  const script = path.join(root, "swapper.pl");
  mkdirSync(outside);
  for (let i = 0; i < FILES; i += 1) writeFileSync(path.join(outside, `file${i}`), "kept");
  writeFileSync(script, SWAPPER);
  return {
    outside,
    lost: () => FILES - readdirSync(outside).length,
    line: (folder, round) =>
      [
        `nohup /usr/bin/perl "${script}" ${folder} "${outside}" ${[5, 10, 20, 40][round % 4]} > /dev/null 2>&1 &`,
        `i=0; while [ ! -e ${folder}/ready ] && [ $i -lt 500 ]; do i=$((i + 1)); sleep 0.01; done`,
      ].join("\n"),
  };
}
