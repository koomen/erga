// The API oracle: the routes and what each lets through, the operations (documents, files, sharing, comments, admin,
// deploys, publishing), the admin's pages, and under them the directory and its stores (people, access rules, share
// links, lists, files, blobs). One oracle; each group of laws is a module, here or in ../data, with its own
// `Survivors:` at its top.

import "./server-laws.ts";
import "./routes-app-laws.ts";
import "./routes-app-deep-laws.ts";
import "./export-zip-laws.ts";
import "./export-pdf-laws.ts";
import "./ops-docs-files-laws.ts";
import "./opened-laws.ts";
import "./templates-laws.ts";
import "./page-template-laws.ts";
import "./ops-flags-laws.ts";
import "./ops-docs-shared-deep-laws.ts";
import "./ops-admin-comments-laws.ts";
import "./ops-deploys-pub-deep-laws.ts";
import "./admin-pages-laws.ts";
import "../data/directory-laws.ts";
import "../data/share-links-laws.ts";
import "../data/share-links-keeping-laws.ts";
import "../data/listed-laws.ts";
import "../data/people-config-laws.ts";
import "../data/lists-activity-sites-laws.ts";
import "../data/hardening-laws.ts";
import "../data/storage-laws.ts";
import "../data/blobs-edge-laws.ts";
