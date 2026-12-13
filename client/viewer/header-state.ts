// A reveal is temporary. Its grace timer runs only while neither pointer nor keyboard holds it open.
// An interrupted animation has no completion event to wait for: CSS goes straight to the new destination.
export type HeaderEvent =
  | { drag: number }
  | "toggle"
  | "hover"
  | "tap"
  | "near"
  | "far"
  | "focus"
  | "blur"
  | "outside"
  | "timeout"
  | "down"
  | "top"
  | "type"
  | "wake";
type Header = {
  mode: "expanded" | "minimized" | "hover" | "touch";
  near: boolean;
  focus: boolean;
  down: boolean;
  typing: boolean;
};

export const start = (minimized: boolean): Header => ({
  mode: minimized ? "minimized" : "expanded",
  near: false,
  focus: false,
  down: false,
  typing: false,
});

export function view(s: Header) {
  const held = s.near || s.focus;
  return {
    mode: s.mode == "hover" || s.mode == "touch" ? "revealed" : s.mode,
    folded: s.mode != "expanded",
    tone: s.mode == "expanded" && !held && (s.down || s.typing) ? "translucent" : "solid",
    wait: s.mode == "hover" && !held,
    arrow: s.mode == "touch",
  } as const;
}

export function step(s: Header, e: HeaderEvent): Header {
  if (typeof e == "object") {
    const toward = s.mode == "expanded" ? e.drag : -e.drag;
    return toward >= 24 ? step(s, "toggle") : s;
  }
  switch (e) {
    case "toggle":
      return { ...s, mode: s.mode == "expanded" ? "minimized" : "expanded" };
    case "hover":
      return { ...s, near: true, mode: s.mode == "minimized" ? "hover" : s.mode };
    case "tap":
      return s.mode == "expanded" ? s : { ...s, mode: s.mode == "minimized" ? "touch" : "minimized" };
    case "outside":
      return { ...s, near: false, focus: false, mode: s.mode == "expanded" ? "expanded" : "minimized" };
    case "timeout":
      return view(s).wait ? { ...s, mode: "minimized" } : s;
    case "near":
    case "far":
      return { ...s, near: e == "near" };
    case "focus":
    case "blur":
      return { ...s, focus: e == "focus" };
    case "down":
      return { ...s, down: true };
    case "top":
      return { ...s, down: false, typing: false };
    case "type":
    case "wake":
      return { ...s, typing: e == "type" };
  }
}

// All pages of a document share one choice. Its title and address can change.
export const headerKey = (person: string, doc: string) => "erga:header:" + JSON.stringify([person, doc]);
