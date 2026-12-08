// The frame's address: the page's place in the tab's address goes with it (#3: agents/document/PROMPT.md, rule 11), so
// a reload or a link opens the page there. The 60-second bootstrap pass (`meta[name="erga-pass"]`) is consumed once on
// this initial load and removed from the DOM so later frame reloads rely on the sliding frame cookie instead. Opened
// with ?edit (`editing`), the editor's half starts loading with the page (?erga-edit, server/pages/reader.ts). When the
// person loads the tab again, or comes back to it (Back), the page opens with the view it had (?erga-keep).

export default function viewerFrameSrc(editing: boolean): void {
  const pass = document.querySelector<HTMLMetaElement>('meta[name="erga-pass"]'),
    pf = !!document.querySelector('meta[name="erga-parent-fetch"]'),
    offline = document.querySelector<HTMLMetaElement>('meta[name="erga-offline"]'),
    token = pass?.content ?? "",
    how = (performance.getEntriesByType("navigation")[0] as PerformanceNavigationTiming | undefined)?.type,
    query = [
      ...(token ? ["erga-pass=" + encodeURIComponent(token)] : []),
      ...(editing ? ["erga-edit"] : []),
      ...(offline && !pf ? ["erga-offline"] : []),
      ...(how == "reload" || how == "back_forward" ? ["erga-keep=tab"] : []),
    ];
  pass?.remove();
  offline?.remove();
  window.ergaFrames.boot(window.ergaFrames.src() + (query.length ? "?" + query.join("&") : "") + location.hash);
}
