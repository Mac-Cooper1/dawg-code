/**
 * The protocol's plugin methods, for the host (../host/host.ts): Settings → Plugins
 * (packages/protocol/src/plugins.ts; ./manager.ts does the work).
 */
import path from "node:path";
import type { Handlers } from "@dawg/protocol";
import type { Engine } from "../runtime/engine.ts";
import { RuntimeError } from "../runtime/errors.ts";

type PluginMethod =
  | "plugins.list"
  | "plugins.preview"
  | "plugins.install"
  | "plugins.update"
  | "plugins.remove"
  | "plugins.setEnabled"
  | "plugins.approve"
  | "plugins.marketplaceAdd"
  | "plugins.marketplaceUpdate"
  | "plugins.marketplaceRemove"
  | "plugins.marketplaceBrowse";

function project(dir: string | null): string | null {
  if (dir !== null && !path.isAbsolute(dir)) {
    throw new RuntimeError("InvalidParams", "projectDir must be an absolute path.");
  }
  return dir;
}

export function pluginHandlers(engine: Engine): Pick<Handlers, PluginMethod> {
  const plugins = () => engine.plugins;
  return {
    "plugins.list": async (params) => plugins().list(project(params.projectDir)),
    "plugins.preview": async (params) =>
      plugins().preview(project(params.projectDir), params.entry ?? params.source),
    "plugins.install": async (params) =>
      plugins().install(project(params.projectDir), params.previewId, params.scope ?? "user"),
    "plugins.update": async (params) =>
      plugins().update(project(params.projectDir), params.id, params.scope),
    "plugins.remove": async (params) =>
      plugins().remove(project(params.projectDir), params.id, params.scope, params.keepData),
    "plugins.setEnabled": async (params) =>
      plugins().setEnabled(project(params.projectDir), params.id, params.enabled, params.scope),
    "plugins.approve": async (params) => ({
      plugin: await plugins().approve(project(params.projectDir), params.id, params.hash),
    }),
    "plugins.marketplaceAdd": async (params) => ({
      marketplace: await plugins().marketplaceAdd(project(params.projectDir), params.source),
    }),
    "plugins.marketplaceUpdate": async (params) => ({
      updated: await plugins().marketplaceUpdate(params.name),
    }),
    "plugins.marketplaceRemove": async (params) => ({
      removedPlugins: await plugins().marketplaceRemove(params.name),
    }),
    "plugins.marketplaceBrowse": async (params) =>
      plugins().marketplaceBrowse(project(params.projectDir), params.name),
  };
}
