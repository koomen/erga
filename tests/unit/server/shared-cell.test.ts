// The documents list's Shared cell (server/pages/documents.ts sharedCell): what a row's cell says, to the eye and as
// one sentence, for each kind of row. Who is in `shares` is Lists.list's (dev/oracles/data/listed-laws.ts).
import { expect, test } from "bun:test";
import { ICON } from "../../../server/pages/chrome.ts";
import { documentsPage, facesOf } from "../../../server/pages/documents.ts";
import type { Directory, Folder } from "../../../server/directory/index.ts";
import type { Listed, Session } from "../../../server/platform.ts";
import { person, server } from "../../helpers/app.ts";

const session = { login: "ada", name: "Ada" } as unknown as Session;
const doc = (title: string, more: Partial<Listed> = {}): Listed => ({
  id: title.toLowerCase().slice(0, 8).padEnd(8, "x"),
  owner: "ada",
  slug: title.toLowerCase(),
  title,
  titleSet: true,
  slugSet: false,
  created: 1,
  modified: 1,
  role: "owner",
  held: false,
  shares: { people: [], everyone: null, link: null, signedOut: false, sharers: "you" },
  pages: 1,
  ...more,
});
/** Tags out: the words. */
const words = (html: string) =>
  html
    .replace(/<svg.*?<\/svg>/g, "")
    .replace(/<[^>]+>/g, " ")
    .replace(/\s+/g, " ")
    .trim();
/** The cell of the one row of a list: its opening tag's label, its words, and those of its "Who has" (none: ""). */
const cell = (d: Listed, everyone: string | null = null, pictures: Record<string, string> = {}, folders: Folder[] = []) => {
  const html = documentsPage(session, [d], 2, null, "documents", [], { everyone, pictures }, [], folders);
  const at = html.indexOf('class="sh', html.indexOf('data-live="doc:'));
  const all = html.slice(html.lastIndexOf("<", at), html.indexOf("<time", at));
  const [whole, who = ""] = all.split(/<template>|<\/template>/);
  return {
    tag: whole.slice(1, whole.indexOf(" ")),
    label: /aria-label="([^"]*)"/.exec(whole)?.[1] ?? "",
    words: words(whole),
    who: words(who),
    whoHtml: who,
    html: all,
  };
};
const people = (...all: [string, Listed["role"]][]) => all.map(([login, role]) => ({ login, role }));

test("your own document that nobody else has: the cell offers Share", () => {
  const c = cell(doc("Weekly"));
  expect([c.tag, c.label, c.words]).toEqual(["button", "Private: only you. Share Weekly", "Share"]);
  expect(c.html).toContain('class="sh share private" data-id="weeklyxx"');
});

test("your own document: the people, everyone and the link, each with their role; the cell is the Share button", () => {
  const c = cell(
    doc("Launch", {
      shares: {
        people: people(["maya", "editor"], ["sam", "viewer"]),
        everyone: "viewer",
        link: "editor",
        signedOut: false,
        sharers: "you",
      },
    }),
    "example.com"
  );
  expect(c.tag).toBe("button");
  expect(c.label).toBe("Sharing: maya and sam, everyone in example.com can view, anyone with the link can edit. Open Share for Launch.");
  expect(c.words).toBe("M S M maya Can edit S sam Can view Everyone in example.com Can view Anyone with the link Can edit");
  // The marks of the roles: none on everyone's (can view), a pencil's on the link's (can edit).
  expect(c.html.match(/class="rm"/g)?.length).toBe(1);
  expect(c.html).toContain('class="g link"');
});

test("more than three people: three faces and +N (two and +N on a phone); the card names four", () => {
  const all = people(
    ["dan", "editor"],
    ["jo", "commenter"],
    ["kenji", "viewer"],
    ["lee", "viewer"],
    ["priya", "editor"],
    ["rosa", "viewer"]
  );
  const c = cell(doc("Hiring", { shares: { people: all, everyone: null, link: null, signedOut: false, sharers: "you" } }));
  expect(c.label).toBe("Sharing: 6 people, including dan, jo and kenji. Open Share for Hiring.");
  expect(c.words).toBe("D J K +3 +4 D dan Can edit J jo Can comment K kenji Can view L lee Can view and 2 more · 6 people");
});

