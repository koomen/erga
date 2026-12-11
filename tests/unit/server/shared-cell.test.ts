// The documents list's Shared cell (server/pages/documents.ts sharedCell): what a row's cell says, to the eye and as
// one sentence, for each kind of row. Who is in `shares` is Lists.list's (dev/oracles/data/listed-laws.ts).
import { expect, test } from "bun:test";
import { documentsPage, facesOf } from "../../../server/pages/documents.ts";
import type { Directory } from "../../../server/directory/index.ts";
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
  shares: { people: [], everyone: null, link: null, signedOut: false },
  pages: 1,
  ...more,
});
/** The cell of the one row of a list: its opening tag's label, and its words (tags out). */
const cell = (d: Listed, everyone: string | null = null, pictures: Record<string, string> = {}) => {
  const html = documentsPage(session, [d], 2, null, "documents", [], { everyone, pictures });
  const at = html.indexOf('class="sh');
  const whole = html.slice(html.lastIndexOf("<", at), html.indexOf("<time", at));
  return {
    tag: whole.slice(1, whole.indexOf(" ")),
    label: /aria-label="([^"]*)"/.exec(whole)?.[1] ?? "",
    words: whole
      .replace(/<svg.*?<\/svg>/g, "")
      .replace(/<[^>]+>/g, " ")
      .replace(/\s+/g, " ")
      .trim(),
    html: whole,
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
      shares: { people: people(["maya", "editor"], ["sam", "viewer"]), everyone: "viewer", link: "editor", signedOut: false },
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
  const c = cell(doc("Hiring", { shares: { people: all, everyone: null, link: null, signedOut: false } }));
  expect(c.label).toBe("Sharing: 6 people, including dan, jo and kenji. Open Share for Hiring.");
  expect(c.words).toBe("D J K +3 +4 D dan Can edit J jo Can comment K kenji Can view L lee Can view and 2 more · 6 people");
});

test("three people: all three faces, and +1 only for a phone", () => {
  const c = cell(
    doc("Three", {
      shares: { people: people(["dan", "editor"], ["jo", "viewer"], ["lee", "viewer"]), everyone: null, link: null, signedOut: false },
    })
  );
  expect(c.html).toContain('<span class="more nar">+1</span>');
  expect(c.html).not.toContain("more wid");
});

test("a link that opens signed out: a globe, and the card says so", () => {
  const c = cell(doc("Faq", { shares: { people: [], everyone: null, link: "viewer", signedOut: true } }));
  expect(c.label).toBe("Sharing: anyone with the link can view, signed in or not. Open Share for Faq.");
  expect(c.words).toBe("Anyone with the link Can view No sign-in needed to view");
  expect(c.html).toContain('class="g pub"');
});

test("someone else's document: its owner first, your own role at the end, and no button", () => {
  const c = cell(
    doc("Design", {
      owner: "maya",
      role: "commenter",
      shares: { people: people(["maya", "owner"]), everyone: null, link: "commenter", signedOut: false },
    })
  );
  expect([c.tag, c.label]).toEqual(["div", "Sharing: owned by maya, anyone with the link can comment. You can comment."]);
  expect(c.words).toBe("M M maya Owner Anyone with the link Can comment You can comment");
  expect(c.html).toContain('class="f owner"');
  const shared = cell(
    doc("Offsite", {
      owner: "sam",
      role: "editor",
      shares: {
        people: people(["sam", "owner"], ["lee", "viewer"], ["taylor", "editor"]),
        everyone: "viewer",
        link: null,
        signedOut: false,
      },
    })
  );
  expect(shared.label).toBe("Sharing: owned by sam, shared with lee and taylor, everyone on this server can view. You can edit.");
});

test("a name is text, never markup", () => {
  const c = cell(
    doc("A<b>", { shares: { people: people(['x"><i>', "viewer"], ["<i>", "viewer"]), everyone: "viewer", link: null, signedOut: false } }),
    "<u>org",
    { 'x"><i>': 'https://avatars.example.com/"><s>' }
  );
  expect(c.html).not.toMatch(/<i>|<u>|<b>|<s>|<</);
  // Also a face's initial, and the owner in the sentence.
  const theirs = cell(
    doc("B", { owner: "<s>", role: "viewer", shares: { people: people(["<s>", "owner"]), everyone: null, link: null, signedOut: false } })
  );
  expect(theirs.html).not.toMatch(/<s>|<</);
  expect(theirs.label).toBe("Sharing: owned by &lt;s&gt;. You can view.");
});

test("a face has the person's picture on their initial, in the stack and on the card; one with no picture has the initial alone", () => {
  const picture = "https://avatars.githubusercontent.com/u/7";
  const c = cell(
    doc("Launch", { shares: { people: people(["maya", "editor"], ["sam", "viewer"]), everyone: null, link: null, signedOut: false } }),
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
    shares: { people: people(["maya", "editor"], ["sam", "viewer"]), everyone: null, link: null, signedOut: false },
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
  // Ada's row names Bob, in the stack and on the card; Bob's names its owner.
  expect(pictures(await ada.docs())).toEqual([`<img src="${picture(2)}"`, `<img src="${picture(2)}"`]);
  expect(pictures(await bob.docs())).toEqual([`<img src="${picture(1)}"`, `<img src="${picture(1)}"`]);
});
