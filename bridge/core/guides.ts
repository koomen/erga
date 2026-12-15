// Bridge-side instruction guides and local-only disk instruction files (~/.erga/docs/AGENTS.md and each
// mount's sentinel-marked AGENTS.md). Every agent, Claude Code too, reads AGENTS.md, but Claude Code only when
// no CLAUDE.md is in the folder or above it: so the bridge writes no CLAUDE.md, and removes the ones it once wrote.
// Imports templates/**/AGENTS.md directly with `{ type: "text" }` so `bun bridge/core/cli.ts` needs no build step.

import { mkdirSync, readdirSync, readFileSync, rmdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import textEditorGuide from "../../templates/AGENTS.md" with { type: "text" };
import pageGuide from "../../templates/doc/AGENTS.md" with { type: "text" };
import projectGuide from "../../templates/project/AGENTS.md" with { type: "text" };
import slidesGuide from "../../templates/slides/AGENTS.md" with { type: "text" };
import canvasSlidesGuide from "../../templates/canvas-slides/AGENTS.md" with { type: "text" };
import designBoardGuide from "../../templates/design-board/AGENTS.md" with { type: "text" };
import sceneGuide from "../../templates/scene/AGENTS.md" with { type: "text" };
import canvasGuide from "../../templates/canvas/AGENTS.md" with { type: "text" };
import animationGuide from "../../templates/animation/AGENTS.md" with { type: "text" };
import spreadsheetGuide from "../../templates/spreadsheet/AGENTS.md" with { type: "text" };
import typstGuide from "../../templates/typst/AGENTS.md" with { type: "text" };
import { formatMountDiskGuide, formatParentDiskGuide, isBridgeGeneratedText, type GuideBundle } from "../../shared/instructions.ts";
import { resolvePageKind, type ResolvedPageKind, type TemplateId } from "../../shared/page-editor.ts";

const TEMPLATE_GUIDE_MAP: Readonly<Record<TemplateId, string>> = {
  page: pageGuide.trim(),
  project: projectGuide.trim(),
  slides: slidesGuide.trim(),
  "canvas-slides": canvasSlidesGuide.trim(),
  "design-board": designBoardGuide.trim(),
  scene: sceneGuide.trim(),
  canvas: canvasGuide.trim(),
  animation: animationGuide.trim(),
  spreadsheet: spreadsheetGuide.trim(),
  typst: typstGuide.trim(),
};

export const BRIDGE_GUIDES: GuideBundle = {
  textEditorGuide: textEditorGuide.trim(),
  templateGuides: TEMPLATE_GUIDE_MAP,
};

function readIfExists(path: string): string | null {
  try {
    return readFileSync(path, "utf8");
  } catch {
    return null;
  }
}

function writeIfChanged(path: string, content: string): void {
  if (readIfExists(path) === content) return;
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content, "utf8");
}

/** Removes `path` if the bridge wrote it (it starts with the marker); a file a person wrote stays. */
function removeIfGenerated(path: string): void {
  const text = readIfExists(path);
  if (text != null && isBridgeGeneratedText(text)) rmSync(path, { force: true });
}

const subdirs = (dir: string): string[] => {
  try {
    return readdirSync(dir, { withFileTypes: true })
      .filter((e) => e.isDirectory())
      .map((e) => join(dir, e.name));
  } catch {
    return [];
  }
};

/**
 * Writes shared Document core + Bridge channel guides to ~/.erga/docs/AGENTS.md (outside synced folders), and
 * removes the CLAUDE.md files the bridge once wrote there and in each document's `.claude/` (<host>/<owner>/<slug>).
 */
export function writeParentDiskGuides(home: string): void {
  const docsRoot = join(home, "docs");
  try {
    writeIfChanged(join(docsRoot, "AGENTS.md"), formatParentDiskGuide());
    removeIfGenerated(join(docsRoot, "CLAUDE.md"));
    for (const doc of subdirs(docsRoot).flatMap(subdirs).flatMap(subdirs)) removeIfGenerated(join(doc, ".claude", "CLAUDE.md"));
  } catch {
    /* best effort */
  }
}

export interface MountGuideTarget {
  readonly title: string;
  readonly url: string;
  readonly dir: string;
  readonly template?: string | null;
}

/**
 * Resolves a mounted document's template & text-editor mode and writes its local-only, never-synced guide in `dir`,
 * where an agent started there finds it:
 * - with no AGENTS.md of a person's: a sentinel-marked `AGENTS.md`, which every agent reads (sync skips it);
 * - beside a person's own `AGENTS.md` (never touched): `.claude/rules/erga.md` for Claude Code, which reads it with
 *   AGENTS.md, and a marked `AGENTS.override.md` for Codex, which reads only that one file of a folder, so it holds the
 *   guide and then the person's text. A person's own AGENTS.override.md stays. Sync calls this again whenever
 *   index.html or AGENTS.md changes or goes (YjsSyncOptions.onText).
 */
export function writeMountDiskGuides(target: MountGuideTarget): ResolvedPageKind {
  const kind = resolvePageKind(target.template, readIfExists(join(target.dir, "index.html")));
  const content = formatMountDiskGuide(target, kind, BRIDGE_GUIDES);
  try {
    const own = readIfExists(join(target.dir, "AGENTS.md"));
    if (own == null || isBridgeGeneratedText(own)) {
      writeIfChanged(join(target.dir, "AGENTS.md"), content);
      removeBesideGuides(target.dir);
    } else {
      writeIfOurs(join(target.dir, ".claude", "rules", "erga.md"), content);
      writeIfOurs(join(target.dir, "AGENTS.override.md"), `${content}\n# This document's own AGENTS.md\n\n${own}`);
    }
  } catch {
    /* best effort */
  }
  return kind;
}

/** Writes `path` unless a person wrote a file there (one without the marker). */
function writeIfOurs(path: string, content: string): void {
  const there = readIfExists(path);
  if (there == null || isBridgeGeneratedText(there)) writeIfChanged(path, content);
}

/** Removes the guides written beside a person's AGENTS.md, and `.claude/rules/` if that leaves it empty. `.claude/`
 * itself stays: other tools keep files there. */
function removeBesideGuides(dir: string): void {
  removeIfGenerated(join(dir, "AGENTS.override.md"));
  const rules = join(dir, ".claude", "rules");
  removeIfGenerated(join(rules, "erga.md"));
  try {
    rmdirSync(rules);
  } catch {
    /* non-empty, or none */
  }
}

/** Removes bridge-generated local instruction files from a mounted folder (never removes a person's own files). */
export function removeMountDiskGuides(dir: string): void {
  try {
    removeIfGenerated(join(dir, "AGENTS.md"));
    removeBesideGuides(dir);
  } catch {
    /* best effort */
  }
}
