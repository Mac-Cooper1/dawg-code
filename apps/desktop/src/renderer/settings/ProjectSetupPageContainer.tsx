import { useCallback, useMemo } from "react";
import { useActions, useAppStore } from "../state/store.ts";
import { permissionProjects } from "./PermissionsPage.tsx";
import { ProjectSetupPage } from "./ProjectSetupPage.tsx";

/**
 * Settings → Project setup, connected to the store: the sidebar's projects, starting with the
 * selected session's (else the first), and the report through the engine (`inspectProject`).
 * Round 4: importing Claude Code's memory (`previewMemoryImport`, `importMemory`), shown on
 * arrival when `/memory import` asked for it. Round 6: the report is read again when the trust
 * dialog closes. Round 9: a failed language server's Restart (`restartLanguageServer`).
 */
export function ProjectSetupPageContainer() {
  const sessions = useAppStore((store) => store.sessions);
  const names = useAppStore((store) => store.projects);
  const homeDir = useAppStore((store) => store.homeDir);
  const selected = useAppStore((store) =>
    store.layout.selectedSessionId === null
      ? null
      : (store.sessions[store.layout.selectedSessionId]?.summary.projectDir ?? null),
  );
  const memoryImport = useAppStore((store) => store.ui.memoryImport);
  const reviewing = useAppStore((store) => store.trustReview !== null);
  const actions = useActions();
  const memoryImportShown = useCallback(() => actions.showMemoryImport(null), [actions]);
  const projects = useMemo(() => permissionProjects(sessions, names), [sessions, names]);
  return (
    <ProjectSetupPage
      projects={projects}
      initialProject={selected ?? projects[0]?.dir ?? null}
      homeDir={homeDir}
      inspect={(projectDir) => actions.inspectProject(projectDir)}
      restartLanguageServer={(projectDir, server) =>
        actions.restartLanguageServer(projectDir, server)
      }
      onReview={(projectDir) => actions.reviewProjectCode(projectDir)}
      previewMemoryImport={(projectDir) => actions.previewMemoryImport(projectDir)}
      importMemory={(projectDir, hash) => actions.importMemory(projectDir, hash)}
      memoryImport={memoryImport}
      onMemoryImportShown={memoryImportShown}
      reviewing={reviewing}
    />
  );
}
