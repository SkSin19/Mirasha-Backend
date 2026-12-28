# Mirasha API (this repository: the backend)

The full guide is `HANDOFF.md` in the website repository, expected next to this one as `../mirasha`. Its safety rules and the owner's rules in `../mirasha/CLAUDE.md` apply here too. Read section 7 of the guide before touching anything about Shopify.

Node 22, Express 5, plain JavaScript modules, no build step. `npm run dev` restarts by itself on port 4000.

## Safety
- Install packages from inside this folder, never with `npm --prefix`: on Windows that adds a wrong `"mirasha-store": "file:.."` line to `package.json`.
- `MONGODB_URI` in `.env` must be empty on a developer's computer; the data is then in `.data/`. If it is set, stop and ask before running anything, including `npm run dev`: starting the server already writes (default content, admin accounts, order IDs).
- Leave the `SHOPIFY_...` lines out of a local `.env`. With them, the local server would change the real shop.
- This repository is public. No secrets, admin emails or customer details in code, tests, comments or commit messages.
- `npm run seed` overwrites products with the ones in `src/data/products.js`. Only for local data.

## Checks
- `npm test` (about a minute): four suites with a stand-in Shopify, AI and WhatsApp, on a copy of `src/` with its own data. It never touches `.env`, `.data` or the internet, except for downloading Shopify's API description the first time. All must end with every check passed. Add a check for each bug you fix, in `tests/shopify.mjs`, `tests/site.mjs`, `tests/whatsapp.mjs` or `tests/security.mjs`.

## How the code works
- Data goes through `collection(name)` in `src/store/index.js`. It works the same with MongoDB and with JSON files, so use only what it offers: filters are plain equality (`{ slug: "x" }`, no `$gt` or `$in`), and `updateOne(filter, fields)` merges fields. Do anything else in JavaScript.
- `_id` is always a string. There are no migrations: a new field must work when old records don't have it. Something that must run once goes into a start-up step in `src/server.js` that is safe to repeat.
- Errors: `throw Object.assign(new Error("Text for the person"), { status: 400 })`. The text is shown to customers, so keep it plain.
- `requireUser` for customers, `requireAdmin` for admins (others get a 404). Always take the user from `req.user`, never from the request body, and check that an order or address belongs to them.
- Every admin change is written to the log with `audit(...)`. Changes that customers see must reach the website: admin routes do it automatically, anything else calls `refreshSite()`.
- A new public setting must be added to `PUBLIC_SETTINGS` in `src/routes/content.js`, otherwise the website never receives it.
- What comes in: text from visitors goes through `text`, `personName`, `email` or `newPassword` (`src/validate.js`), which also cut it before any pattern runs on it. What admins save must have a line in `SAVED` there, otherwise it is not saved.
- Limits: `perVisitor(limit, minutes)` from `src/limits.js` on every new route that writes, sends or costs money. The visitor's address is `req.ip` (`src/client-ip.js`), never a header.
- Looking something up and then saving because of it ("no account with this email yet") goes through a `queue()` from `src/turn.js`. Otherwise two requests at the same moment both save.
- Order IDs come from Shopify and are copied as they are (`src/orders.js`). Never number a Shopify order yourself.
- The assistant (`src/ai/`, on the website through `src/routes/chat.js`, on WhatsApp through `src/whatsapp.js`) only reads. Who may see what is decided from the session in `src/ai/tools.js`, never by the model. When a page or rule of the site changes, update `src/ai/site-guide.js` and `src/ai/pages.js`.
- WhatsApp: a customer is known only by the number that sent the message. One answer is one message, and WhatsApp refuses labels that are too long (`build()` in `src/whatsapp.js`).
- `src/ai/semantic.js` must stay identical to `../mirasha/lib/semantic.js`.
