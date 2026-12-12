// What the page's first script (page-runtime/reader/reader.ts) offers the scripts it loads into the page: room sync
// (page-runtime/room/frame.ts) and Erga's page tools (page-runtime/tools/tools.ts). Types only.

import type { ReaderConfig } from "../../shared/page-html";
import type { StepShown } from "../../shared/view-page";

/**
 * Where a page is: its origin, the path its document's files are under there (/<owner>/<slug>/ or /_home/), its own
 * path in the document, the shell's origin, and the document's public address (https://<host>/<owner>/<slug>).
 */
export interface Place {
  origin: string;
  prefix: string;
  page: string;
  shell: string;
  address: string | null;
}

/** An ask for Erga's page tools (page-runtime/tools/tools.ts) from the viewer: the live page's. */
export type ToolAsk = { type: "erga-live"; id: number; req: unknown; frame?: { sandbox: string | null; allow: string | null } };

/** The editor maps the last input position through a save, then reads its surroundings after rendering. */
export type WatchPosition = { line: number; before: string; after: string };
export type WatchMap = (line: number, offset: number) => () => WatchPosition | null;

declare global {
  interface Window {
    /** This script, for the editor and the page tools: its config, and what they tell it or take from it. */
    __ergaReader?: {
      config: ReaderConfig;
      watch?(map: WatchMap): (() => void) | undefined;
      /**
       * The keys pressed before the editor's script ran, on a page that loaded again with the focus in its text; and
       * the end of that hold: the editor takes the keys, or it stops.
       */
      keys: { held: { key: string; shift: boolean; alt: boolean; ctrl: boolean; meta: boolean }[]; letGo(): void };
      /** The editor put the page back where it was. */
      placed?(): void;
      /** Non-HTML files of the document changed (their paths in it): "skip" if unused, "restyled" if hot-swapped, else "reload". */
      applyFiles?(paths: string[], files?: string): Promise<"skip" | "restyled" | "reload">;
      /** The active HTML page changed: patches in place if safe ("patched"), else asks the viewer to reload ("reload"). */
      patchPage?(page: string, files?: string): Promise<"patched" | "reload">;
      /** The viewer's last word on editing (erga-mode), which the editor reads as it loads, and hears after. */
      mode?: unknown;
      /** MessagePort carrying Yjs sync and awareness to the viewer shell in parent-fetch relay mode. */
      roomPort?: MessagePort;
      /** The viewer's last word on the zoom (erga-zoomed), which the editor reads as it loads, and hears after. */
      zoomed?: unknown;
      /** The viewer's last word on comments (erga-comments: shown or hidden), for the editor as it loads. */
      comments?: unknown;
      minimized?: boolean;
      /** The page tools are here: they answer each ask, those that waited for them first. */
      tools?(answer: (ask: ToolAsk) => void): void;
    };
    /** The page's steps (contracts/page/steps.ts), which a presentation page defines. */
    ergaSteps?: unknown;
    /** The steps library's answer to the agent's render (page-runtime/tools/capture.ts): the step a spec names, shown. */
    ergaStepTo?: (spec: string) => StepShown | string;
  }
}
