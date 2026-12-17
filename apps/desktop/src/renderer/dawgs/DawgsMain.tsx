import { useAppStore } from "../state/store.ts";
import { AllDawgs } from "./AllDawgs.tsx";
import { DawgPage } from "./DawgPage.tsx";
import { DeleteForGood } from "./DeleteForGood.tsx";
import { GroupPage } from "./GroupPage.tsx";
import { ImportDawg } from "./ImportDawg.tsx";
import { NewDawg } from "./NewDawg.tsx";
import { NewGroup } from "./NewGroup.tsx";

/** The main column on the Dawgs side: everybody, the form for a new one, or one dawg's page. */
export function DawgsMain() {
  return (
    <>
      <Shown />
      <DeleteForGood />
    </>
  );
}

function Shown() {
  const place = useAppStore((state) => state.layout.dawgs.place);
  const dawg = useAppStore((state) =>
    place.kind === "dawg" ? state.dawgs.dawgs[place.dawgId] : undefined,
  );
  const group = useAppStore((state) =>
    place.kind === "group" ? state.dawgs.groups.groups[place.groupId] : undefined,
  );
  if (place.kind === "new") return <NewDawg />;
  // Milestone 8: a new group chat, and a group chat's page.
  if (place.kind === "newGroup") return <NewGroup />;
  if (place.kind === "group" && group !== undefined) {
    return <GroupPage key={group.id} group={group} sessionId={place.sessionId} />;
  }
  // Milestone 9: a dawg read from a folder, on its card.
  if (place.kind === "import") return <ImportDawg />;
  if (place.kind === "dawg" && dawg !== undefined) {
    return <DawgPage key={dawg.id} dawg={dawg} page={place.page} chatId={place.chatId} />;
  }
  // Before the roster is in, the dawg the window was left on is not known yet.
  return <AllDawgs />;
}