test("three people: all three faces, and +1 only for a phone", () => {
  const c = cell(
    doc("Three", {
      shares: {
        people: people(["dan", "editor"], ["jo", "viewer"], ["lee", "viewer"]),
        everyone: null,
        link: null,
        signedOut: false,
        sharers: "you",
      },
    })
  );
  expect(c.html).toContain('<span class="more nar">+1</span>');
  expect(c.html).not.toContain("more wid");
});

test("a link that opens signed out: a globe, and the card says so", () => {
  const c = cell(doc("Faq", { shares: { people: [], everyone: null, link: "viewer", signedOut: true, sharers: "you" } }));
  expect(c.label).toBe("Sharing: anyone with the link can view, signed in or not. Open Share for Faq.");
  expect(c.words).toBe("Anyone with the link Can view No sign-in needed to view");
  expect(c.html).toContain('class="g pub"');
});

test("someone else's document that you may not share: its owner first, your own role at the end; the cell opens Who has", () => {
  const c = cell(
    doc("Design", {
      owner: "maya",
      role: "commenter",
      shares: { people: people(["maya", "owner"]), everyone: null, link: "commenter", signedOut: false, sharers: "owner" },
    })
  );
  expect([c.tag, c.label]).toEqual([
    "button",
    "Sharing: owned by maya, anyone with the link can comment. You can comment. See who has access.",
  ]);
  expect(c.words).toBe("M M maya Owner Anyone with the link Can comment You can comment");
  expect(c.html).toContain('class="f owner"');
  expect(c.html).toContain('class="sh who" data-id="designxx" data-title="Design" data-address="/maya/design"');
  // Who has: the owner, you with what you may do, the link with its role, and who may change them.
  expect(c.who).toBe(
    "m maya Owner a ada you Can comment Anyone with the link Must sign in to this server Can comment Only maya can change who has access."
  );
});

test("Who has: there by everyone's share, you are under its row; a link that opens signed out says so; editors who share are named", () => {
  const c = cell(
    doc("Onboarding", {
      owner: "jo",
      role: "viewer",
      held: true,
      shares: { people: people(["jo", "owner"]), everyone: "viewer", link: "viewer", signedOut: true, sharers: "editors" },
    }),
    "example.com"
  );
  expect(c.who).toBe(
    "j jo Owner Everyone in example.com Including you Can view Anyone with the link Signed in or not; people who aren’t signed in can view Can view Only jo, and editors it is shared with by name, can change who has access."
  );
  // There by the link, with more than everyone has: your own row.
  const held = cell(
    doc("Faq", {
      owner: "jo",
      role: "editor",
      held: true,
      shares: { people: people(["jo", "owner"]), everyone: "viewer", link: "editor", signedOut: false, sharers: "owner" },
    })
  );
  // Each row has its own role: everyone's to view, the link's to edit.
  expect(held.who).toBe(
    "j jo Owner a ada you Can edit Everyone on this server Can view Anyone with the link Must sign in to this server Can edit Only jo can change who has access."
  );
  // A chain for a link that asks for the sign-in, a globe for one that opens signed out.
  const linkFace = (icon: string) => `<span class="face link" aria-hidden="true">${icon}</span>`;
  expect([held.whoHtml.includes(linkFace(ICON.link)), held.whoHtml.includes(ICON.globe)]).toEqual([true, false]);
  expect([c.whoHtml.includes(linkFace(ICON.globe)), c.whoHtml.includes(ICON.link)]).toEqual([true, false]);
});

test("Who has: there by your own name, with the role that everyone has too, you have your own row", () => {
  const c = cell(
    doc("Guide", {
      owner: "jo",
      role: "viewer",
      shares: { people: people(["jo", "owner"]), everyone: "viewer", link: null, signedOut: false, sharers: "owner" },
    })
  );
  expect(c.who).toBe("j jo Owner a ada you Can view Everyone on this server Can view Only jo can change who has access.");
});

test("Who has, in a shared folder: what the document itself gives you, then what the folder gives its people", () => {
  const team: Folder = { id: "ffffffff", owner: "jo", name: "Team", role: "commenter", people: [{ login: "ada", role: "commenter" }] };
  const shares = { people: people(["jo", "owner"]), everyone: null, link: null, signedOut: false, sharers: "owner" as const };
  const row = (more: Partial<Listed>) =>
    cell(doc("Plan", { owner: "jo", role: "commenter", shares, folder: team.id, ...more }), null, {}, [team]);
  // Your own share is a viewer's: that is what the document's part says, whatever the folder adds.
  expect(row({ own: "viewer" }).who).toBe(
    "On this document j jo Owner a ada you Can view From the folder “Team” a ada you Can comment Only jo can change who has access."
  );
  // By the folder alone, you are in its part only.
  expect(row({ own: null, via: true }).who).toBe(
    "On this document j jo Owner From the folder “Team” a ada you Can comment Only jo can change who has access."
  );
});

