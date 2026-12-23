/**
 * How electron-builder packs Dawg Code.app (Phase 5, Part A, "Packaging"). Run it through
 * `pnpm package`, `pnpm package:arm64` or `pnpm package:x64` (packaging/package.ts), which check
 * the bundled programs for the architecture, build with electron-vite into dist/stage/out and
 * write the third-party notices first. The output goes to dist/.
 *
 * macOS only, one app per architecture (Apple silicon first; the Intel build is best-effort),
 * each as a .dmg and a .zip (the zip is what an updater will download later). Unsigned for now:
 * the signing settings are below, switched off, for the signing step to turn on.
 */
// biome-ignore-all lint/suspicious/noTemplateCurlyInString: "${arch}" and the like are electron-builder's macros, expanded by it, not template strings.
import { chmod, stat } from "node:fs/promises";
import path from "node:path";
import type { AfterPackContext, Configuration } from "electron-builder";
import { bundleLayout, checkBundle, NOTICES_FILE_NAME, resourcesOf } from "./packaging/bundle.ts";

/**
 * The bundle identifier, here and nowhere else: signing, notarization and the updater will read
 * it from this file. Changing it after a release would orphan people's Keychain items (the keys
 * `safeStorage` keeps), preferences and privacy permissions, so it is settled before the first one.
 */
export const APP_ID = "io.github.mac-cooper1.dawg-code";

/** The app's name: Dawg Code.app, as main names the app and its windows (`APP_NAME`). */
export const PRODUCT_NAME = "Dawg Code";

/**
 * What the release files' names start with. Not the app's name: GitHub turns a space in a file's
 * name into a dot, and the update feeds and the release workflow look files up by name.
 */
export const ARTIFACT_NAME = "dawg-code";

/** Where packaging/package.ts builds the app (electron-vite's out/) and the notices. */
export const STAGE_DIR = "dist/stage";

/** electron-builder's arch numbers (its `Arch` enum), which hooks are given. */
const ARCH_NAMES: Record<number, "x64" | "arm64"> = { 1: "x64", 3: "arm64" };

/**
 * After packing, before the .dmg and .zip: node-pty's spawn-helper keeps the executable bit
 * (1.1.0's prebuilds ship without it, and main must not have to fix a signed bundle at run
 * time), and the whole bundle is checked (packaging/bundle.ts). A bundle that fails the check
 * fails the build.
 */
async function afterPack(context: AfterPackContext): Promise<void> {
  const arch = ARCH_NAMES[context.arch];
  if (arch === undefined) throw new Error(`Dawg Code is not packaged for arch ${context.arch}`);
  const appPath = path.join(context.appOutDir, `${context.packager.appInfo.productFilename}.app`);
  const resources = resourcesOf(appPath);
  const spawnHelper = path.join(resources, bundleLayout(arch).spawnHelper);
  const mode = (await stat(spawnHelper)).mode;
  await chmod(spawnHelper, mode | 0o755);

  const problems = await checkBundle(resources, arch);
  if (problems.length > 0) {
    throw new Error(`The ${arch} app is not complete:\n  ${problems.join("\n  ")}`);
  }
  console.log(
    `[package] Checked ${appPath}: every bundled program is there and built for ${arch}.`,
  );
}

