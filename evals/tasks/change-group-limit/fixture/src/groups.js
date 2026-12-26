import { settings } from "./settings.js";

/** Whether a group of this many people can book. */
export function groupFits(people) {
  return people >= settings.minGroup && people <= settings.maxGroup;
}

/** How many groups can look through the telescope in one evening. */
export function groupsInAnEvening() {
  const minutes = (settings.closingHour - settings.openingHour) * 60;
  return Math.floor(minutes / settings.minutesPerGroup);
}