test("someone else's document that you may share: the cell is its Share button, with no Who has", () => {
  const shared = cell(
    doc("Offsite", {
      owner: "sam",
      role: "editor",
      shares: {
        people: people(["sam", "owner"], ["lee", "viewer"], ["taylor", "editor"]),
        everyone: "viewer",
        link: null,
        signedOut: false,
        sharers: "you",
      },
    })
  );
  expect(shared.label).toBe(
    "Sharing: owned by sam, shared with lee and taylor, everyone on this server can view. You can edit. Open Share for Offsite."
  );
  expect(shared.html).toContain('class="sh share" data-id="offsitex"');
  expect([shared.who, shared.html.includes("<template>")]).toEqual(["", false]);
});

test("a name is text, never markup", () => {
  const c = cell(
    doc("A<b>", {
      shares: { people: people(['x"><i>', "viewer"], ["<i>", "viewer"]), everyone: "viewer", link: null, signedOut: false, sharers: "you" },
    }),
    "<u>org",
    { 'x"><i>': 'https://avatars.example.com/"><s>' }
  );
  expect(c.html).not.toMatch(/<i>|<u>|<b>|<s>|<</);
  // Also a face's initial, and the owner in the sentence.
  const theirs = cell(
    doc("B", {
      owner: "<s>",
      role: "viewer",
      shares: { people: people(["<s>", "owner"]), everyone: null, link: null, signedOut: false, sharers: "owner" },
    })
  );
  expect(theirs.html).not.toMatch(/<s>|<</);
  expect(theirs.label).toBe("Sharing: owned by &lt;s&gt;. You can view. See who has access.");
  expect(theirs.who).toEndWith("Only &lt;s&gt; can change who has access.");
  // In Who has too: a picture's address, and the organization's name.
  const who = cell(
    doc("C", {
      owner: "jo",
      role: "viewer",
      shares: { people: people(["jo", "owner"]), everyone: "viewer", link: null, signedOut: false, sharers: "owner" },
    }),
    "<u>org",
    { jo: 'https://avatars.example.com/"><s>' }
  );
  expect(who.whoHtml).toContain('<img src="https://avatars.example.com/&quot;&gt;&lt;s&gt;"');
  expect(who.whoHtml).toContain("Everyone in &lt;u&gt;org");
  expect(who.html).not.toMatch(/<u>|<s>/);
});

test("a face has the person's picture on their initial, in the stack and on the card; one with no picture has the initial alone", () => {
  const picture = "https://avatars.githubusercontent.com/u/7";
  const c = cell(
    doc("Launch", {
      shares: { people: people(["maya", "editor"], ["sam", "viewer"]), everyone: null, link: null, signedOut: false, sharers: "you" },
    }),
    null,
    {
      maya: picture,
    }
  );
  const img = `M<img src="${picture}" alt="" loading="lazy" draggable="false" referrerpolicy="no-referrer" data-erga-fallback></span>`;
  expect(c.html.split(img).length - 1).toBe(2);
  expect(c.html.split("<img").length - 1).toBe(2);
  expect(c.words).toBe("M S M maya Can edit S sam Can view");
});

test("the pictures read are those of the people that the rows name, and none is read for rows that name nobody", async () => {
  const asked: string[][] = [];
  const dir = {
    users: { avatars: async (logins: string[]) => (asked.push(logins), { maya: "p" }) },
  } as unknown as Directory;
  const named = doc("Launch", {
    shares: { people: people(["maya", "editor"], ["sam", "viewer"]), everyone: null, link: null, signedOut: false, sharers: "you" },
  });
  expect(await facesOf(dir, [named, doc("Weekly")])).toEqual({ everyone: null, pictures: { maya: "p" } });
  expect(await facesOf(dir, [doc("Weekly")])).toEqual({ everyone: null, pictures: {} });
  expect(asked).toEqual([["maya", "sam"]]);
});

