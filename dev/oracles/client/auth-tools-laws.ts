// Oracle for client/common/share-list.ts (./share-list-access-protocol.ts; with the real server, ./share-list-with-server.ts).

import "./share-list-access-protocol.ts";
import "./share-list-with-server.ts";

// client/common/admin-post.ts references window.ergaAdmin (augmented in client/admin/admin.ts under tsconfig.browser.json).
declare global {
  interface Window {
    ergaAdmin?: { go(url: string, opts?: { replace?: boolean }): Promise<void>; reload(): Promise<void> };
  }
}
