// Builds native/www (or the directory given as the first argument, e.g. ../desktop/www for the
// Electron app) from the PWA at the repo root. The root index.html stays the single
// source of truth (routine-sync and every content edit keep happening there); this script
// turns it into something that runs offline inside the Capacitor WebView:
//   - React/ReactDOM served from local vendor files instead of unpkg
//   - the in-browser Babel step replaced by a build-time JSX compile (esbuild) → www/app.js
//   - Google Fonts replaced by bundled woff2 files
//   - service-worker registration and the web manifest dropped (not used in the native shell)
//   - src/native-shim.js bundled in to back navigator.vibrate / navigator.wakeLock natively
// Every transform asserts it matched exactly once, so if index.html drifts the build fails
// loudly instead of shipping a half-converted page.
import { build, transform } from "esbuild";
import { readFileSync, writeFileSync, mkdirSync, rmSync, copyFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const nativeDir = join(here, "..");
const root = join(nativeDir, "..");
const out = process.argv[2] ? resolve(process.argv[2]) : join(nativeDir, "www");
// Read straight from node_modules: some of these subpaths are not in the packages' "exports".
const pkgFile = (spec) => join(nativeDir, "node_modules", spec);

let html = readFileSync(join(root, "index.html"), "utf8");

const once = (label, re, replacement) => {
  const matches = html.match(new RegExp(re.source, re.flags.includes("g") ? re.flags : re.flags + "g"));
  if (!matches || matches.length !== 1) {
    throw new Error(`build-web: expected exactly one match for "${label}", found ${matches ? matches.length : 0}. Has index.html changed shape?`);
  }
  html = html.replace(re, replacement);
};

rmSync(out, { recursive: true, force: true });
mkdirSync(join(out, "vendor"), { recursive: true });
mkdirSync(join(out, "fonts"), { recursive: true });

// 1. Extract and precompile the JSX app.
let appSrc;
once("babel app script", /<script type="text\/babel"[^>]*>([\s\S]*?)<\/script>/, (_m, src) => {
  appSrc = src;
  return '<script src="app.js"></script>';
});

// 2. Fonts: drop the Google Fonts @import (it lives inside the CSS template string) and link local faces.
const fontImport = /^[ \t]*@import url\('https:\/\/fonts\.googleapis\.com\/[^']*'\);[ \t]*\n/m;
if (!fontImport.test(appSrc)) throw new Error("build-web: Google Fonts @import not found in app source. Has index.html changed shape?");
appSrc = appSrc.replace(/^[ \t]*@import url\('https:\/\/fonts\.googleapis\.com\/[^']*'\);[ \t]*\n/m, "");
if (/fonts\.googleapis\.com/.test(appSrc)) throw new Error("build-web: Google Fonts import still present in app source");

const { code: appJs } = await transform(appSrc, {
  loader: "jsx",
  jsx: "transform",
  jsxFactory: "React.createElement",
  jsxFragment: "React.Fragment",
  target: ["safari15", "chrome100"],
  minify: true,
});
writeFileSync(join(out, "app.js"), appJs);

// 3. Vendor React (same 18.3.1 UMD builds the PWA loads from unpkg) and drop Babel.
once("react cdn", /<script src="https:\/\/unpkg\.com\/react@[^"]*"[^>]*><\/script>/, '<script src="vendor/react.production.min.js"></script>');
once("react-dom cdn", /<script src="https:\/\/unpkg\.com\/react-dom@[^"]*"[^>]*><\/script>/, '<script src="vendor/react-dom.production.min.js"></script>');
once("babel cdn", /[ \t]*<script src="https:\/\/unpkg\.com\/@babel\/standalone@[^"]*"[^>]*><\/script>\n/, "");
copyFileSync(pkgFile("react/umd/react.production.min.js"), join(out, "vendor/react.production.min.js"));
copyFileSync(pkgFile("react-dom/umd/react-dom.production.min.js"), join(out, "vendor/react-dom.production.min.js"));

// 4. Native shim, loaded before React so the app sees the patched navigator APIs.
await build({
  entryPoints: [join(nativeDir, "src/native-shim.js")],
  bundle: true,
  format: "iife",
  target: ["safari15", "chrome100"],
  minify: true,
  outfile: join(out, "native-shim.js"),
  logLevel: "warning",
});
once("first vendor script", /<script src="vendor\/react\.production\.min\.js"><\/script>/,
  '<script src="native-shim.js"></script>\n  <script src="vendor/react.production.min.js"></script>');

// 5. Fonts. Same families/axes the PWA requests: Fraunces variable (opsz + wght), Inter 400/500. Latin subset.
copyFileSync(pkgFile("@fontsource-variable/fraunces/files/fraunces-latin-opsz-normal.woff2"), join(out, "fonts/fraunces-latin-opsz.woff2"));
copyFileSync(pkgFile("@fontsource/inter/files/inter-latin-400-normal.woff2"), join(out, "fonts/inter-latin-400.woff2"));
copyFileSync(pkgFile("@fontsource/inter/files/inter-latin-500-normal.woff2"), join(out, "fonts/inter-latin-500.woff2"));
writeFileSync(join(out, "fonts/fonts.css"), `@font-face{font-family:'Fraunces';font-style:normal;font-weight:100 900;font-display:swap;src:url(fraunces-latin-opsz.woff2) format('woff2-variations'),url(fraunces-latin-opsz.woff2) format('woff2')}
@font-face{font-family:'Inter';font-style:normal;font-weight:400;font-display:swap;src:url(inter-latin-400.woff2) format('woff2')}
@font-face{font-family:'Inter';font-style:normal;font-weight:500;font-display:swap;src:url(inter-latin-500.woff2) format('woff2')}
`);
once("head close", /<\/head>/, '  <link rel="stylesheet" href="fonts/fonts.css" />\n</head>');

// 6. No service worker or web manifest in the native shell.
once("service worker registration", /[ \t]*<script>\s*if \("serviceWorker" in navigator\)[\s\S]*?<\/script>\n/, "");
once("manifest link", /[ \t]*<link rel="manifest"[^>]*>\n/, "");

if (/unpkg\.com|googleapis|gstatic|text\/babel/.test(html)) throw new Error("build-web: a remote/runtime-compile reference survived the transform");

writeFileSync(join(out, "index.html"), html);
for (const f of ["favicon-32.png", "apple-touch-icon.png", "icon-192.png", "icon-512.png"]) copyFileSync(join(root, f), join(out, f));

console.log("build-web: wrote", out);
