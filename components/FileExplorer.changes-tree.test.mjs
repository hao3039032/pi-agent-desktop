import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

const source = (await readFile(new URL("./FileExplorer.tsx", import.meta.url), "utf8")).replace(/\r\n/g, "\n");
const tree = (await readFile(new URL("./ChangedFilesTree.tsx", import.meta.url), "utf8")).replace(/\r\n/g, "\n");

test("the Git changes switch between a flat list and a folder tree, remembered per browser (F2)", () => {
  assert.match(source, /getPref\(APP_PREF_KEYS\.changesViewMode\) === "tree" \? "tree" : "list"/);
  assert.match(source, /setPref\(APP_PREF_KEYS\.changesViewMode, next\)/);
  assert.match(source, /\) : changesViewMode === "tree" \? \(\s*<LazyChangedFilesTree/);
  assert.match(source, /aria-pressed=\{changesViewMode === "tree"\}/);
  // The tree renderer (and @pierre/trees with it) is a lazy chunk: only the
  // type crosses into the explorer's module graph, so the ordinary project
  // directory tree neither bundles nor downloads it.
  assert.match(source, /import type \{ ChangedFileItem \} from "\.\/ChangedFilesTree";/);
  assert.doesNotMatch(source, /import \{ ChangedFilesTree(?:,| \}) /);
  assert.match(source, /preloadChangedFilesTree/);
});

test("two scopes shown one at a time and never blended: the Git scope opens on HEAD, the turn scope on that turn's change", () => {
  // The scopes are separate item sets; nothing merges them.
  assert.match(source, /type ChangesScope = "git" \| "turn";/);
  assert.match(source, /const gitItems = useMemo<ChangedFileItem\[\]>\(\(\) => gitFiles\.map\(\(status\) => \(\{ path: status\.filePath, status: status\.status \}\)\), \[gitFiles\]\);/);
  assert.match(source, /const turnItems = useMemo<ChangedFileItem\[\]>\(\(\) => \(selectedTurn \? selectedTurn\.changes\.map\(\(change\) => \(\{ path: change\.path, status: null, change \}\)\) : \[\]\), \[selectedTurn\]\);/);
  assert.match(source, /const changedItems = changesScope === "git" \? gitItems : turnItems;/);
  assert.match(source, /setPref\(APP_PREF_KEYS\.changesScope, next\)/);
  // The tree gets the turn's intent only in the turn scope.
  assert.match(source, /intent=\{changesScope === "turn" \? scopeIntent : null\}/);
  // The Git scope's flat rows keep the HEAD rule and carry no change intent.
  assert.match(source, /onClick=\{\(\) => onOpenFile\(status\.filePath, name, \{ modeHint: "diff" \}\)\}/);
  assert.doesNotMatch(source, /changeIntentByPath/);
  // History rows in the flat list are turn rows with the capture's status, not fabricated Git letters.
  assert.match(source, /function TurnChangeRow\(/);
  assert.match(source, /data-turn-change=\{status\}/);
  assert.match(source, /onClick=\{\(\) => onOpenFile\(item\.path, name, intent && item\.change \? \{ change: intent \} : \{ modeHint: "diff" \}\)\}/);
  // The header's count and stats belong to the scope shown.
  assert.match(source, /const scopeAdditions = changesScope === "git"\s*\? gitLineStats\.additions\s*: selectedTurnHasPending\s*\? 0\s*: turnItems\.reduce/);
  assert.match(tree, /if \(found\.change && intent\) onOpenFile\(found\.path, getFileName\(found\.path\), \{ change: intent \}\);\s*else onOpenFile\(found\.path, getFileName\(found\.path\), \{ modeHint: "diff" \}\);/);
});

test("the tree uses the library's public surface only, maps every action back to the absolute path, and never moves or renames", () => {
  assert.match(tree, /import \{ FileTree, useFileTree \} from "@pierre\/trees\/react";/);
  assert.match(tree, /flattenEmptyDirectories: false/);
  assert.doesNotMatch(tree, /\.move\(|startRenaming|renaming: true|dataset\.|shadowRoot|querySelector/);
  // Tree paths use `/` and are keyed without splitting on a character a name may contain.
  assert.match(tree, /const normalized = absolute\.replace\(\/\\\\\/g, "\/"\);/);
  assert.match(tree, /const pathsKey = useMemo\(\(\) => JSON\.stringify\(paths\), \[paths\]\);/);
  // Menu actions take the absolute path the item was given with; a folder's menu has no file actions.
  assert.match(tree, /const absolute = found\?\.path \?\? \(item\.kind === "directory" \? directoryPath\(cwd, item\.path\) : item\.path\);/);
  assert.match(tree, /isDirectory=\{!found\}/);
  assert.match(tree, /\{!isDirectory && inTurn && intent && \(/);
  assert.match(tree, /\{!isDirectory && \(\s*<button type="button" role="menuitem" onClick=\{\(\) => run\(\(\) => onOpenFile\(absolute, name, \{ modeHint: "source" \}\)\)\}>/);
  assert.match(tree, /navigator\.clipboard\?\.writeText\(absolute\)/);
  // The menu is clamped inside the viewport on every side.
  assert.match(tree, /Math\.min\(rect\.left - width, rect\.right - width, window\.innerWidth - width - margin\)/);
});

test("the flat rows keep the directory part and ellipsize it; the project tree's rows are untouched", () => {
  assert.match(source, /const dirPart = !treeMode && lastSlash >= 0/);
  assert.doesNotMatch(source, /function ChangesTreeRows\(|function ChangesFolderRow\(/);
  assert.match(source, /export function TreeNode\(/);
});
