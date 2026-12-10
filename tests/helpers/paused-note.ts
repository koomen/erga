// Before unit tests (bunfig.toml): when a gate paused this run (dev/paused.ts), say so on stderr as it goes on.

import { takePauseNote } from "../../dev/paused.ts";

process.on("SIGCONT", () => {
  const note = takePauseNote(process.pid);
  if (note) process.stderr.write(`${note}\n`);
});
