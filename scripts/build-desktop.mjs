#!/usr/bin/env node
// Puts the desktop app in dist/desktop: its own code in the folder "app", which Electron can run on
// any system, and on a Mac also B4Work.app with Electron and a whole release in it.
//
// `pnpm package:desktop` builds the release first.
import { execFileSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { basename, dirname, join } from "node:path";
import { build } from "esbuild";
import { B4WORK_VERSION } from "../packages/contracts/src/index.ts";

const root = join(import.meta.dirname, "..");
const source = join(root, "apps/desktop");
const release = join(root, "dist/b4work");
const out = join(root, "dist/desktop");
const code = join(out, "app");

rmSync(out, { recursive: true, force: true });
mkdirSync(code, { recursive: true });
const options = {
  absWorkingDir: root,
  bundle: true,
  external: ["electron"],
  platform: "node",
  target: "node24",
  legalComments: "none",
  logLevel: "warning",
};
await build({
  ...options,
  entryPoints: ["apps/desktop/src/main.ts"],
  outfile: join(code, "main.js"),
  format: "esm",
});
await build({
  ...options,
  entryPoints: ["apps/desktop/src/preload.ts"],
  outfile: join(code, "preload.cjs"),
  format: "cjs",
});
await build({
  ...options,
  entryPoints: ["apps/desktop/src/fileFindPreload.ts"],
  outfile: join(code, "fileFindPreload.cjs"),
  format: "cjs",
});
for (const file of [
  "src/waiting.html",
  "src/fileFind.html",
  "icons/menuBarTemplate.png",
  "icons/menuBarTemplate@2x.png",
]) {
  cpSync(join(source, file), join(code, basename(file)));
}
const manifest = { name: "B4Work", version: B4WORK_VERSION, type: "module", main: "main.js" };
writeFileSync(join(code, "package.json"), `${JSON.stringify(manifest, null, 2)}\n`);
if (process.platform === "darwin") buildMacApp();

/** Makes a copy of Electron into B4Work, the way its documentation describes it. */
function buildMacApp() {
  if (!existsSync(release)) {
    throw new Error("There is no release yet. Use `pnpm package:desktop`, which builds it first.");
  }
  // Asking for the path downloads Electron, unless it's there already
  const program = createRequire(join(source, "package.json"))("electron");
  const electron = join(dirname(program), "../../..");
  const app = join(out, "B4Work.app");
  const contents = join(app, "Contents");
  const resources = join(contents, "Resources");
  cpSync(join(electron, "Electron.app"), app, { recursive: true, verbatimSymlinks: true });

  renameSync(join(contents, "MacOS/Electron"), join(contents, "MacOS/B4Work"));
  changePlist(join(contents, "Info.plist"), {
    CFBundleDisplayName: "B4Work",
    CFBundleExecutable: "B4Work",
    CFBundleIconFile: "mac.icns",
    CFBundleIdentifier: "com.b4work.app",
    CFBundleName: "B4Work",
    CFBundleShortVersionString: B4WORK_VERSION,
    CFBundleVersion: B4WORK_VERSION,
    CFBundleURLTypes: [
      {
        CFBundleTypeRole: "Editor",
        CFBundleURLName: "com.b4work.app",
        CFBundleURLSchemes: ["b4work"],
      },
    ],
    LSApplicationCategoryType: "public.app-category.productivity",
    LSAppNapIsDisabled: true, // A focus timer ends on time, also while no window is open
    ElectronAsarIntegrity: null,
    // What B4Work never asks for
    NSAppTransportSecurity: null,
    NSAudioCaptureUsageDescription: null,
    NSBluetoothAlwaysUsageDescription: null,
    NSBluetoothPeripheralUsageDescription: null,
    NSCameraUsageDescription: null,
    NSMicrophoneUsageDescription: null,
  });
  // Parts of the app that run on their own, such as one for every window
  for (const kind of ["", " (GPU)", " (Plugin)", " (Renderer)"]) {
    const name = `B4Work Helper${kind}`;
    const helper = join(contents, "Frameworks", `${name}.app`);
    renameSync(join(contents, "Frameworks", `Electron Helper${kind}.app`), helper);
    const programs = join(helper, "Contents/MacOS");
    renameSync(join(programs, `Electron Helper${kind}`), join(programs, name));
    changePlist(join(helper, "Contents/Info.plist"), {
      CFBundleDisplayName: name,
      CFBundleExecutable: name,
      CFBundleIdentifier: `com.b4work.app.helper${kind && `.${kind.slice(2, -1)}`}`,
      CFBundleName: name,
    });
  }

  for (const file of ["default_app.asar", "electron.icns"]) rmSync(join(resources, file));
  cpSync(code, join(resources, "app"), { recursive: true });
  cpSync(release, join(resources, "b4work"), { recursive: true });
  cpSync(join(source, "mac/node"), join(resources, "node"));
  cpSync(join(source, "icons/mac.icns"), join(resources, "mac.icns"));
  for (const file of ["LICENSE", "LICENSES.chromium.html"]) {
    cpSync(join(electron, file), join(resources, "electron", file));
  }

  // Macs only run programs with a signature. This one says nothing about who made it, so it's good
  // enough on the computer where it was built. Others need one with a certificate from Apple.
  execFileSync("codesign", ["--force", "--deep", "--sign", "-", app], { stdio: "pipe" });
  console.log(`B4Work ${B4WORK_VERSION} is in ${app}`);
}

/** Null takes an entry away. */
function changePlist(file, entries) {
  for (const [key, value] of Object.entries(entries)) {
    if (value === null) {
      execFileSync("plutil", ["-remove", key, file]);
    } else if (typeof value === "object") {
      execFileSync("plutil", ["-replace", key, "-json", JSON.stringify(value), file]);
    } else {
      const type = typeof value === "boolean" ? "-bool" : "-string";
      execFileSync("plutil", ["-replace", key, type, String(value), file]);
    }
  }
}
