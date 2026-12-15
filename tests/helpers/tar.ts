// A tar archive for a journey, as Typst's registry gives a package (a journey imports no code of the app: the unit
// tests use the deployer's writer, deploy/hosts/aws/deployer/celld.ts).

/** A tar of `files` (path: text), each a plain file with the header's sum that Typst checks. */
export function tar(files: Record<string, string>): Uint8Array<ArrayBuffer> {
  const enc = new TextEncoder(),
    blocks: Uint8Array[] = [];
  for (const [path, body] of Object.entries(files)) {
    const head = new Uint8Array(512),
      data = enc.encode(body);
    head.set(enc.encode(path));
    head.set(enc.encode(`${data.length.toString(8).padStart(11, "0")}\0`), 124);
    head.set(enc.encode("        0"), 148);
    head.set(
      enc.encode(
        `${head
          .reduce((n, x) => n + x, 0)
          .toString(8)
          .padStart(6, "0")}\0 `
      ),
      148
    );
    const padded = new Uint8Array(Math.ceil(data.length / 512) * 512);
    padded.set(data);
    blocks.push(head, padded);
  }
  const out = new Uint8Array(blocks.reduce((n, b) => n + b.length, 1024));
  for (let i = 0, at = 0; i < blocks.length; at += blocks[i++].length) out.set(blocks[i], at);
  return out;
}
