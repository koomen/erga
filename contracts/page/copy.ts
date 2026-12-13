// The page's script reads a flat JSON object. Keep the exact range of each string in it:
// JSON.parse alone loses repeated names, and writing the object back loses the author's formatting.
import { findDiff } from "./source";

type Phrase = { value: string; from: number; raw: string };

export function phrases(text: string): Map<string, Phrase> | string {
  const invalid = "Use a JSON object with a name and a plain text value for each phrase.";
  const entries = new Map<string, Phrase>();
  try {
    JSON.parse(text);
    const start = text.indexOf("{");
    if (!text.trimStart().startsWith("{")) return invalid;
    // Between the outer braces only string tokens, colons, commas and JSON whitespace are legal.
    const body = text.slice(start + 1, text.lastIndexOf("}"));
    const token = /"(?:[^"\\]|\\.)*"|[^\s,:]+/g;
    for (let name = token.exec(body); name; name = token.exec(body)) {
      const value = token.exec(body);
      if (!name[0].startsWith('"') || !value?.[0].startsWith('"')) return invalid;
      const key: string = JSON.parse(name[0]);
      if (!key.trim()) return "A phrase in data-copy is missing its name.";
      if (entries.has(key)) return `The name “${key}” appears twice in data-copy.`;
      entries.set(key, { value: JSON.parse(value[0]), from: start + 1 + value.index, raw: value[0] });
    }
  } catch {
    return invalid;
  }
  return entries;
}

/** Only the changed characters go into history. A literal </script> would end the HTML element. */
export function phraseChange(start: number, phrase: Phrase, value: string) {
  const next = JSON.stringify(value).replaceAll("<", "\\u003c");
  const d = findDiff(phrase.raw, next, phrase.raw.length);
  if (!d) return null;
  const at = start + phrase.from;
  return { from: at + d.from, to: at + d.toA, insert: next.slice(d.from, d.toB) };
}