test("on the server, the list has the picture of a person that a row names, and of nobody else", async () => {
  const s = server();
  const [ada, bob] = [await person(s, "ada"), await person(s, "bob")];
  const id = await ada.make();
  expect((await ada.share(id, "bob", "viewer")).status).toBe(200);
  const picture = (n: number) => `https://avatars.githubusercontent.com/u/${n}`;
  await s.sql.run("UPDATE users SET avatar = ?1 WHERE login = 'ada'", picture(1));
  await s.sql.run("UPDATE users SET avatar = ?1 WHERE login = 'bob'", picture(2));
  /** The pictures in the document's Shared cell on someone's list. */
  const pictures = (list: string) => {
    const row = list.split(/<li[ >]/).find((li) => li.includes(`data-live="doc:${id}"`)) ?? "";
    return row.slice(row.indexOf('class="sh'), row.indexOf("<time")).match(/<img src="[^"]*"/g);
  };
  // Ada's row names Bob, in the stack and on the card; Bob's names its owner there, and in its Who has. (His own
  // picture there is his session's, which has none here.)
  const [hers, his] = [1, 2].map((n) => `<img src="${picture(n)}"`);
  expect(pictures(await ada.docs())).toEqual([his, his]);
  expect(pictures(await bob.docs())).toEqual([hers, hers, hers]);
  // A row that comes in alone (a live list's ask) names its shared folder's people too: cy's has bob, from the folder.
  const cy = await person(s, "cy");
  expect((await ada.tool("move_document", { document: id, folder: "Team" })).status).toBe(200);
  for (const login of ["bob", "cy"]) expect((await ada.tool("share_folder", { folder: "Team", login, role: "viewer" })).status).toBe(200);
  const asked = (await (await cy.get(`/api/news/rows?view=documents&keys=doc:${id}`)).json()) as { rows: Record<string, { html: string }> };
  expect(pictures(asked.rows[`doc:${id}`]!.html)).toEqual([hers, hers, hers, his]);
});

test("a row says whose it is, for All, Mine and Shared with me; the scratch list has no such choice", () => {
  const docs = [
    doc("Weekly"),
    doc("Design", {
      owner: "maya",
      role: "viewer",
      shares: { people: [], everyone: null, link: null, signedOut: false, sharers: "owner" },
    }),
  ];
  const page = (view: "documents" | "archived" | "scratch") => documentsPage(session, docs, 2, null, view, []);
  // (In no folder: after the folders, by their latest edit.)
  expect(
    [...page("documents").matchAll(/<li data-live="doc:(\w+)" data-sort="3 \d{16}" data-kind="(\w+)"/g)].map((m) => m.slice(1))
  ).toEqual([
    ["weeklyxx", "mine"],
    ["designxx", "shared"],
  ]);
  const choice =
    '<button type="button" data-scope="all" aria-pressed="true">All</button><button type="button" data-scope="mine" aria-pressed="false">Mine</button><button type="button" data-scope="shared" aria-pressed="false">Shared with me</button>';
  expect([page("documents").includes(choice), page("archived").includes(choice), page("scratch").includes('class="scope"')]).toEqual([
    true,
    true,
    false,
  ]);
});

test("every row has an icon before its name: the document's own, else its template's drawing, else the Document's", () => {
  const icon = (more: Partial<Listed>) => {
    const html = documentsPage(session, [doc("Weekly", more)], 2, null, "documents", []);
    const k = /<span class="kind[^>]*>.*?<\/span>/.exec(html)![0];
    return [
      /aria-label="([^"]*)"/.exec(k)![1],
      /data-tip="([^"]*)"/.exec(k)![1],
      /<img src="([^"]*)"/.exec(k)?.[1] ?? k.match(/<(path|rect|circle) /g)!.length,
    ];
  };
  expect(icon({})).toEqual(["Document", "Document", 3]);
  expect(icon({ starterTemplate: "slides" })).toEqual(["Slides", "Slides", 2]);
  expect(icon({ starterTemplate: "no-such-template" })).toEqual(["Document", "Document", 3]);
  // Its own: a file of the document at the document's own address, or the picture written into its head.
  expect(icon({ starterTemplate: "slides", icon: "art/pin%20a.svg" })).toEqual([
    "Slides",
    "Its own icon",
    "/d/weeklyxx/doc/art/pin%20a.svg",
  ]);
  expect(icon({ icon: "data:image/svg+xml,%3Csvg/%3E" })).toEqual(["Document", "Its own icon", "data:image/svg+xml,%3Csvg/%3E"]);
});
