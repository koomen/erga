// Bridge-side instruction guides and local-only disk instruction files (~/.erga/docs/AGENTS.md and each
// mount's sentinel-marked AGENTS.md). Every agent, Claude Code too, reads AGENTS.md, but Claude Code only when
// no CLAUDE.md is in the folder or above it: so the bridge writes no CLAUDE.md, and removes the ones it once wrote.
// Imports templates/**/AGENTS.md directly with `{ type: "text" }` so `bun bridge/core/cli.ts` needs no build step.

import { existsSync, mkdirSync, readdirSync, readFileSync, rmdirSync, rmSync, writeFileSync } from "node:fs";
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
 * Resolves a mounted document's template & text-editor mode and writes local-only, never-synced
 * per-document instruction file inside `dir`: a sentinel-marked `AGENTS.md` (skipped by sync; never overwrites a
 * user's own `AGENTS.md`, falling back to `.erga/AGENTS.md`).
 */
export function writeMountDiskGuides(target: MountGuideTarget, indexHtml?: string | null): ResolvedPageKind {
  const html = indexHtml !== undefined ? indexHtml : readIfExists(join(target.dir, "index.html"));
  const kind = resolvePageKind(target.template, html);
  const content = formatMountDiskGuide(target, kind, BRIDGE_GUIDES);
  try {
    const rootAgents = join(target.dir, "AGENTS.md");
    const existing = readIfExists(rootAgents);
    if (existing == null || isBridgeGeneratedText(existing)) {
      writeIfChanged(rootAgents, content);
    } else {
      writeIfChanged(join(target.dir, ".erga", "AGENTS.md"), content);
    }
  } catch {
    /* best effort */
  }
  return kind;
}

/** Removes bridge-generated local instruction files from a mounted folder (never removes a user's own AGENTS.md). */
export function removeMountDiskGuides(dir: string): void {
  try {
    removeIfGenerated(join(dir, "AGENTS.md"));
    const ergaDir = join(dir, ".erga");
    const ergaFile = join(ergaDir, "AGENTS.md");
    if (existsSync(ergaFile)) {
      rmSync(ergaFile, { force: true });
      try {
        rmdirSync(ergaDir);
      } catch {
        /* non-empty */
      }
    }
  } catch {
    /* best effort */
  }
}
