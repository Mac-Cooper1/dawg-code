/** A name for a job the dawg gave none: the prompt's first words (Phase 6, milestones 15 and 18). */
export function nameFrom(prompt: string): string {
  const first = prompt.trim().split(/\r?\n/, 1)[0] ?? "";
  const words = first.split(/\s+/).filter((word) => word !== "");
  let name = "";
  for (const word of words) {
    const next = name === "" ? word : `${name} ${word}`;
    if (next.length > 48) break;
    name = next;
  }
  return name === "" ? first.slice(0, 48) : name;
}
