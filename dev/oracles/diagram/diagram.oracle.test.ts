// The Diagram oracle: the laws that keep the architecture diagrams (dev/demos/) true to the code. One oracle, three
// groups of laws beside it: the spec's engine (engine-laws.ts), its verifier (verifier-laws.ts), and the master
// diagram against the real code (target-laws.ts).
// Kept, outside the product's systems: these laws are the only check that the architecture diagrams stay true to the
// code. They check documents, not product code, so the 80% strength target for oracles does not apply here.

import "./engine-laws.ts";
import "./verifier-laws.ts";
import "./target-laws.ts";
