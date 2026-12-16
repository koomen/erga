// What the bridge last synced of a mounted folder, kept outside it (yjs-sync.ts, `base`): each text file's text
// (text/<path>), the digest of each file that isn't text as the folder holds it (assets.json), the document's hash
// that it came from (assets-doc.json: a blob's sha-256), and where each of the document's files, by its id, was when
// the folder last followed the document's moves (ids.json), and the text files whose change the room may not hold yet
// (unsent.json). A mount reads it (`load`) to tell what the folder changed
// while the document was not mounted. Each change goes to the record as it is made (`setText`, `save`).

import { readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { walk, writeAtomic } from "./folder-files.ts";

export class SyncRecord {
  /** Last text we wrote to or read from disk for each text file (echo guard & rebase base). */
  readonly text = new Map<string, string>();
  /** Last 16-char SHA-1 digest of the local bytes we synced for each binary asset. */
  readonly assets = new Map<string, string>();
  /** Last remote hash tag observed in the document for each binary asset. */
  readonly docAssets = new Map<string, string>();
  /** Where each of the document's files (by its id) was when the folder last followed its moves. */
  readonly places = new Map<string, string>();
  private readonly kept = [
    ["assets.json", this.assets],
    ["assets-doc.json", this.docAssets],
    ["ids.json", this.places],
  ] as const;
  /**
   * Each text file that the folder changed and the room has not shown it holds (the room's state vector): its text as
   * the room last held it (null: the room had no such file). A mount merges such a file again, also when the folder's
   * text is the one last synced (yjs-sync.ts, adoptDisk): a bridge that was refused (an old one), or stopped before
   * its socket took the change, kept the change only here.
   */
  readonly unsent = new Map<string, string | null>();
  /** Each of those as it was last written. */
  private saved = new Map<string, string>();

  constructor(private readonly base: string) {}

  async setText(rel: string, text: string): Promise<void> {
    this.text.set(rel, text);
    await writeAtomic(join(this.base, "text", rel), text);
  }

  async dropText(rel: string): Promise<void> {
    this.text.delete(rel);
    await rm(join(this.base, "text", rel), { force: true });
  }

  /** The folder changed `rel`, which the room held as `base`: kept until the room shows it holds the change (`sent`). */
  async unsend(rel: string, base: string | null): Promise<void> {
    if (this.unsent.has(rel)) return;
    this.unsent.set(rel, base);
    await this.saveUnsent();
  }

  /** The room holds these files' changes. */
  async sent(rels: Iterable<string>): Promise<void> {
    let changed = false;
    for (const rel of rels) changed = this.unsent.delete(rel) || changed;
    if (changed) await this.saveUnsent();
  }

  private async saveUnsent(): Promise<void> {
    const record = JSON.stringify(Object.fromEntries(this.unsent));
    if (record == this.saved.get("unsent.json")) return;
    await writeAtomic(join(this.base, "unsent.json"), record);
    this.saved.set("unsent.json", record);
  }

  /** Writes what changed of the files that aren't text, and of the places. */
  async save(): Promise<void> {
    for (const [name, map] of this.kept) {
      const record = JSON.stringify(Object.fromEntries(map));
      if (record == this.saved.get(name)) continue;
      await writeAtomic(join(this.base, name), record);
      this.saved.set(name, record);
    }
    await this.saveUnsent();
  }

  /** What the bridge last synced of this folder. False: it has no record of it (it never mounted it, or the record is gone). */
  async load(): Promise<boolean> {
    for (const [name, map] of this.kept) {
      const record = await readFile(join(this.base, name), "utf8").catch(() => null);
      if (record == null && name == "assets.json") return false;
      try {
        for (const [key, value] of Object.entries(JSON.parse(record ?? "{}") as Record<string, string>)) map.set(key, value);
      } catch {
        if (name == "assets.json") return false;
      }
    }
    try {
      const unsent = JSON.parse(await readFile(join(this.base, "unsent.json"), "utf8")) as Record<string, string | null>;
      for (const [rel, base] of Object.entries(unsent)) this.unsent.set(rel, base);
    } catch {
      /* none */
    }
    const texts = join(this.base, "text");
    for (const rel of await walk(texts)) this.text.set(rel, await readFile(join(texts, rel), "utf8"));
    return true;
  }

  /** The file at `from` is at `to` from now on: what was last synced of it goes with it. */
  async move(from: string, to: string): Promise<void> {
    const text = this.text.get(from);
    if (text != null) {
      await this.setText(to, text);
      await this.dropText(from);
    }
    for (const map of [this.assets, this.docAssets, this.unsent] as Map<string, string | null>[]) {
      const had = map.get(from);
      map.delete(from);
      if (had !== undefined) map.set(to, had);
    }
  }
}
