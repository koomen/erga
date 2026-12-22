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

To install Erga, give a coding agent this prompt. Add your preferred
address, provider or repository if you already know them.

> Set up my own Erga. Follow https://github.com/koomen/erga#setup.
> Ask for any details I haven't given you before making changes.

### Choose where to run Erga

Use the address in the request. For https://example.com, the hostname
in commands is `example.com`. If no address was given, ask for one.
Check what already uses it before proposing any DNS changes.

Ask one question at a time. Skip anything the user already answered.
First ask which provider to use, if they haven't chosen one.

- **AWS** needs Route 53 and an organization's OpenID Connect sign-in.
  Follow [Install on AWS](deploy/hosts/aws/terraform/README.md).
  That guide takes you through the first admin's sign-in.
- **Cloudflare** needs the Workers Paid plan. Continue below.

Use a separate domain for document pages. Documents can run scripts,
so keep them on a separate site from the app. For `example.com`, use
a domain like `example.net`. AWS requires this separation. Cloudflare
has a limited exception described below.

### Install on Cloudflare

1. Confirm the source and account.

   Ask whether to use `koomen/erga` on `main` or a fork and branch.
   Check for Git, Bun, Node.js and GitHub access. Use the chosen clone or make
   one. For the default source, run these commands.

   ```sh
   git clone https://github.com/koomen/erga.git
   cd erga
   bun install
   ```

   The first deploy runs the tests. If the test browsers are missing,
   install them with `bun run test:browsers` after `bun install`.
   Stop if a command fails. Run the remaining commands in this clone.
   Keep the local `.erga` folder private. Never read out its secrets,
   create tokens or ask for credentials in chat.

   If needed, run `bunx cf auth login` and let the user sign in and
   click Allow. Confirm which account holds both domains. Ask before
   moving DNS or an existing Worker. If Erga already runs here, pause
   and ask whether to manage that installation or choose another host.
   Preserve its accounts and documents. Replacement needs a separate,
   explicit request. If another Worker owns the address, offer to move
   it with permission or ask for another address.

2. Choose sign-in, the pages domain and updates.

   Ask how people will sign in. Pick one option.

   - GitHub or Google. Leave out sign-in flags. The installer sets up
     at least one provider on the final page.
   - Cloudflare Access. Add `--sign-in sso --team TEAM`. TEAM is the
     name before `.cloudflareaccess.com`. Add `--aud TAG` for an existing
     application if supplied. Setup configures Managed OAuth and the
     bypass application. If setup asks for an Allow policy, have the
     installer add one in Zero Trust that includes their account.
   - Another OpenID Connect provider. Add
     `--sign-in sso --issuer ISSUER_URL --client CLIENT_ID`. Register
     `https://example.com/_edge/callback` for sign-in. If the provider
     supports sign-out, allow `https://example.com/auth/signed-out`.
     Ask for verified email claims if accounts must match by email.
     The installer enters the client secret privately when prompted.

   Confirm the separate pages domain in that same Cloudflare account.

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

   Ask whether the user wants automatic updates. For manual updates,
   use `--deploys local`. For automatic updates, use `--deploys cloud`.
   The installer supplies the deployer token on the final page. By
   default, new cloud deployments follow release tags from the chosen
   repository. Its maintainers control those tags. On your own fork,
   protect `v*` tags and check which tags the fork copies from upstream.

3. Preview the installation.

   This example uses GitHub or Google, manual updates and the default
   source. Substitute the chosen values. Add `--account NAME` when needed
   and `--repo github.com/OWNER/REPO --branch BRANCH` for a different source.
   If the installer is on another computer, add `--remote`. SSH selects
   this automatically. Use the installer's own terminal for private steps.

   ```sh
   bun erga setup example.com --host cloudflare --pages example.net --deploys local --dry-run
   ```

   If the preview says it checked nothing, finish Cloudflare sign-in
   and repeat the preview. Show the user the account, hostnames, Worker,
   database, storage, DNS, sign-in, source and update policy. Explain
   any changes to existing resources. Wait for approval.

4. Deploy the approved plan.

   Remove `--dry-run` from the approved command.

   - Locally, run it in the background. Leave it running while the
     installer signs in or enters an OIDC secret on the page that opens.
   - Over SSH or with `--remote`, have the installer run it in the
     foreground in their own terminal in this clone. Private prompts
     and the setup link appear there.

   Check the last message before continuing.

   - WAIT while running means someone has a step to finish. If the
     command exited with WAIT, follow its retry instructions.
   - FAIL means stop and address the reported problem. If it needs a
     terminal, give the installer the command to run in their own.
   - DONE can mean the server is ready for the installer. Check what
     the message actually says. A running server can still need an admin.

5. Have the installer finish in their browser.

   Ask whether the setup page opened. Only the installer may use the
   private link. Never open it for them or put it in chat, logs or files.
   It works once for 30 minutes. If the page didn't open or the link
   expired, have the installer run the same approved setup command in
   their own terminal in this clone, with `--remote` and no `--dry-run`.
   They open the full link shown there. Typing `/setup` alone won't
   start setup. Seeing that path after the link opens is normal.

   Ask the installer to set up GitHub or Google if they chose those
   providers. If the page offers automatic updates, they can add the
   deployer token there or skip it and finish later on the Deploy page.
   They sign in to become admin. With SSO, they check the signed-in
   identity and choose “Become the admin”.

   Run `bun erga status` and check this host. Ask the installer to
   confirm they can open the admin settings. If an admin already exists,
   check who has access. Report app health, admin access and any pending
   update steps separately. Have the installer back up `.erga/secrets.json`
   privately. For manual updates, use `bun erga deploy example.com`.

### What to deploy next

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
  address (that address stops). For Cloudflare Access, use the team name
  and, if the application already exists, its Audience tag (see
  [Install on Cloudflare](#install-on-cloudflare)).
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
