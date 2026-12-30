// RudraX POS - Customers route
// GET  /api/customers?search=      -> list/search (used by CustomerPickScreen)
// GET  /api/customers/directory    -> filtered list for the Customer List screen (new)
// GET  /api/customers/groups       -> customer groups (new, currently stubbed)
// GET  /api/customers/:id          -> one customer
// POST /api/customers              -> add (used by the new Add Customer dialog)
// PUT  /api/customers/:id          -> update
//
// ASSUMPTIONS TO VERIFY: this assumes ../db/pool exports a `pool` with a
// `.query(sql, params)` method, matching the style your other route files
// (auth.js, items.js, sales.js) already use. If your pool.js exports
// something different, adjust the `require` line and the `pool.query(...)`
// calls to match your existing pattern.

const express = require('express');
const router = express.Router();
const pool = require('../db/pool');

function numOrNull(v) {
  if (v === undefined || v === null || v === '') return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

// ---------------------------------------------------------------------
// GET /api/customers?search=
// (unchanged -- this is what Cash Register's CustomerPickScreen calls,
// and it expects a plain array back, so it's left exactly as it was.)
// ---------------------------------------------------------------------
router.get('/', async (req, res) => {
  try {
    const search = (req.query.search || '').trim();
    let result;
    if (search) {
      result = await pool.query(
        `SELECT * FROM customers
         WHERE name ILIKE $1 OR phone ILIKE $1 OR email ILIKE $1
            OR first_name ILIKE $1 OR last_name ILIKE $1
         ORDER BY name NULLS LAST
         LIMIT 50`,
        [`%${search}%`]
      );
    } else {
      result = await pool.query('SELECT * FROM customers ORDER BY customer_id DESC LIMIT 50');
    }
    res.json(result.rows);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Failed to load customers' });
  }
});

// ---------------------------------------------------------------------
// GET /api/customers/directory
// New: backs the Customer List screen (search, status, amount-range and
// date-range filters). Kept as its own route and its own response shape
// ({rows, total} with the extra computed fields the list screen wants)
// rather than overloading GET / above, so the existing customer-picker
// flow in Cash Register can't be affected by anything here.
//
// Must be registered BEFORE GET /:id below, or Express would match
// "/directory" as if "directory" were a :id value.
// ---------------------------------------------------------------------
router.get('/directory', async (req, res) => {
  try {
    const {
      search,
      groupId, // accepted, currently has no effect -- see note below
      status, // 'active' | 'inactive' | omitted/'all'
      creditLimitMin, creditLimitMax,
      remainingLimitMin, remainingLimitMax,
      unsettleMin, unsettleMax,
      balanceMin, balanceMax,
      createdFrom, createdTo,
      birthFrom, birthTo,
      // storeCreditMin/Max intentionally not read -- see note below.
    } = req.query;

    const conditions = [];
    const params = [];
    const p = (v) => { params.push(v); return `$${params.length}`; };

    if (search) conditions.push(`c.name ILIKE ${p(`%${search}%`)}`);
    if (status === 'active' || status === 'inactive') conditions.push(`c.status = ${p(status)}`);

    // Remaining limit isn't a stored column (credit_limit - credit_balance,
    // floored at 0), so its range filter is applied as an expression rather
    // than a plain column comparison.
    const remMin = numOrNull(remainingLimitMin);
    const remMax = numOrNull(remainingLimitMax);
    const remainingExpr = 'GREATEST(COALESCE(c.credit_limit,0) - COALESCE(c.credit_balance,0), 0)';
    if (remMin !== null) conditions.push(`${remainingExpr} >= ${p(remMin)}`);
    if (remMax !== null) conditions.push(`${remainingExpr} <= ${p(remMax)}`);

    const clMin = numOrNull(creditLimitMin), clMax = numOrNull(creditLimitMax);
    if (clMin !== null) conditions.push(`c.credit_limit >= ${p(clMin)}`);
    if (clMax !== null) conditions.push(`c.credit_limit <= ${p(clMax)}`);

    const usMin = numOrNull(unsettleMin), usMax = numOrNull(unsettleMax);
    if (usMin !== null) conditions.push(`c.credit_balance >= ${p(usMin)}`);
    if (usMax !== null) conditions.push(`c.credit_balance <= ${p(usMax)}`);

    const balMin = numOrNull(balanceMin), balMax = numOrNull(balanceMax);
    if (balMin !== null) conditions.push(`c.balance >= ${p(balMin)}`);
    if (balMax !== null) conditions.push(`c.balance <= ${p(balMax)}`);

    if (createdFrom) conditions.push(`c.created_at >= ${p(createdFrom)}`);
    if (createdTo) conditions.push(`c.created_at < (${p(createdTo)}::date + interval '1 day')`);

    if (birthFrom) conditions.push(`c.date_of_birth >= ${p(birthFrom)}`);
    if (birthTo) conditions.push(`c.date_of_birth <= ${p(birthTo)}`);

    // groupId now has a real column behind it (customers.group_id, added
    // by migration_customer_groups.sql, which also created the
    // customer_groups table itself).
    if (groupId) conditions.push(`c.group_id = ${p(groupId)}`);

    // "Store credit" (the filter dialog's separate field from "Un-settle
    // amt.") also has no backing column -- credit_balance is Un-settle
    // amt. (confirmed), and there is nothing else on customers that could
    // represent a prepaid/store-credit balance. storeCreditMin/Max are
    // read by nothing above on purpose; the Flutter side disables that
    // field rather than send it.

    const where = conditions.length ? `WHERE ${conditions.join(' AND ')}` : '';
    const result = await pool.query(
      `SELECT c.customer_id, c.name, c.phone, c.credit_limit, c.credit_balance, c.balance,
              c.status, c.date_of_birth, c.created_at, c.card_no
       FROM customers c
       ${where}
       ORDER BY c.customer_id ASC`,
      params
    );

    const mapped = result.rows.map((r) => {
      const creditLimit = Number(r.credit_limit) || 0;
      const unsettleAmt = Number(r.credit_balance) || 0;
      const balance = Number(r.balance) || 0;
      return {
        customerId: r.customer_id,
        name: r.name,
        phone: r.phone,
        // Real card_no if the customer was given one through the new Add
        // Customer form; otherwise synthesized from customer_id so older
        // rows still show something in the same shape as the reference
        // mockup's card numbers, clearly not a real stored one.
        cardNo: r.card_no || `${100000000 + r.customer_id}`,
        creditLimit,
        unsettleAmt,
        remainingLimit: Math.max(creditLimit - unsettleAmt, 0),
        balance,
        status: r.status,
        dateOfBirth: r.date_of_birth,
      };
    });

    res.json({ rows: mapped, total: mapped.length });
  } catch (err) {
    console.error('GET /customers/directory failed:', err);
    res.status(500).json({ error: 'Failed to load customers' });
  }
});

// ---------------------------------------------------------------------
// GET/POST /api/customers/groups, PUT/DELETE /api/customers/groups/:id
// Real customer_groups CRUD -- requires migration_customer_groups.sql to
// have been run (creates the customer_groups table and customers.group_id).
//
// GET keeps returning a plain array (not {rows,total}) on purpose: the
// Customer List screen's existing "Customer group" filter picker already
// calls this expecting a plain array, and this keeps that working
// unchanged. The new Customer Group management screen computes its own
// "Total" from the array length client-side.
//
// Registered before GET /:id below for the same routing reason as
// /directory above -- otherwise Express would try to match "groups" (or
// "groups/5") as a customer :id.
// ---------------------------------------------------------------------
router.get('/groups', async (req, res) => {
  try {
    const { search, status } = req.query;
    const conditions = [];
    const params = [];
    const p = (v) => { params.push(v); return `$${params.length}`; };
    if (search) conditions.push(`name ILIKE ${p(`%${search}%`)}`);
    if (status === 'active' || status === 'inactive') conditions.push(`status = ${p(status)}`);
    const where = conditions.length ? `WHERE ${conditions.join(' AND ')}` : '';
    const result = await pool.query(
      `SELECT group_id, name, status, created_at, price_level FROM customer_groups ${where} ORDER BY name ASC`,
      params
    );
    res.json(
      result.rows.map((r) => ({
        groupId: r.group_id,
        name: r.name,
        status: r.status,
        createdAt: r.created_at,
        priceLevel: r.price_level,
      }))
    );
  } catch (err) {
    console.error('GET /customers/groups failed:', err);
    res.status(500).json({ error: 'Failed to load customer groups' });
  }
});

router.post('/groups', async (req, res) => {
  try {
    const { name, status, priceLevel } = req.body || {};
    if (!name || !name.trim()) return res.status(400).json({ error: 'Group name is required' });
    const result = await pool.query(
      `INSERT INTO customer_groups (store_id, name, status, price_level) VALUES ($1,$2,$3,$4) RETURNING *`,
      [
        1,
        name.trim(),
        status === 'inactive' ? 'inactive' : 'active',
        ['regular', 'wholesale', 'employee'].includes(priceLevel) ? priceLevel : 'regular',
      ]
    );
    const g = result.rows[0];
    res.status(201).json({ groupId: g.group_id, name: g.name, status: g.status, createdAt: g.created_at, priceLevel: g.price_level });
  } catch (err) {
    console.error('POST /customers/groups failed:', err);
    res.status(500).json({ error: 'Failed to add customer group' });
  }
});

router.put('/groups/:id', async (req, res) => {
  try {
    const { name, status, priceLevel } = req.body || {};
    const result = await pool.query(
      `UPDATE customer_groups SET
         name = COALESCE($1, name),
         status = COALESCE($2, status),
         price_level = COALESCE($3, price_level)
       WHERE group_id = $4
       RETURNING *`,
      [
        name && name.trim() ? name.trim() : null,
        status === 'active' || status === 'inactive' ? status : null,
        ['regular', 'wholesale', 'employee'].includes(priceLevel) ? priceLevel : null,
        req.params.id,
      ]
    );
    if (result.rows.length === 0) return res.status(404).json({ error: 'Customer group not found' });
    const g = result.rows[0];
    res.json({ groupId: g.group_id, name: g.name, status: g.status, createdAt: g.created_at, priceLevel: g.price_level });
  } catch (err) {
    console.error('PUT /customers/groups/:id failed:', err);
    res.status(500).json({ error: 'Failed to update customer group' });
  }
});

router.delete('/groups/:id', async (req, res) => {
  try {
    // Unassign (not delete) any customers in this group before removing it.
    await pool.query('UPDATE customers SET group_id = NULL WHERE group_id = $1', [req.params.id]);
    const result = await pool.query('DELETE FROM customer_groups WHERE group_id = $1 RETURNING group_id', [req.params.id]);
    if (result.rows.length === 0) return res.status(404).json({ error: 'Customer group not found' });
    res.json({ success: true });
  } catch (err) {
    console.error('DELETE /customers/groups/:id failed:', err);
    res.status(500).json({ error: 'Failed to delete customer group' });
  }
});

// ---------------------------------------------------------------------
// GET /api/customers/:id
// (unchanged)
// ---------------------------------------------------------------------
router.get('/:id', async (req, res) => {
  try {
    const result = await pool.query('SELECT * FROM customers WHERE customer_id = $1', [req.params.id]);
    if (result.rows.length === 0) return res.status(404).json({ error: 'Customer not found' });
    res.json(result.rows[0]);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Failed to load customer' });
  }
});

// ---------------------------------------------------------------------
// POST /api/customers
// Extended for the new 2-step Add Customer screen: card number, license/
// driver's license, alternate mobile, date of birth, loyalty status,
// payment permissions, corporate/tax-exempt details, price level, and
// the one generic custom field. All new fields are optional -- the
// original callers (CustomerAddScreen's quick in-checkout dialog) that
// don't send any of these keep working exactly as before, since every
// new column has a sane default or is nullable.
// ---------------------------------------------------------------------
router.post('/', async (req, res) => {
  try {
    const b = req.body || {};
    const name = b.name || [b.firstName, b.lastName].filter(Boolean).join(' ');
    const address = b.address || [b.address1, b.address2, b.city, b.state, b.zip].filter(Boolean).join(', ');

    // This project runs a single demo store, and `customers.store_id` is
    // NOT NULL -- default to store 1 (your seeded demo store) unless the
    // caller sends a real one.
    const storeId = b.storeId || 1;

    const result = await pool.query(
      `INSERT INTO customers
        (store_id, name, phone, email, address, notes, first_name, last_name, credit_limit,
         address1, address2, city, state, zip, country,
         card_no, license_id, drivers_license, alternate_mobile, date_of_birth, status,
         allow_cash_check, allow_cash_card, allow_accept_check,
         is_corporate, company_name, is_tax_exempt, tax_exempt_id, price_level,
         custom_field_label, custom_field_enabled, custom_field_value)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,
               $16,$17,$18,$19,$20,$21,$22,$23,$24,$25,$26,$27,$28,$29,$30,$31,$32)
       RETURNING *`,
      [
        storeId,
        name || null,
        b.phone || null,
        b.email || null,
        address || null,
        b.notes || null,
        b.firstName || null,
        b.lastName || null,
        b.creditLimit != null ? Number(b.creditLimit) : 0,
        b.address1 || null,
        b.address2 || null,
        b.city || null,
        b.state || null,
        b.zip || null,
        b.country || 'United States',
        b.cardNo || null,
        b.licenseId || null,
        b.driversLicense || null,
        b.alternateMobile || null,
        b.dateOfBirth || null,
        b.status === 'inactive' ? 'inactive' : 'active',
        !!b.allowCashCheck,
        !!b.allowCashCard,
        !!b.allowAcceptCheck,
        !!b.isCorporate,
        b.companyName || null,
        !!b.isTaxExempt,
        b.taxExemptId || null,
        ['regular', 'wholesale', 'employee'].includes(b.priceLevel) ? b.priceLevel : 'regular',
        b.customFieldLabel || null,
        !!b.customFieldEnabled,
        b.customFieldValue || null,
      ]
    );
    res.status(201).json(result.rows[0]);
  } catch (err) {
    console.error(err);
    if (err.code === '23505') return res.status(409).json({ error: 'That card number is already assigned to another customer' });
    res.status(500).json({ error: 'Failed to add customer' });
  }
});

// ---------------------------------------------------------------------
// PUT /api/customers/:id
// Extended the same way as POST above -- untouched fields keep their
// current value via COALESCE, so a caller that only sends the original
// flat/granular shape still works exactly as before.
// ---------------------------------------------------------------------
router.put('/:id', async (req, res) => {
  try {
    const b = req.body || {};
    const name = b.name || [b.firstName, b.lastName].filter(Boolean).join(' ');
    const address = b.address || [b.address1, b.address2, b.city, b.state, b.zip].filter(Boolean).join(', ');

    const result = await pool.query(
      `UPDATE customers SET
         name = COALESCE($1, name),
         phone = COALESCE($2, phone),
         email = COALESCE($3, email),
         address = COALESCE($4, address),
         notes = COALESCE($5, notes),
         first_name = COALESCE($6, first_name),
         last_name = COALESCE($7, last_name),
         credit_limit = COALESCE($8, credit_limit),
         address1 = COALESCE($9, address1),
         address2 = COALESCE($10, address2),
         city = COALESCE($11, city),
         state = COALESCE($12, state),
         zip = COALESCE($13, zip),
         country = COALESCE($14, country),
         card_no = COALESCE($15, card_no),
         license_id = COALESCE($16, license_id),
         drivers_license = COALESCE($17, drivers_license),
         alternate_mobile = COALESCE($18, alternate_mobile),
         date_of_birth = COALESCE($19, date_of_birth),
         status = COALESCE($20, status),
         allow_cash_check = COALESCE($21, allow_cash_check),
         allow_cash_card = COALESCE($22, allow_cash_card),
         allow_accept_check = COALESCE($23, allow_accept_check),
         is_corporate = COALESCE($24, is_corporate),
         company_name = COALESCE($25, company_name),
         is_tax_exempt = COALESCE($26, is_tax_exempt),
         tax_exempt_id = COALESCE($27, tax_exempt_id),
         price_level = COALESCE($28, price_level),
         custom_field_label = COALESCE($29, custom_field_label),
         custom_field_enabled = COALESCE($30, custom_field_enabled),
         custom_field_value = COALESCE($31, custom_field_value)
       WHERE customer_id = $32
       RETURNING *`,
      [
        name || null,
        b.phone || null,
        b.email || null,
        address || null,
        b.notes || null,
        b.firstName || null,
        b.lastName || null,
        b.creditLimit != null ? Number(b.creditLimit) : null,
        b.address1 || null,
        b.address2 || null,
        b.city || null,
        b.state || null,
        b.zip || null,
        b.country || null,
        b.cardNo || null,
        b.licenseId || null,
        b.driversLicense || null,
        b.alternateMobile || null,
        b.dateOfBirth || null,
        b.status === 'active' || b.status === 'inactive' ? b.status : null,
        b.allowCashCheck != null ? !!b.allowCashCheck : null,
        b.allowCashCard != null ? !!b.allowCashCard : null,
        b.allowAcceptCheck != null ? !!b.allowAcceptCheck : null,
        b.isCorporate != null ? !!b.isCorporate : null,
        b.companyName || null,
        b.isTaxExempt != null ? !!b.isTaxExempt : null,
        b.taxExemptId || null,
        ['regular', 'wholesale', 'employee'].includes(b.priceLevel) ? b.priceLevel : null,
        b.customFieldLabel || null,
        b.customFieldEnabled != null ? !!b.customFieldEnabled : null,
        b.customFieldValue || null,
        req.params.id,
      ]
    );
    if (result.rows.length === 0) return res.status(404).json({ error: 'Customer not found' });
    res.json(result.rows[0]);
  } catch (err) {
    console.error(err);
    if (err.code === '23505') return res.status(409).json({ error: 'That card number is already assigned to another customer' });
    res.status(500).json({ error: 'Failed to update customer' });
  }
});

// ---------------------------------------------------------------------
// GET /api/customers/:id/settlement
// Backs the Customer Settlement screen. Requires
// migration_customer_settlement.sql to have been run first. No routing-
// order concern with GET /:id above -- Express only matches that single-
// segment route for a bare "/5", never "/5/settlement".
// ---------------------------------------------------------------------
router.get('/:id/settlement', async (req, res) => {
  try {
    const customerId = req.params.id;
    const custResult = await pool.query('SELECT * FROM customers WHERE customer_id = $1', [customerId]);
    if (custResult.rows.length === 0) return res.status(404).json({ error: 'Customer not found' });
    const c = custResult.rows[0];

    const txnResult = await pool.query(
      `SELECT transaction_id, created_at, grand_total, is_settled
       FROM sales_transactions
       WHERE customer_id = $1
       ORDER BY created_at DESC`,
      [customerId]
    );
    // "Purchase" = every sale tied to this customer, any tender (per your
    // call) -- not just ones charged to their account.
    const transactions = txnResult.rows.map((t) => ({
      transactionId: `TXN-${String(t.transaction_id).padStart(7, '0')}`,
      date: t.created_at,
      netAmount: Number(t.grand_total) || 0,
      status: t.is_settled ? 'settled' : 'unsettled',
    }));
    const totalPurchase = txnResult.rows.reduce((sum, t) => sum + (Number(t.grand_total) || 0), 0);

    const payResult = await pool.query(
      `SELECT payment_id, amount, method, applied_to, note, created_at
       FROM customer_payments WHERE customer_id = $1 ORDER BY created_at DESC`,
      [customerId]
    );
    const payments = payResult.rows.map((p) => ({
      paymentId: p.payment_id,
      date: p.created_at,
      amount: Number(p.amount) || 0,
      method: p.method,
      appliedTo: p.applied_to,
      note: p.note,
    }));
    const totalPaymentToUnsettle = payResult.rows
      .filter((p) => p.applied_to === 'unsettle')
      .reduce((sum, p) => sum + (Number(p.amount) || 0), 0);

    const creditLimit = Number(c.credit_limit) || 0;
    const unsettleAmount = Number(c.credit_balance) || 0;

    res.json({
      customer: {
        customerId: c.customer_id,
        name: c.name,
        phone: c.phone,
        cardNo: c.card_no || `${100000000 + c.customer_id}`,
        companyName: c.company_name,
        storeCreditBalance: Number(c.store_credit_balance) || 0,
        walletBalance: Number(c.store_credit_balance) || 0,
        creditLimit,
        remainingLimit: Math.max(creditLimit - unsettleAmount, 0),
        unsettleAmount,
        totalPurchase,
        totalPayment: totalPaymentToUnsettle,
        balance: Number(c.balance) || 0,
      },
      transactions,
      payments,
    });
  } catch (err) {
    console.error('GET /customers/:id/settlement failed:', err);
    res.status(500).json({ error: 'Failed to load customer settlement' });
  }
});

// ---------------------------------------------------------------------
// POST /api/customers/:id/settlement/payments
// appliedTo: 'wallet' tops up store_credit_balance directly. 'unsettle'
// (default) FIFO-settles the customer's oldest is_settled=false
// transactions until the payment amount runs out -- this simple model
// doesn't support partially settling a single transaction, so it stops
// at the first one it can't fully cover. Whatever's applied toward
// settling reduces credit_balance/balance; any amount left over once
// everything is settled (or there was nothing unsettled to apply it to)
// is deposited into store_credit_balance rather than discarded.
// ---------------------------------------------------------------------
router.post('/:id/settlement/payments', async (req, res) => {
  try {
    const customerId = req.params.id;
    const { amount, method, note, appliedTo } = req.body || {};
    const amt = Number(amount);
    if (!amt || amt <= 0) return res.status(400).json({ error: 'A positive payment amount is required' });
    const applyTo = appliedTo === 'wallet' ? 'wallet' : 'unsettle';

    const custResult = await pool.query('SELECT * FROM customers WHERE customer_id = $1', [customerId]);
    if (custResult.rows.length === 0) return res.status(404).json({ error: 'Customer not found' });

    if (applyTo === 'wallet') {
      await pool.query('UPDATE customers SET store_credit_balance = store_credit_balance + $1 WHERE customer_id = $2', [amt, customerId]);
    } else {
      const unsettledResult = await pool.query(
        `SELECT transaction_id, grand_total FROM sales_transactions
         WHERE customer_id = $1 AND is_settled = false
         ORDER BY created_at ASC`,
        [customerId]
      );
      let remaining = amt;
      for (const t of unsettledResult.rows) {
        const due = Number(t.grand_total) || 0;
        if (remaining >= due) {
          await pool.query('UPDATE sales_transactions SET is_settled = true, settled_at = now() WHERE transaction_id = $1', [t.transaction_id]);
          remaining -= due;
        } else {
          break;
        }
      }
      const appliedToBalance = amt - remaining;
      await pool.query(
        `UPDATE customers SET
           credit_balance = GREATEST(credit_balance - $1, 0),
           balance = GREATEST(balance - $1, 0),
           store_credit_balance = store_credit_balance + $2
         WHERE customer_id = $3`,
        [appliedToBalance, remaining, customerId]
      );
    }

    const insertResult = await pool.query(
      `INSERT INTO customer_payments (customer_id, amount, method, applied_to, note)
       VALUES ($1,$2,$3,$4,$5) RETURNING *`,
      [customerId, amt, method || null, applyTo, note || null]
    );
    res.status(201).json({ success: true, payment: insertResult.rows[0] });
  } catch (err) {
    console.error('POST /customers/:id/settlement/payments failed:', err);
    res.status(500).json({ error: 'Failed to record payment' });
  }
});

module.exports = router;