# Stash

Adrian's personal finance manager: accounts, transactions, budgets, bills, savings goals,
recurring transactions, rules and reports. It is in the spirit of Firefly III, with its own
name, look and code. It runs as one Cloudflare Worker with D1 (and R2 for receipts) on the
Workers Free plan, behind Cloudflare Access.

**No money data ever goes in this repo.** The repo is public. Your data lives only in your
D1 database and R2 bucket. Tests and the local demo use made-up numbers (`tests/demo.js`).

## What it does

- **Accounts**: bank, savings, cash, credit card, loan and investment accounts, in any currency.
  Balances and net worth are kept up to date. You can reconcile an account against a statement.
- **Transactions**: money out, money in and transfers. A transaction can be split over
  categories and can have tags, notes, a bill, a goal and attached receipts. Bulk edits are
  supported, and search covers payee, description, notes and tags.
- **Budgets**: a monthly amount per category, which can differ in a given month, with optional
  rollover of unspent money (or overspending).
- **Bills and subscriptions**: what's due, what's paid and what's missed. Payments are matched
  by text and amount range.
- **Savings goals**: a target and date, with money added by hand or by transfers.
- **Recurring transactions**: added automatically on the first visit of the day, or held until
  you confirm them.
- **Rules**: conditions on payee, description, amount, account and so on, and actions such as
  set category, add tag, link bill or make a transfer. Rules run on imports and new transactions,
  and you can test them or run them over past transactions.
- **Reports**: money in and out, spending by category per month, income, net worth, top payees
  and tags. Periods include the Australian financial year.
- **Import**: CSV with layouts for CommBank, NAB, ANZ, Westpac, ING, Up and Macquarie, plus any
  other layout you pick by hand and save. Also OFX/QFX, QIF, Firefly III's transactions export,
  and live **Up Bank** sync. Duplicates are skipped, and anything that looks like a transaction
  you entered by hand is flagged.
- **Investments**: shares, ETFs, funds, bonds and crypto held in portfolios, each linked to a
  cash account. Buys, sells, dividends (with franking credits), fees, taxes, splits, and
  transfers in, out and between portfolios; the cash side is booked for you. Pages for holdings,
  performance (time-weighted and money-weighted return, drawdown, monthly returns, compare with
  an index), allocation by your own classifications with targets and rebalancing, and income and
  tax (dividends and first-in-first-out capital gains by financial year). Imports broker CSVs
  (CommSec, SelfWealth, Stake, Pearler, Sharesies, Raiz, or any layout) and Portfolio
  Performance's CSV export. Portfolio market value counts towards net worth.
- **Export**: everything as JSON (which Import can restore), or transactions as CSV.

The bank layouts are best guesses at each bank's current export. If a file doesn't fit, pick
the columns on the import screen and save the layout.

## Run it locally

```sh
npm test                      # API and parser tests (Node 22+, no packages)
DEMO=1 node --import ./tests/cf-shim.mjs .github/serve.mjs # http://localhost:8787 with made-up demo data
npm run check                 # style check, kit check, wrangler dry run
```

GitHub Actions are off for now, so run `npm test` and `npm run check` before pushing.
Workers Builds deploys `main`.

## Setup (Cloudflare)

1. D1 database `stash`: put its id in `wrangler.jsonc` (`database_id`).
2. R2 bucket `stash-files` (optional: without it, attachments are off).
3. Worker `stash` from this repo (Workers Builds), on a custom domain, with no workers.dev or
   preview URLs.
4. A Cloudflare Access application for the whole domain (your email only).
5. Worker secrets: `ACCESS_TEAM`, `ACCESS_AUD`, `ALLOWED_EMAIL`, and optionally `UP_TOKEN`
   (an Up personal access token, for Up sync).
6. Optional price-feed keys: `EODHD_KEY` (EOD Historical Data) and `ALPHAVANTAGE_KEY`.
   Without them, prices come from Yahoo Finance's public chart data (no key; use ASX tickers
   such as `VAS.AX`), CoinGecko for crypto and Frankfurter for exchange rates. You can also type
   prices in or import a price CSV. Prices refresh when you open the app (at most 25 securities
   per request, older than 30 minutes); there's no cron.

## How it stays inside the free limits

- Balances, monthly category totals and monthly account changes are kept by triggers. The
  overview, budgets and reports read those small tables, never the transaction history.
- Every query reads through an index. Payee and tag reports read at most 13 months.
- There are no cron jobs: due recurring transactions and exchange rates (Frankfurter, ECB
  reference rates, only when an account uses another currency) are handled on the first page
  load of each day.
- Imports are sent 500 rows at a time. An Up sync uses at most about 40 requests to Up and
  resumes where it stopped.

## API

Everything is under `/api/v1`, behind Access. Writes need `x-stash: 1`, the same origin, and
JSON. Amounts are in cents and dates are `YYYY-MM-DD`. `GET /api/v1/health` is readable by an
Access service token (`SERVICE_TOKEN_ID`) for a future dashboard. Stash isn't connected to the
other apps yet, on purpose.
