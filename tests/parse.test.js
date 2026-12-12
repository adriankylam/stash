import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseCSV, parseDate, parseAmount, detectPreset, applyLayout, parseOFX, parseQIF, parseFirefly, sniff, tidyPayee } from '../public/assets/parse.js';

test('dates and amounts in Australian bank formats', () => {
  assert.equal(parseDate('01/12/2026'), '2026-12-01');
  assert.equal(parseDate('1/2/26'), '2026-02-01');
  assert.equal(parseDate('12/01/2026', 'mdy'), '2026-12-01');
  assert.equal(parseDate('01 Dec 26'), '2026-12-01');
  assert.equal(parseDate('1-Dec-2026'), '2026-12-01');
  assert.equal(parseDate('2026-12-01T10:00:00+11:00'), '2026-12-01');
  assert.equal(parseDate('20261201120000[+11:EST]'), '2026-12-01');
  assert.equal(parseDate('31/02/2026'), null);
  assert.equal(parseAmount('-1,234.56'), -123456);
  assert.equal(parseAmount('$12.30'), 1230);
  assert.equal(parseAmount('(12.30)'), -1230);
  assert.equal(parseAmount('12.30 DR'), -1230);
  assert.equal(parseAmount('+45'), 4500);
  assert.equal(parseAmount(''), null);
  assert.equal(parseAmount('abc'), null);
});

test('CommBank (no header) is detected and read', () => {
  const rows = parseCSV('01/12/2026,"-45.50","EFTPOS PURCHASE WOOLWORTHS 1234 MELBOURNE AU Card xx1234","+954.50"\r\n02/12/2026,"+3000.00","Salary ACME","+3954.50"\n');
  const p = detectPreset(rows);
  assert.equal(p.id, 'commbank');
  const { rows: out, problems } = applyLayout(rows, p);
  assert.equal(problems.length, 0);
  assert.deepEqual(out[0], { date: '2026-12-01', amount: -4550, payee: 'WOOLWORTHS 1234 MELBOURNE', description: 'EFTPOS PURCHASE WOOLWORTHS 1234 MELBOURNE AU Card xx1234' });
  assert.equal(out[1].amount, 300000);
});

test('Westpac debit and credit columns', () => {
  const rows = parseCSV('Bank Account,Date,Narrative,Debit Amount,Credit Amount,Balance,Categories,Serial\n032000123456,01/12/2026,COLES 0420 PRAHRAN,42.10,,100.00,OTHER,\n032000123456,02/12/2026,PAY ACME,,2000.00,2100.00,INC,\n');
  const p = detectPreset(rows);
  assert.equal(p.id, 'westpac');
  const { rows: out } = applyLayout(rows, p);
  assert.deepEqual(out.map((r) => r.amount), [-4210, 200000]);
});

test('OFX and QIF', () => {
  const ofx = `OFXHEADER:100\nDATA:OFXSGML\n<OFX><BANKMSGSRSV1><STMTTRNRS><STMTRS><CURDEF>AUD<BANKACCTFROM><ACCTID>123<BANKTRANLIST>
<STMTTRN><TRNTYPE>DEBIT<DTPOSTED>20261201<TRNAMT>-12.50<FITID>abc1<NAME>CAFE &amp; CO<MEMO>Card purchase
<STMTTRN><TRNTYPE>CREDIT<DTPOSTED>20261202120000<TRNAMT>100.00<FITID>abc2<NAME>REFUND
</BANKTRANLIST></STMTRS></STMTTRNRS></BANKMSGSRSV1></OFX>`;
  assert.equal(sniff('x.ofx', ofx), 'ofx');
  const o = parseOFX(ofx);
  assert.equal(o.rows.length, 2);
  assert.deepEqual(o.rows[0], { date: '2026-12-01', amount: -1250, payee: 'CAFE & CO', description: 'CAFE & CO Card purchase', external_id: 'abc1' });
  assert.equal(o.currency, 'AUD');
  const q = parseQIF('!Type:Bank\nD01/12/2026\nT-20.00\nPMYER\nLClothing\n^\nD02/12/26\nT5.00\nPInterest\n^\n');
  assert.deepEqual(q.rows.map((r) => [r.date, r.amount, r.category]), [['2026-12-01', -2000, 'Clothing'], ['2026-12-02', 500, undefined]]);
});

test('Firefly III export', () => {
  const csv = 'user_id,group_id,journal_id,type,amount,foreign_amount,currency_code,description,date,source_name,source_type,destination_name,destination_type,category,tags,notes\n'
    + '1,10,11,Opening balance,500.00,,AUD,Start,2026-01-01T00:00:00+11:00,Initial balance for "ING",Initial balance account,ING,Asset account,,,\n'
    + '1,12,13,Withdrawal,-42.00,,AUD,Groceries,2026-01-02T00:00:00+11:00,ING,Asset account,Coles,Expense account,Groceries,"food,weekly",\n'
    + '1,14,15,Transfer,100.00,,AUD,Save,2026-01-03T00:00:00+11:00,ING,Asset account,ING Savings,Asset account,,,\n'
    + '1,16,17,Deposit,2000.00,,AUD,Pay,2026-01-04T00:00:00+11:00,ACME,Revenue account,ING,Asset account,Salary,,\n';
  assert.equal(sniff('export.csv', csv), 'firefly');
  const f = parseFirefly(csv);
  assert.equal(f.accounts.find((a) => a.name === 'ING').opening_balance, 50000);
  assert.deepEqual(f.transactions.map((t) => [t.kind, t.account, t.amount, t.payee || t.to_account]), [
    ['expense', 'ING', 4200, 'Coles'], ['transfer', 'ING', 10000, 'ING Savings'], ['income', 'ING', 200000, 'ACME']]);
  assert.deepEqual(f.transactions[0].tags, ['food', 'weekly']);
});

test('payee tidying', () => {
  assert.equal(tidyPayee('VISA PURCHASE 01/12 NETFLIX.COM MELBOURNE AU Card xx9876'), 'NETFLIX.COM MELBOURNE');
  assert.equal(tidyPayee('Direct Debit 123456 TELSTRA'), 'Direct Debit 123456 TELSTRA');
});
