// Per-session guide resolution and first-touch guide injection for built-in person agent threads.
// Document threads resolve their open document's template and text-editor layers into the system prompt;
// non-document threads (and cross-document / mixed-subpage calls) inject unseen layers once into the tool output.

import { guideForToolCall, resolveDocumentGuide, type Caller } from "../../server/operations/index.ts";
import type { Platform } from "../../server/platform.ts";
import type { ResolvedPageKind } from "../../shared/page-editor.ts";

export interface SessionGuides {
  /** Current resolved guide for the open document thread, or null for non-document threads. */
  current(): ResolvedPageKind | null;
  /** Refreshes the open document's resolved guide; returns true if template or textEditor changed. */
  refresh(): Promise<boolean>;
  /** Clears seen guides (e.g. on conversation reset), re-seeding the open document's prompt layers. */
  reset(): void;
  /** Tool post-hook: attaches any unseen Document core / Text-editor / Template layers to document-touching tool outputs. */
  afterTool(op: string, args: Record<string, unknown>, result: unknown, caller: Caller): Promise<string | null>;
}

const seedOf = (guide: ResolvedPageKind | null): string[] => {
  if (!guide) return [];
  return ["core", ...(guide.textEditor ? ["text-editor"] : []), ...(guide.template ? [`template:${guide.template}`] : [])];
};

const sameGuide = (a: ResolvedPageKind | null, b: ResolvedPageKind | null): boolean =>
  a === b || (a != null && b != null && a.template === b.template && a.textEditor === b.textEditor);

export async function createSessionGuides(platform: Platform, doc: string | null): Promise<SessionGuides> {
  const resolveOpen = async (): Promise<ResolvedPageKind | null> => {
    if (!doc) return null;
    const row = typeof platform.directory?.get == "function" ? await platform.directory.get(doc).catch(() => null) : null;
    return resolveDocumentGuide(platform, row);
  };
  let openGuide = await resolveOpen();
  const seen = new Set<string>(seedOf(openGuide));
  return {
    current: () => openGuide,
    refresh: async () => {
      const next = await resolveOpen();
      if (sameGuide(openGuide, next)) return false;
      openGuide = next;
      for (const k of seedOf(openGuide)) seen.add(k);
      return true;
    },
    reset: () => {
      seen.clear();
      for (const k of seedOf(openGuide)) seen.add(k);
    },
    afterTool: async (op, args, result, caller) => {
      const injected = await guideForToolCall({ op, args, result, caller, seenFor: () => seen, includeCore: true });
      return injected?.text ?? null;
    },
  };
}