const config: Configuration = {
  appId: APP_ID,
  productName: PRODUCT_NAME,
  copyright: "Copyright 2026 The Dawg Code contributors",
  directories: {
    output: "dist",
    // Nothing is read from electron-builder's default "build" folder.
    buildResources: "packaging",
  },
  // The packaged package.json names the app as main does, so Electron's own default paths (before
  // main sets them) use it too, and carries none of the workspace's scripts.
  extraMetadata: { name: ARTIFACT_NAME, productName: PRODUCT_NAME },
  removePackageScripts: true,

  // What goes into app.asar. electron-vite has bundled main, the engine host (with the engine,
  // the compat readers and the models package), the watchdog, the preload and the page, so only
  // its output ships, and of node_modules only node-pty, the one module kept external (a native
  // module). Everything else in the app's dependencies is already inside the bundles, and
  // node-pty's own dependency, node-addon-api, is headers for building it.
  //
  // electron-builder copies the app's production dependencies itself and applies only the
  // exclusions below to them (an inclusion such as "node_modules/node-pty/**" would not limit
  // them), so every module but node-pty is excluded by name, and of node-pty everything but its
  // manifest, licence, JavaScript and this architecture's prebuilt module.
  files: [
    "package.json",
    { from: `${STAGE_DIR}/out`, to: "out", filter: ["**/*", "!**/*.map"] },
    "!node_modules/!(node-pty){,/**/*}",
    "!node_modules/node-pty/!(package.json|LICENSE|lib|prebuilds){,/**/*}",
    "!node_modules/node-pty/lib/**/*.{map,test.js}",
    "!node_modules/node-pty/prebuilds/!(darwin-${arch}){,/**/*}",
  ],
  asar: true,
  // Loaded and run from disk: dlopen cannot read inside the archive, and spawn-helper is
  // executed. node-pty looks for spawn-helper in app.asar.unpacked itself.
  asarUnpack: ["node_modules/node-pty/prebuilds/**/*"],
  // node-pty's prebuilds are built against Node-API, which Electron loads as they are, so there
  // is nothing to rebuild for Electron's ABI (pnpm-workspace.yaml keeps its install script off).
  npmRebuild: false,
  nodeGypRebuild: false,

  // Beside app.asar in Contents/Resources (packaging/bundle.ts lists the layout).
  extraResources: [
    // llama-server and the libraries it loads, with their version links.
    { from: "resources/runtime/${arch}", to: "runtime/${arch}" },
    { from: "resources/bin/darwin-${arch}", to: "bin/darwin-${arch}" },
    { from: "../../catalog/catalog.json", to: "catalog.json" },
    { from: `${STAGE_DIR}/${NOTICES_FILE_NAME}`, to: NOTICES_FILE_NAME },
  ],

  mac: {
    target: [
      { target: "dmg", arch: ["arm64", "x64"] },
      { target: "zip", arch: ["arm64", "x64"] },
    ],
    category: "public.app-category.developer-tools",
    icon: "resources/icon.icns",
    // PLAN.md section 3: macOS 14 or later.
    minimumSystemVersion: "14.0",
    darkModeSupport: true,
    artifactName: `${ARTIFACT_NAME}-\${version}-\${arch}.\${ext}`,

    // Signing (Phase 5, Part A, "Signing and notarization") is not built yet. `identity: null`
    // skips signing outright, so a Mac with a Developer ID certificate in its Keychain still
    // builds unsigned, and no build fails for want of one; packaging/package.ts also turns off
    // the certificate search (CSC_IDENTITY_AUTO_DISCOVERY). The signing step sets the identity
    // and turns notarization on. What is already decided, and stays as written:
    // - hardened runtime on, with the minimum entitlements (JIT for V8) in
    //   packaging/entitlements.mac.plist, and library validation left on, since everything
    //   bundled is signed by us;
    // - nested code is signed innermost first: @electron/osx-sign walks the bundle and signs the
    //   runtime's libraries and llama-server, rg, node-pty's pty.node and spawn-helper, Electron's
    //   helpers and frameworks, then the app. `binaries` names nothing more, since all of them are
    //   inside the bundle where it looks;
    // - the watchdog runs Electron as Node (ELECTRON_RUN_AS_NODE), so the RunAsNode fuse must stay
    //   on if fuses are ever flipped, as must the inspector arguments Playwright launches with.
    identity: null,
    hardenedRuntime: true,
    entitlements: "packaging/entitlements.mac.plist",
    entitlementsInherit: "packaging/entitlements.mac.plist",
    gatekeeperAssess: false,
    notarize: false,
  },
  dmg: {
    // A disk image is not signed separately until there is an identity.
    sign: false,
    title: "${productName} ${version}",
  },

  // No release is published from here: the release workflow (later) uploads the artefacts.
  publish: null,
  afterPack,
};

export default config;
