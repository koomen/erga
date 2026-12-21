# Erga

**An AI document editor for people who care about words.**

Erga gives you the expressive power of a coding agent without forcing you to
give up control over your text.

Write it with your agents: ask an agent for a change in plain words, and
watch it land in the text, where you can still edit it by hand. A document
is a real web page, so it can be a design doc with a working prototype, a
slide deck or an interactive explainer. Everyone in it sees each edit as it
happens.

Try it at [erga.dev](https://erga.dev).

## Setup

Run your own Erga on your own domain, on Cloudflare (the Workers Paid plan)
or AWS (the domain in Route 53). You also need a GitHub account, Bun and
git. Give your coding agent this prompt:

> Set up my own Erga. Follow https://github.com/koomen/erga#setup.

### For the agent

Ask the user these questions, one at a time. Do not guess an answer, and
do not choose for the user.

1. **Which repository and branch does this Erga deploy from?** The default
   is `koomen/erga` (`main`); a fork of the user's own is the other answer.
   Then clone it, and run `bun install` (Bun is in `~/.bun/bin`).
2. **Where does Erga run: Cloudflare or AWS?**
   - **AWS:** Erga on AWS is provisioned with the public Terraform module
     (`deploy/hosts/aws/terraform/`, see `deploy/hosts/aws/terraform/README.md`)
     and governed with `bun erga register <address> --host aws --profile <profile>
     --terraform erga-bootstrap.json --bootstrap`, then `bun erga deploy <address>`.
     Stop here and follow `deploy/hosts/aws/terraform/README.md`.
   - **Cloudflare:** Sign in if the CLI is not signed in (`bunx cf auth login`).
     With several Cloudflare accounts, ask which one.
3. **At which domain or subdomain does Erga live?** For example
   `erga.example.com`.
   - The domain is not in Cloudflare yet: offer to add it with the CLI. If the
     user must buy a domain first, wait for them.
   - An Erga runs at the address already: setup takes it over as it is,
     with its database and its documents. Offer to deploy it again (`bun
     erga deploy <address>`, after setup), or to replace it with a new one
     (`bun erga setup <address> remove --yes` after setup, then setup
     again). Ask which one. Remove nothing without the user's yes in those
     words.
   - Another Worker has the address: offer to take the address off that
     Worker with the CLI, or ask for another address.
4. **Do people sign in with GitHub or Google, or with the organization's
   single sign-on?**
   - GitHub or Google: no option. The user sets it up on the setup page.
   - Single sign-on (`--sign-in sso`): only people who pass it reach Erga.
     - Cloudflare Access (`--team <name> --aud <tag>`):
       the Zero Trust team name, and optionally the Application Audience (AUD)
       tag of an existing self-hosted Access application for the address. Setup
       configures Managed OAuth and the Bypass application automatically.
     - OIDC issuer (`--issuer <URL> --client <ID>`):
       the OpenID Connect issuer URL, and Erga's client ID there (its
       callback: `https://<address>/_edge/callback`). The issuer should
       give the `email` claim with `email_verified`: Erga takes a person's
       address only with the issuer's word that it verified it. A person
       whose token has no such word still signs in, by the issuer's
       subject alone and with no address, so Erga does not match them to
       a person whom an admin added by address. The user types the
       client's secret on a page that opens.
       Where the issuer has a sign-out of its own (its discovery document
       names an `end_session_endpoint`), Erga's sign-out goes on to it. The
       user allows `https://<address>/auth/signed-out` for the client there
       as its address after sign-out (post-logout redirect URI): setup
       can't. Without it, a sign-out ends on the issuer's own page.
5. **Which domain holds the documents' pages?** Use a second Cloudflare
   domain by default (`--pages example-pages.com`). Each document gets its
   own subdomain there.

   **Security warning** — With sibling hosts such as `erga.example.com` and
   `pages.example.com`, browsers treat requests from document scripts to
   Erga and other apps on the site as same-site. That weakens cookie
   protections. Only use this option if you trust all editors and all
   document code, including imported and agent-generated scripts.

   Agents must explain the risk and get the user's explicit agreement before
   adding `--allow-same-site-pages` to setup. Include it in the dry run and
   the actual setup. Cloudflare must show an active certificate for
   `*.pages.example.com` in the zone. The usual `*.example.com` certificate
   covers only the first level. Setup checks coverage and buys nothing.
