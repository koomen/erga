// The page's place (its #hash) behaves as at the top of the tab: a new place (location.hash =, a link to "#x",
// pushState of a hash) is a new entry in the tab's history (client/viewer/nav.ts), and never one in the frame's, so Back
// goes through the page's places. replaceState stays a replace.

type Navigate = Event & { navigationType: string; hashChange: boolean; destination: { url: string } };

/** `changed`: the page's address or its history.state may be another. */
export function pagePlaces(changed: () => void) {
  /** The page went to a new place since `pushed` was asked. */
  let push = false;
  const doc = (u: string | URL) => new URL(String(u), location.href).href.split("#")[0];
  history.pushState = function (state: unknown, title: string, url?: string | URL | null) {
    changed();
    if (url == null || doc(url) != doc(location.href)) return History.prototype.pushState.call(this, state, title, url);
    History.prototype.replaceState.call(this, state, title, url);
    push = true;
  };
  history.replaceState = function (state: unknown, title: string, url?: string | URL | null) {
    History.prototype.replaceState.call(this, state, title, url);
    changed();
  };
  (window as Window & { navigation?: EventTarget }).navigation?.addEventListener("navigate", (ev) => {
    const e = ev as Navigate;
    if (e.navigationType != "push" || !e.hashChange || !e.cancelable) return;
    e.preventDefault();
    push = true;
    location.replace(e.destination.url);
  });

  return {
    pushed() {
      const was = push;
      push = false;
      return was;
    },
  };
}
