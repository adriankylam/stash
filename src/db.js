// D1 schema and migrations. The Worker applies them itself on first use (one cheap read per
// isolate after that), so a deploy never needs a separate migration step.
// Rules: only add numbered migrations at the end, never edit an old one, and keep each one
// backward compatible (add columns/tables; don't drop what running code reads).
//
// Money is whole cents (INTEGER). Dates are local calendar dates 'YYYY-MM-DD' (the app's time
// zone, Australia/Melbourne by default). Months are 'YYYY-MM'.
//
// Read budget (the D1 free read limit is shared by every app on the account):
//   - Every query reads through an index; no COUNT(*) or full scans per request.
//   - Account balances live on the account row, kept by triggers on transactions.
//   - Spending per month and category lives in `month_totals` (kept by triggers on `lines`),
//     and money in/out per account and month in `account_months`. The dashboard, budgets
//     and most reports read only those small tables, never the transactions themselves.

export const MIGRATIONS = [
  // 1: first version
  [
    `CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT)`,
    // Bank, savings, cash, credit card, loan, investment. balance = opening_balance + every
    // transaction (kept by triggers below), in the account's own currency.
    `CREATE TABLE IF NOT EXISTS accounts (
      id TEXT PRIMARY KEY, name TEXT NOT NULL, kind TEXT NOT NULL DEFAULT 'bank',
      currency TEXT NOT NULL DEFAULT 'AUD', opening_balance INTEGER NOT NULL DEFAULT 0, opening_date TEXT,
      balance INTEGER NOT NULL DEFAULT 0, institution TEXT, number TEXT, notes TEXT, color TEXT,
      credit_limit INTEGER, net_worth INTEGER NOT NULL DEFAULT 1, archived INTEGER NOT NULL DEFAULT 0,
      pos INTEGER NOT NULL DEFAULT 0, up_id TEXT,
      created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL)`,
    `CREATE UNIQUE INDEX IF NOT EXISTS accounts_up ON accounts(up_id) WHERE up_id IS NOT NULL`,
    `CREATE TRIGGER IF NOT EXISTS accounts_open AFTER UPDATE OF opening_balance ON accounts BEGIN
      UPDATE accounts SET balance = balance - old.opening_balance + new.opening_balance WHERE id = new.id; END`,
    // Spending and income categories, one level of sub-categories. budget = the usual monthly
    // amount (null = no budget); a month can differ (budget_months).
    `CREATE TABLE IF NOT EXISTS categories (
      id TEXT PRIMARY KEY, name TEXT NOT NULL, parent_id TEXT, kind TEXT NOT NULL DEFAULT 'expense',
      color TEXT, icon TEXT, budget INTEGER, rollover INTEGER NOT NULL DEFAULT 0,
      archived INTEGER NOT NULL DEFAULT 0, pos INTEGER NOT NULL DEFAULT 0,
      created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL)`,
    `CREATE TABLE IF NOT EXISTS budget_months (
      category_id TEXT NOT NULL, month TEXT NOT NULL, amount INTEGER NOT NULL,
      PRIMARY KEY (category_id, month))`,
    // One row per transaction. kind: expense | income | transfer. amount is positive, in the
    // account's currency; a transfer also has to_account_id and to_amount (the other account's
    // currency). base_amount is the amount in the base currency (AUD) on the day.
    `CREATE TABLE IF NOT EXISTS transactions (
      id TEXT PRIMARY KEY, date TEXT NOT NULL, kind TEXT NOT NULL,
      account_id TEXT NOT NULL, to_account_id TEXT,
      amount INTEGER NOT NULL, to_amount INTEGER, base_amount INTEGER NOT NULL,
      payee TEXT NOT NULL DEFAULT '', description TEXT NOT NULL DEFAULT '', notes TEXT NOT NULL DEFAULT '',
      tags TEXT NOT NULL DEFAULT '[]', category_id TEXT, split INTEGER NOT NULL DEFAULT 0,
      bill_id TEXT, goal_id TEXT, recurring_id TEXT,
      import_hash TEXT, external_id TEXT, source TEXT,
      pending INTEGER NOT NULL DEFAULT 0, reconciled INTEGER NOT NULL DEFAULT 0, files INTEGER NOT NULL DEFAULT 0,
      created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL)`,
    `CREATE INDEX IF NOT EXISTS tx_date ON transactions(date, created_at)`,
    `CREATE INDEX IF NOT EXISTS tx_account ON transactions(account_id, date)`,
    `CREATE INDEX IF NOT EXISTS tx_to_account ON transactions(to_account_id, date) WHERE to_account_id IS NOT NULL`,
    `CREATE INDEX IF NOT EXISTS tx_category ON transactions(category_id, date)`,
    `CREATE INDEX IF NOT EXISTS tx_bill ON transactions(bill_id, date) WHERE bill_id IS NOT NULL`,
    `CREATE INDEX IF NOT EXISTS tx_payee ON transactions(payee COLLATE NOCASE, date)`,
    `CREATE UNIQUE INDEX IF NOT EXISTS tx_import ON transactions(account_id, import_hash) WHERE import_hash IS NOT NULL`,
    `CREATE UNIQUE INDEX IF NOT EXISTS tx_external ON transactions(account_id, external_id) WHERE external_id IS NOT NULL`,
    `CREATE TRIGGER IF NOT EXISTS tx_ai AFTER INSERT ON transactions BEGIN
      UPDATE accounts SET balance = balance + CASE new.kind WHEN 'income' THEN new.amount ELSE -new.amount END WHERE id = new.account_id;
      UPDATE accounts SET balance = balance + new.to_amount WHERE new.kind = 'transfer' AND id = new.to_account_id;
      INSERT INTO account_months (account_id, month, delta) VALUES (new.account_id, substr(new.date, 1, 7), CASE new.kind WHEN 'income' THEN new.amount ELSE -new.amount END)
        ON CONFLICT(account_id, month) DO UPDATE SET delta = delta + excluded.delta;
      INSERT INTO account_months (account_id, month, delta) SELECT new.to_account_id, substr(new.date, 1, 7), new.to_amount WHERE new.kind = 'transfer' AND new.to_account_id IS NOT NULL
        ON CONFLICT(account_id, month) DO UPDATE SET delta = delta + excluded.delta;
      UPDATE totals SET transactions = transactions + 1 WHERE id = 1;
      INSERT INTO tx_fts(rowid, payee, description, notes, tags) VALUES (new.rowid, new.payee, new.description, new.notes, new.tags); END`,
    `CREATE TRIGGER IF NOT EXISTS tx_ad AFTER DELETE ON transactions BEGIN
      UPDATE accounts SET balance = balance - CASE old.kind WHEN 'income' THEN old.amount ELSE -old.amount END WHERE id = old.account_id;
      UPDATE accounts SET balance = balance - old.to_amount WHERE old.kind = 'transfer' AND id = old.to_account_id;
      UPDATE account_months SET delta = delta - CASE old.kind WHEN 'income' THEN old.amount ELSE -old.amount END WHERE account_id = old.account_id AND month = substr(old.date, 1, 7);
      UPDATE account_months SET delta = delta - old.to_amount WHERE old.kind = 'transfer' AND account_id = old.to_account_id AND month = substr(old.date, 1, 7);
      UPDATE totals SET transactions = transactions - 1 WHERE id = 1;
      INSERT INTO tx_fts(tx_fts, rowid, payee, description, notes, tags) VALUES ('delete', old.rowid, old.payee, old.description, old.notes, old.tags); END`,
    `CREATE TRIGGER IF NOT EXISTS tx_au_money AFTER UPDATE OF kind, account_id, to_account_id, amount, to_amount, date ON transactions BEGIN
      UPDATE accounts SET balance = balance - CASE old.kind WHEN 'income' THEN old.amount ELSE -old.amount END WHERE id = old.account_id;
      UPDATE accounts SET balance = balance - old.to_amount WHERE old.kind = 'transfer' AND id = old.to_account_id;
      UPDATE account_months SET delta = delta - CASE old.kind WHEN 'income' THEN old.amount ELSE -old.amount END WHERE account_id = old.account_id AND month = substr(old.date, 1, 7);
      UPDATE account_months SET delta = delta - old.to_amount WHERE old.kind = 'transfer' AND account_id = old.to_account_id AND month = substr(old.date, 1, 7);
      UPDATE accounts SET balance = balance + CASE new.kind WHEN 'income' THEN new.amount ELSE -new.amount END WHERE id = new.account_id;
      UPDATE accounts SET balance = balance + new.to_amount WHERE new.kind = 'transfer' AND id = new.to_account_id;
      INSERT INTO account_months (account_id, month, delta) VALUES (new.account_id, substr(new.date, 1, 7), CASE new.kind WHEN 'income' THEN new.amount ELSE -new.amount END)
        ON CONFLICT(account_id, month) DO UPDATE SET delta = delta + excluded.delta;
      INSERT INTO account_months (account_id, month, delta) SELECT new.to_account_id, substr(new.date, 1, 7), new.to_amount WHERE new.kind = 'transfer' AND new.to_account_id IS NOT NULL
        ON CONFLICT(account_id, month) DO UPDATE SET delta = delta + excluded.delta; END`,
    `CREATE TRIGGER IF NOT EXISTS tx_au_text AFTER UPDATE OF payee, description, notes, tags ON transactions BEGIN
      INSERT INTO tx_fts(tx_fts, rowid, payee, description, notes, tags) VALUES ('delete', old.rowid, old.payee, old.description, old.notes, old.tags);
      INSERT INTO tx_fts(rowid, payee, description, notes, tags) VALUES (new.rowid, new.payee, new.description, new.notes, new.tags); END`,
    `CREATE VIRTUAL TABLE IF NOT EXISTS tx_fts USING fts5(
      payee, description, notes, tags, content='transactions', content_rowid='rowid', tokenize='unicode61 remove_diacritics 2')`,
    // Category lines of an expense or income (one, or several for a split), in the base
    // currency. Transfers have none. Kept in step by src/ledger.js.
    `CREATE TABLE IF NOT EXISTS lines (
      txn_id TEXT NOT NULL, n INTEGER NOT NULL, month TEXT NOT NULL, kind TEXT NOT NULL,
      category_id TEXT, amount INTEGER NOT NULL, note TEXT NOT NULL DEFAULT '',
      PRIMARY KEY (txn_id, n))`,
    `CREATE TRIGGER IF NOT EXISTS lines_ai AFTER INSERT ON lines BEGIN
      INSERT INTO month_totals (month, category_id, kind, amount, count) VALUES (new.month, coalesce(new.category_id, ''), new.kind, new.amount, 1)
        ON CONFLICT(month, category_id, kind) DO UPDATE SET amount = amount + excluded.amount, count = count + 1; END`,
    `CREATE TRIGGER IF NOT EXISTS lines_au AFTER UPDATE OF category_id, amount, month, kind ON lines BEGIN
      UPDATE month_totals SET amount = amount - old.amount, count = count - 1
        WHERE month = old.month AND category_id = coalesce(old.category_id, '') AND kind = old.kind;
      INSERT INTO month_totals (month, category_id, kind, amount, count) VALUES (new.month, coalesce(new.category_id, ''), new.kind, new.amount, 1)
        ON CONFLICT(month, category_id, kind) DO UPDATE SET amount = amount + excluded.amount, count = count + 1; END`,
    `CREATE INDEX IF NOT EXISTS lines_category ON lines(category_id, month)`,
    `CREATE TRIGGER IF NOT EXISTS lines_ad AFTER DELETE ON lines BEGIN
      UPDATE month_totals SET amount = amount - old.amount, count = count - 1
        WHERE month = old.month AND category_id = coalesce(old.category_id, '') AND kind = old.kind; END`,
    `CREATE TABLE IF NOT EXISTS month_totals (
      month TEXT NOT NULL, category_id TEXT NOT NULL, kind TEXT NOT NULL,
      amount INTEGER NOT NULL DEFAULT 0, count INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (month, category_id, kind))`,
    `CREATE TABLE IF NOT EXISTS account_months (
      account_id TEXT NOT NULL, month TEXT NOT NULL, delta INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (account_id, month))`,
    // Payee names seen before, for suggestions and the usual category.
    `CREATE TABLE IF NOT EXISTS payees (
      name TEXT PRIMARY KEY COLLATE NOCASE, category_id TEXT, uses INTEGER NOT NULL DEFAULT 0, last_date TEXT)`,
    // Savings goals: money put aside (events) toward a target, in one account.
    `CREATE TABLE IF NOT EXISTS goals (
      id TEXT PRIMARY KEY, name TEXT NOT NULL, account_id TEXT, target INTEGER NOT NULL DEFAULT 0,
      target_date TEXT, saved INTEGER NOT NULL DEFAULT 0, color TEXT, notes TEXT NOT NULL DEFAULT '',
      archived INTEGER NOT NULL DEFAULT 0, pos INTEGER NOT NULL DEFAULT 0,
      created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL)`,
    `CREATE TABLE IF NOT EXISTS goal_events (
      id INTEGER PRIMARY KEY AUTOINCREMENT, goal_id TEXT NOT NULL, date TEXT NOT NULL,
      amount INTEGER NOT NULL, note TEXT NOT NULL DEFAULT '', txn_id TEXT)`,
    `CREATE INDEX IF NOT EXISTS goal_events_goal ON goal_events(goal_id, date)`,
    `CREATE INDEX IF NOT EXISTS goal_events_txn ON goal_events(txn_id) WHERE txn_id IS NOT NULL`,
    `CREATE TRIGGER IF NOT EXISTS goal_events_ai AFTER INSERT ON goal_events BEGIN
      UPDATE goals SET saved = saved + new.amount WHERE id = new.goal_id; END`,
    `CREATE TRIGGER IF NOT EXISTS goal_events_ad AFTER DELETE ON goal_events BEGIN
      UPDATE goals SET saved = saved - old.amount WHERE id = old.goal_id; END`,
    // Bills and subscriptions: expected every N weeks/months from `anchor`, amount within
    // [amount_min, amount_max]. `match` finds payments by payee or description.
    `CREATE TABLE IF NOT EXISTS bills (
      id TEXT PRIMARY KEY, name TEXT NOT NULL, amount_min INTEGER NOT NULL, amount_max INTEGER NOT NULL,
      freq TEXT NOT NULL DEFAULT 'monthly', every INTEGER NOT NULL DEFAULT 1, anchor TEXT NOT NULL, end_date TEXT,
      account_id TEXT, category_id TEXT, match TEXT NOT NULL DEFAULT '', active INTEGER NOT NULL DEFAULT 1,
      notes TEXT NOT NULL DEFAULT '', created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL)`,
    // Recurring transactions: a template made into a real transaction on each date.
    `CREATE TABLE IF NOT EXISTS recurring (
      id TEXT PRIMARY KEY, name TEXT NOT NULL, template TEXT NOT NULL,
      freq TEXT NOT NULL DEFAULT 'monthly', every INTEGER NOT NULL DEFAULT 1, anchor TEXT NOT NULL, next_date TEXT NOT NULL, end_date TEXT,
      auto INTEGER NOT NULL DEFAULT 1, active INTEGER NOT NULL DEFAULT 1,
      created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL)`,
    `CREATE INDEX IF NOT EXISTS recurring_next ON recurring(next_date) WHERE active = 1`,
    // Rules: when the conditions match, the actions run (on import, on new transactions,
    // or on request over past ones). Kept in order by pos.
    `CREATE TABLE IF NOT EXISTS rules (
      id TEXT PRIMARY KEY, name TEXT NOT NULL, pos INTEGER NOT NULL DEFAULT 0, active INTEGER NOT NULL DEFAULT 1,
      match_all INTEGER NOT NULL DEFAULT 1, conditions TEXT NOT NULL DEFAULT '[]', actions TEXT NOT NULL DEFAULT '[]',
      stop INTEGER NOT NULL DEFAULT 0, hits INTEGER NOT NULL DEFAULT 0,
      created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL)`,
    // Saved CSV layouts (column mapping per bank).
    `CREATE TABLE IF NOT EXISTS presets (
      id TEXT PRIMARY KEY, name TEXT NOT NULL, config TEXT NOT NULL, created_at INTEGER NOT NULL)`,
    // Receipts and statements attached to transactions (bytes in R2 under files/<key>).
    `CREATE TABLE IF NOT EXISTS files (
      key TEXT PRIMARY KEY, txn_id TEXT NOT NULL, name TEXT NOT NULL, type TEXT NOT NULL,
      size INTEGER NOT NULL, created_at INTEGER NOT NULL)`,
    `CREATE INDEX IF NOT EXISTS files_txn ON files(txn_id)`,
    `CREATE TRIGGER IF NOT EXISTS files_ai AFTER INSERT ON files BEGIN
      UPDATE totals SET files = files + 1, file_bytes = file_bytes + new.size WHERE id = 1;
      UPDATE transactions SET files = files + 1 WHERE id = new.txn_id; END`,
    `CREATE TRIGGER IF NOT EXISTS files_ad AFTER DELETE ON files BEGIN
      UPDATE totals SET files = files - 1, file_bytes = file_bytes - old.size WHERE id = 1;
      UPDATE transactions SET files = files - 1 WHERE id = old.txn_id; END`,
    `CREATE TABLE IF NOT EXISTS totals (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      transactions INTEGER NOT NULL DEFAULT 0, files INTEGER NOT NULL DEFAULT 0, file_bytes INTEGER NOT NULL DEFAULT 0)`,
    `INSERT OR IGNORE INTO totals (id) VALUES (1)`,
    `INSERT OR IGNORE INTO meta (key, value) VALUES ('installed_at', CAST(strftime('%s', 'now') AS INTEGER) * 1000)`,
  ],
  // 2: investments (securities, prices, portfolios, trades, classifications)
  [
    // A share, ETF, fund, crypto coin, bond, index or exchange rate. price = the latest close
    // in the security's currency; feed/feed_ticker say where prices come from (src/prices.js).
    // split_adjusted = the feed divides old prices by later splits (Yahoo does).
    `CREATE TABLE IF NOT EXISTS securities (
      id TEXT PRIMARY KEY, name TEXT NOT NULL, kind TEXT NOT NULL DEFAULT 'share', ticker TEXT, isin TEXT,
      currency TEXT NOT NULL DEFAULT 'AUD', exchange TEXT, feed TEXT NOT NULL DEFAULT 'yahoo', feed_ticker TEXT,
      split_adjusted INTEGER NOT NULL DEFAULT 1, price REAL, price_date TEXT, prev_price REAL, checked_at INTEGER,
      feed_error TEXT, events TEXT, watch INTEGER NOT NULL DEFAULT 0, archived INTEGER NOT NULL DEFAULT 0,
      notes TEXT NOT NULL DEFAULT '', created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL)`,
    `CREATE INDEX IF NOT EXISTS securities_ticker ON securities(ticker COLLATE NOCASE)`,
    `CREATE INDEX IF NOT EXISTS securities_isin ON securities(isin) WHERE isin IS NOT NULL`,
    // Daily closes, one row per security and year: data = {"MM-DD": close}.
    `CREATE TABLE IF NOT EXISTS price_years (
      security_id TEXT NOT NULL, year INTEGER NOT NULL, data TEXT NOT NULL, PRIMARY KEY (security_id, year))`,
    // A portfolio (brokerage account). account_id is its own Stash account (kind investment,
    // shown at market value); cash_account_id is where trade money comes from and goes to.
    `CREATE TABLE IF NOT EXISTS portfolios (
      id TEXT PRIMARY KEY, name TEXT NOT NULL, account_id TEXT NOT NULL, cash_account_id TEXT,
      currency TEXT NOT NULL DEFAULT 'AUD', notes TEXT NOT NULL DEFAULT '', archived INTEGER NOT NULL DEFAULT 0,
      pos INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL)`,
    // Trades: see public/assets/perf.js for the types. Money in cents of the portfolio's
    // currency; fx = portfolio currency per 1 unit of the security's currency.
    `CREATE TABLE IF NOT EXISTS trades (
      id TEXT PRIMARY KEY, portfolio_id TEXT NOT NULL, security_id TEXT, date TEXT NOT NULL, type TEXT NOT NULL,
      shares REAL NOT NULL DEFAULT 0, amount INTEGER NOT NULL DEFAULT 0, fees INTEGER NOT NULL DEFAULT 0,
      taxes INTEGER NOT NULL DEFAULT 0, franking INTEGER NOT NULL DEFAULT 0, fx REAL NOT NULL DEFAULT 1, ratio REAL,
      to_portfolio_id TEXT, txn_id TEXT, note TEXT NOT NULL DEFAULT '', import_hash TEXT, source TEXT,
      created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL)`,
    `CREATE INDEX IF NOT EXISTS trades_portfolio ON trades(portfolio_id, date)`,
    `CREATE INDEX IF NOT EXISTS trades_security ON trades(security_id, date)`,
    `CREATE INDEX IF NOT EXISTS trades_txn ON trades(txn_id) WHERE txn_id IS NOT NULL`,
    `CREATE UNIQUE INDEX IF NOT EXISTS trades_import ON trades(portfolio_id, import_hash) WHERE import_hash IS NOT NULL`,
    // Classifications (asset class, region, sector...): a tree of classes with target shares
    // of their parent, and securities or accounts assigned to classes (weight 0..1).
    `CREATE TABLE IF NOT EXISTS taxonomies (
      id TEXT PRIMARY KEY, name TEXT NOT NULL, pos INTEGER NOT NULL DEFAULT 0,
      created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL)`,
    `CREATE TABLE IF NOT EXISTS tax_classes (
      id TEXT PRIMARY KEY, taxonomy_id TEXT NOT NULL, parent_id TEXT, name TEXT NOT NULL, color TEXT,
      target REAL, pos INTEGER NOT NULL DEFAULT 0)`,
    `CREATE INDEX IF NOT EXISTS tax_classes_tax ON tax_classes(taxonomy_id, pos)`,
    `CREATE TABLE IF NOT EXISTS tax_assign (
      taxonomy_id TEXT NOT NULL, class_id TEXT NOT NULL, item_id TEXT NOT NULL, weight REAL NOT NULL DEFAULT 1,
      PRIMARY KEY (class_id, item_id))`,
    `CREATE INDEX IF NOT EXISTS tax_assign_tax ON tax_assign(taxonomy_id)`,
  ],
  // 3: subscriptions. A bill can be a subscription with renewal details; Kennel's 8 AM job
  // reads the reminders due (StashSubs in src/worker.js) and sends them as Howl alerts.
  //   kind: 'bill' | 'subscription'. remind: '' = the usual days, 'off', or days like '14,7,1'.
  //   cancel_days: notice needed to cancel (reminders count to that deadline instead).
  //   trial_end: a free trial's last day. auto_renew: 0 = renew by hand. tag: e.g. 'tech'
  //   (Kennel's Renewals page shows those). ext_id: where it was moved from (kennel:<id>).
  //   price_seen: the payment whose price change was last alerted.
  [
    `ALTER TABLE bills ADD COLUMN kind TEXT NOT NULL DEFAULT 'bill'`,
    `ALTER TABLE bills ADD COLUMN remind TEXT NOT NULL DEFAULT ''`,
    `ALTER TABLE bills ADD COLUMN cancel_days INTEGER NOT NULL DEFAULT 0`,
    `ALTER TABLE bills ADD COLUMN trial_end TEXT`,
    `ALTER TABLE bills ADD COLUMN auto_renew INTEGER NOT NULL DEFAULT 1`,
    `ALTER TABLE bills ADD COLUMN url TEXT NOT NULL DEFAULT ''`,
    `ALTER TABLE bills ADD COLUMN tag TEXT NOT NULL DEFAULT ''`,
    `ALTER TABLE bills ADD COLUMN ext_id TEXT`,
    `ALTER TABLE bills ADD COLUMN price_seen TEXT`,
    `CREATE UNIQUE INDEX IF NOT EXISTS bills_ext ON bills(ext_id) WHERE ext_id IS NOT NULL`,
  ],
];

let ready = null; // per isolate: the schema check runs once

export function resetSchemaCache() { ready = null; }

export async function ensureSchema(db) {
  if (!db) throw new Error('The DB binding is missing');
  if (!ready) {
    ready = (async () => {
      let version = 0;
      try {
        const row = await db.prepare(`SELECT value FROM meta WHERE key = 'schema'`).first();
        version = row ? Number(row.value) : 0;
      } catch { version = 0; }
      for (let i = version; i < MIGRATIONS.length; i++) {
        const stmts = MIGRATIONS[i].map((sql) => db.prepare(sql));
        stmts.push(db.prepare(`INSERT INTO meta (key, value) VALUES ('schema', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value`).bind(String(i + 1)));
        await db.batch(stmts);
      }
    })().catch((err) => { ready = null; throw err; });
  }
  return ready;
}