6. **Does Erga update by itself when a new release comes out?**
   - Yes (`--deploys cloud`): a small deployer Worker in the user's own account
     deploys each new release with a token for two Workers only (the server's
     and its own), which the user makes and pastes on the setup page. An admin
     turns the updates off and on later, and gives the deployer another token,
     on the server's Deploy page. That page also shows the deployer's status:
     its state, its last look, and the release that its own code is of. For a
     server that runs already, the command changes no auto-deploy mode by
     itself. Ask the user for a mode only when they want another one
     (`--auto-deploy off|releases|commits`).
   - No (`--deploys local`): no deploy credential stays in the cloud. The
     user runs `bun erga deploy <address>` for each update.

Then run the dry run. It makes nothing, and prints the plan:

    bun erga setup <address> --host cloudflare [--repo <repo>] [--branch <branch>] \
      [--account <name>] --pages <domain> [--allow-same-site-pages] --deploys cloud|local \
      [--auto-deploy off|releases|commits] \
      [--sign-in sso --team <name> [--aud <tag>] | --sign-in sso --issuer <URL> --client <ID>] --dry-run

Show the user the plan, and ask if you may go on. On their yes, run the
same command without `--dry-run`, in the background: the first build takes
10 to 20 minutes. The last line of each run (DRY RUN, DONE, WAIT or FAIL)
says what to do next. Do it. When it needs a choice, ask the user.

Rules:

- **Do for the user what you can do.** When you can solve a problem, offer
  to solve it. Ask the user only for a decision, a sign-in, or a secret
  that they type on a page.
- **The user finishes on one page.** When the server runs, the command
  opens its setup page (`https://<address>/setup`) in the user's browser,
  with a link that works one time. There the user sets up GitHub or Google
  sign-in, pastes the deployer's token if the page asks for it, and signs
  in: they become the admin. With single sign-on the page has no GitHub or
  Google step: the link passes the organization's sign-in first, and one
  button on the page makes the user the admin. Tell the user to finish
  there.
- **No secret goes through you.** A secret goes only into the page, where
  the user types it: never into the chat, a command or a file. You make no
  token. Never open, read or repeat the setup page or its link.
- **A remote shell.** When the user is at another computer (SSH), or no
  browser can open on this machine, add `--remote`: no browser opens here.
  A run that ends in WAIT or FAIL then names a command for the user to run
  in their own terminal session, not through you: the link shows there.

A server tracks one branch of one repository (`bun erga track <address>`
changes them later). A server that tracks the user's own fork can name
Erga's `main` as its upstream: `bun erga track <address> --upstream main
--upstream-repo github.com/koomen/erga`. `bun erga status` then says how
many of Erga's commits the fork lacks. Take them with a merge commit or a
rebase, not as one squashed commit: git can then tell which ones you have.
Run setup again with the other `--deploys` answer to change who deploys.

### A server that runs already

A server that has its admin keeps its accounts and its documents. Setup
ignores no option: it applies each one, or it stops and says why. An option
that you leave out changes nothing there.

- **To single sign-on.** Run setup with `--sign-in sso` and its options,
  and with `--pages <domain>` when the pages share the `workers.dev`
  address (that address stops). With Cloudflare Access, the user adds the
  two Access applications first (question 4): the Audience tag is there
  only then, and the application can go in front of a server that runs.
- **Each person keeps their account.** With single sign-on, a person is
  known by their email address there. Ask the user for the address of each
  person who keeps an account, the admin first: `--keep
  <username>=<address>` (it can repeat). The dry run lists the accounts
  that have no address yet. Such an account stays, with its documents; a
  later run with its `--keep` gives it back to its person.

## Develop

`bun erga skill` tells how to work in this repository: a feature branch for
each project, the tests, and how a change reaches staging and production.
`bun erga --help` lists the commands. The code is the source of truth.

## License

MIT (LICENSE). THIRD_PARTY_NOTICES.md lists the code of others that Erga
ships. SECURITY.md tells how to report a vulnerability.
