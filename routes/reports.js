// routes/reports.js
//
// GET /api/reports/sales-summary?from=YYYY-MM-DD&to=YYYY-MM-DD&registerId=<id|all>
//
// Drop this file in backend/routes/reports.js and mount it in server.js the
// same way items.js, sales.js and cash_drawer.js are mounted:
//
//   app.use('/api/reports', require('./routes/reports'));
//
// WHAT'S REAL vs PLACEHOLDER (per the real schema -- confirmed via
// information_schema against your Neon DB on 2026-12-26):
//
//   REAL, computed from sales_transactions / sales_transaction_items:
//     Gross received, Total tax, Net revenue, Taxable / Non-taxable,
//     Total discount, Total transaction (count + amount), Return
//     transaction (count + amount), AVT, Total scan item (line-item count),
//     Tender payment summary (grouped by the real payment_type values:
//     CASH, CREDIT, DEBIT, EBT, SPLIT -- "Gift card" / "Check" rows are
//     always $0 since those tender types don't exist in payment_type yet).
//
//   REAL, computed from cash_drawer_log (table is empty right now, so these
//   will show $0 until Drop / Pay in / Pay out entries actually get logged):
//     Cash collected (derived from CASH tender, not the drawer log), Pay
//     in / out, Drops, Expected in drawer.
//
//   REAL, computed from sales_transaction_items joined to items/departments:
//     Sales by department (items with no linked item or no department fall
//     under "Unknown"), Sales by non-revenue department (items.is_non_revenue
//     = true), Non revenue total.
//
//   REAL, computed from time_card joined to employees:
//     Shift details (role, employee, opened, closed -- closed is null/"Open"
//     for a shift still in progress).
//
//   Credit card breakdown is ONE blended "Credit card" row, not per-brand
//   (Visa/Mastercard/...), because payment_type has no card-brand column.
//
//   Tax details is now REAL, grouped as TAX1/TAX2/... by each department's
//   actual tax_pct (not one blended "Tax" row anymore).
//
//   NOT TRACKED ANYWHERE YET (always 0 / empty, shown so the layout matches
//   the reference design -- these would need new columns + register-screen
//   work before they could ever be real):
//     Total void, Total delete item, Total no sales, Dual price, Cashback,
//     Cashback surcharge, Card surcharge, Item surcharge, Total tip amount,
//     House account, Opening balance, the whole Lottery summary panel.
//
//   Tax details is ONE blended row ("Tax", not "TAX1"/"TAX2"), because
//   sales_transaction_items stores a dollar tax_amount per line, not a named
//   rate -- there's nothing in the schema yet to group by tax jurisdiction.

const express = require('express');
const router = express.Router();
// db/pool.js exports the pool itself in some projects, a { pool } object in
// others -- this works either way instead of guessing.
const _dbPool = require('../db/pool');
const pool = _dbPool.pool || _dbPool;

function money(v) {
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
}

router.get('/sales-summary', async (req, res) => {
  try {
    const from = req.query.from;
    const to = req.query.to;
    if (!from || !to) return res.status(400).json({ error: 'from and to (YYYY-MM-DD) are required' });

    const registerId = req.query.registerId && req.query.registerId !== 'all' ? parseInt(req.query.registerId, 10) : null;

    // Shared WHERE clause for every query below. $1 = from (inclusive),
    // $2 = to (inclusive, bumped to the start of the next day), $3 = registerId or null (null = all registers).
    const params = [from, to, registerId];
    const regFilter = '($3::int IS NULL OR st.register_id = $3)';

    const totalsQ = pool.query(
      `SELECT
         COUNT(*) FILTER (WHERE NOT is_return)                              AS txn_count,
         COALESCE(SUM(grand_total) FILTER (WHERE NOT is_return), 0)          AS gross_received,
         COALESCE(SUM(tax_total) FILTER (WHERE NOT is_return), 0)            AS total_tax,
         COALESCE(SUM(discount_total) FILTER (WHERE NOT is_return), 0)       AS total_discount,
         COUNT(*) FILTER (WHERE discount_total > 0 AND NOT is_return)       AS discount_count,
         COUNT(*) FILTER (WHERE is_return)                                  AS return_count,
         COALESCE(SUM(ABS(grand_total)) FILTER (WHERE is_return), 0)         AS return_amount
       FROM sales_transactions st
       WHERE st.status = 'COMPLETE'
         AND st.created_at >= $1::date
         AND st.created_at < ($2::date + interval '1 day')
         AND ${regFilter}`,
      params
    );

    const taxableQ = pool.query(
      `SELECT
         COALESCE(SUM(sti.line_total) FILTER (WHERE sti.tax_amount > 0), 0) AS taxable,
         COALESCE(SUM(sti.line_total) FILTER (WHERE sti.tax_amount = 0 OR sti.tax_amount IS NULL), 0) AS non_taxable,
         COUNT(*) AS scan_item_count
       FROM sales_transaction_items sti
       JOIN sales_transactions st ON st.transaction_id = sti.transaction_id
       WHERE st.status = 'COMPLETE'
         AND NOT st.is_return
         AND st.created_at >= $1::date
         AND st.created_at < ($2::date + interval '1 day')
         AND ${regFilter}`,
      params
    );

    const tenderQ = pool.query(
      `SELECT payment_type, COUNT(*) AS cnt, COALESCE(SUM(grand_total), 0) AS amt
       FROM sales_transactions st
       WHERE st.status = 'COMPLETE'
         AND st.created_at >= $1::date
         AND st.created_at < ($2::date + interval '1 day')
         AND ${regFilter}
       GROUP BY payment_type`,
      params
    );

    const drawerQ = pool.query(
      `SELECT movement_type, COALESCE(SUM(amount), 0) AS amt
       FROM cash_drawer_log cdl
       WHERE cdl.created_at >= $1::date
         AND cdl.created_at < ($2::date + interval '1 day')
         AND ($3::int IS NULL OR cdl.register_id = $3)
       GROUP BY movement_type`,
      params
    );

    // Sales by department -- joins line items to items to departments.
    // A line with no matching item (or an item with no department) falls
    // under "Unknown" rather than being dropped, so the totals still add up.
    const departmentQ = pool.query(
      `SELECT COALESCE(d.name, 'Unknown') AS department,
              COUNT(*)                                   AS item_count,
              COALESCE(SUM(sti.line_total), 0)            AS total
       FROM sales_transaction_items sti
       JOIN sales_transactions st ON st.transaction_id = sti.transaction_id
       LEFT JOIN items i ON i.item_id = sti.item_id
       LEFT JOIN departments d ON d.department_id = i.department_id
       WHERE st.status = 'COMPLETE'
         AND NOT st.is_return
         AND st.created_at >= $1::date
         AND st.created_at < ($2::date + interval '1 day')
         AND ${regFilter}
       GROUP BY COALESCE(d.name, 'Unknown')
       ORDER BY total DESC`,
      params
    );

    // Sales by NON-revenue department -- same join, filtered to items flagged
    // is_non_revenue (e.g. lottery payouts, money orders -- things that ring
    // through the register but aren't real merchandise revenue).
    const nonRevenueQ = pool.query(
      `SELECT COALESCE(SUM(sti.line_total), 0)                               AS subtotal,
              COALESCE(SUM(sti.tax_amount), 0)                               AS total_tax
       FROM sales_transaction_items sti
       JOIN sales_transactions st ON st.transaction_id = sti.transaction_id
       JOIN items i ON i.item_id = sti.item_id
       WHERE st.status = 'COMPLETE'
         AND NOT st.is_return
         AND i.is_non_revenue = true
         AND st.created_at >= $1::date
         AND st.created_at < ($2::date + interval '1 day')
         AND ${regFilter}`,
      params
    );

    // Department Sales Summary Report -- qty/subtotal/cost/profit per
    // department, with real numbers throughout except discount: discount is
    // only stored per TRANSACTION (sales_transactions.discount_total), not
    // per line item, so there's no exact per-department figure. Instead it's
    // prorated across a transaction's departments by each department's share
    // of that transaction's subtotal -- a real, consistent allocation (it
    // always sums back to the transaction's actual discount), not a guess.
    const deptSalesQ = pool.query(
      `WITH dept_lines AS (
         SELECT sti.transaction_id,
                COALESCE(d.name, 'Unknown') AS department,
                COALESCE(SUM(sti.qty), 0) AS qty,
                COALESCE(SUM(sti.line_total), 0) AS subtotal,
                COALESCE(SUM(sti.qty * COALESCE(i.unit_cost, 0)), 0) AS cost
         FROM sales_transaction_items sti
         JOIN sales_transactions st ON st.transaction_id = sti.transaction_id
         LEFT JOIN items i ON i.item_id = sti.item_id
         LEFT JOIN departments d ON d.department_id = i.department_id
         WHERE st.status = 'COMPLETE'
           AND NOT st.is_return
           AND st.created_at >= $1::date
           AND st.created_at < ($2::date + interval '1 day')
           AND ${regFilter}
         GROUP BY sti.transaction_id, COALESCE(d.name, 'Unknown')
       )
       SELECT dl.department,
              SUM(dl.qty) AS qty,
              SUM(dl.subtotal) AS subtotal,
              SUM(dl.cost) AS cost,
              SUM(CASE WHEN st.subtotal > 0 THEN st.discount_total * (dl.subtotal / st.subtotal) ELSE 0 END) AS discount
       FROM dept_lines dl
       JOIN sales_transactions st ON st.transaction_id = dl.transaction_id
       GROUP BY dl.department
       ORDER BY subtotal DESC`,
      params
    );

    // Non-revenue department breakdown for the same report -- real
    // department names (from items.is_non_revenue), not the generic
    // "Lottery"/"Gift card" placeholder rows a reference mockup might show,
    // since those aren't real departments in this schema.
    const nonRevenueDeptQ = pool.query(
      `SELECT COALESCE(d.name, 'Unknown') AS department,
              COALESCE(SUM(sti.qty), 0) AS qty,
              COALESCE(SUM(sti.line_total), 0) AS subtotal
       FROM sales_transaction_items sti
       JOIN sales_transactions st ON st.transaction_id = sti.transaction_id
       JOIN items i ON i.item_id = sti.item_id
       LEFT JOIN departments d ON d.department_id = i.department_id
       WHERE st.status = 'COMPLETE'
         AND NOT st.is_return
         AND i.is_non_revenue = true
         AND st.created_at >= $1::date
         AND st.created_at < ($2::date + interval '1 day')
         AND ${regFilter}
       GROUP BY COALESCE(d.name, 'Unknown')
       ORDER BY subtotal DESC`,
      params
    );

    // Tax details, grouped by the REAL tax rate on each item's department
    // (departments.tax_pct) instead of one blended row -- items with no
    // matched department fall under a 0% bucket rather than being dropped.
    const taxGroupQ = pool.query(
      `SELECT COALESCE(d.tax_pct, 0) AS rate_pct,
              COALESCE(SUM(sti.line_total), 0) AS sales_amt,
              COALESCE(SUM(sti.tax_amount), 0) AS tax_amt
       FROM sales_transaction_items sti
       JOIN sales_transactions st ON st.transaction_id = sti.transaction_id
       LEFT JOIN items i ON i.item_id = sti.item_id
       LEFT JOIN departments d ON d.department_id = i.department_id
       WHERE st.status = 'COMPLETE'
         AND NOT st.is_return
         AND st.created_at >= $1::date
         AND st.created_at < ($2::date + interval '1 day')
         AND ${regFilter}
       GROUP BY COALESCE(d.tax_pct, 0)
       ORDER BY rate_pct DESC`,
      params
    );

    // Shift details -- who clocked in/out on this register in this range.
    // clock_out is null while a shift is still open ("Open" in the UI).
    const shiftQ = pool.query(
      `SELECT e.role, e.full_name, tc.clock_in, tc.clock_out
       FROM time_card tc
       JOIN employees e ON e.employee_id = tc.employee_id
       WHERE tc.clock_in >= $1::date
         AND tc.clock_in < ($2::date + interval '1 day')
         AND ($3::int IS NULL OR tc.register_id = $3)
       ORDER BY tc.clock_in`,
      params
    );

    const [totalsR, taxableR, tenderR, drawerR, departmentR, nonRevenueR, taxGroupR, shiftR, deptSalesR, nonRevenueDeptR] = await Promise.all([
      totalsQ,
      taxableQ,
      tenderQ,
      drawerQ,
      departmentQ,
      nonRevenueQ,
      taxGroupQ,
      shiftQ,
      deptSalesQ,
      nonRevenueDeptQ,
    ]);
    const t = totalsR.rows[0];
    const tx = taxableR.rows[0];
    const nonRevenueTotal = money(nonRevenueR.rows[0].subtotal) + money(nonRevenueR.rows[0].total_tax);

    const grossReceived = money(t.gross_received);
    const totalTax = money(t.total_tax);
    const netRevenue = grossReceived - totalTax;
    const txnCount = parseInt(t.txn_count, 10) || 0;

    const tenderByType = {};
    for (const r of tenderR.rows) tenderByType[r.payment_type] = { count: parseInt(r.cnt, 10) || 0, amount: money(r.amt) };
    const tender = (type) => tenderByType[type] || { count: 0, amount: 0 };

    const drawerByType = {};
    for (const r of drawerR.rows) drawerByType[r.movement_type] = money(r.amt);
    const payIn = drawerByType['pay_in'] || 0;
    const payOut = drawerByType['pay_out'] || 0;
    const drops = drawerByType['drop'] || 0;
    const cashCollected = tender('CASH').amount;
    const openingBalance = 0; // not tracked yet -- no "open drawer" entry type exists

    const tenderRows = [
      { label: 'Cash', ...tender('CASH') },
      { label: 'Credit card', ...tender('CREDIT') },
      { label: 'Debit card', ...tender('DEBIT') },
      { label: 'EBT', ...tender('EBT') },
      { label: 'Gift card', count: 0, amount: 0 }, // tender type doesn't exist yet
      { label: 'Check', count: 0, amount: 0 }, // tender type doesn't exist yet
    ];
    if (tenderByType['SPLIT']) tenderRows.push({ label: 'Split tender', ...tender('SPLIT') });

    res.json({
      from,
      to,
      registerId,
      topStats: {
        grossReceived,
        totalTax,
        netRevenue,
        totalCard: tender('CREDIT').amount + tender('DEBIT').amount,
        totalCash: cashCollected,
        totalEbt: tender('EBT').amount,
        totalDiscount: money(t.total_discount),
        totalDelete: 0, // not tracked
      },
      salesSummary: {
        taxable: money(tx.taxable),
        nonTaxable: money(tx.non_taxable),
        netRevenue,
        nonRevenue: nonRevenueTotal,
        totalTaxAmount: totalTax,
        totalCardSurcharge: 0,
        totalItemSurcharge: 0,
        totalTipAmount: 0,
        grossReceived,
        grossReceivedNoTipNoNonRevenue: grossReceived,
        totalDiscount: money(t.total_discount),
      },
      statisticsSummary: {
        totalDiscountCount: parseInt(t.discount_count, 10) || 0,
        totalDiscount: money(t.total_discount),
        totalVoidCount: 0,
        totalVoid: 0,
        totalDeleteItemCount: 0,
        totalDeleteItem: 0,
        returnTransactionCount: parseInt(t.return_count, 10) || 0,
        returnTransaction: money(t.return_amount),
        totalTransactionCount: txnCount,
        totalTransaction: grossReceived,
        avgTransaction: txnCount > 0 ? grossReceived / txnCount : 0,
        cashback: 0,
        cardSurcharge: 0,
        itemSurcharge: 0,
        cashbackSurcharge: 0,
        houseAccount: 0,
        totalNoSales: 0,
        totalScanItem: parseInt(tx.scan_item_count, 10) || 0,
        dualPriceCount: 0,
        dualPrice: 0,
      },
      tenderPaymentSummary: { rows: tenderRows, grandTotal: grossReceived },
      // Real TAX1/TAX2/... rows grouped by each department's actual tax_pct
      // (only rows with tax collected are shown, so an all-0%-tax period
      // doesn't print a meaningless "TAX1 0.00%" row).
      taxDetails: {
        rows: taxGroupR.rows
          .filter((r) => money(r.tax_amt) > 0 || money(r.rate_pct) > 0)
          .map((r, idx) => ({ label: `TAX${idx + 1}`, ratePct: money(r.rate_pct), amount: money(r.tax_amt) })),
        totalTax,
      },
      // For the Tax Summary Report screen -- the same real per-rate
      // breakdown as taxDetails above, but padded out to 5 fixed TAX1-TAX5
      // slots (unused slots show 0.00% / $0.00) to match a typical POS
      // "tax table" layout, plus the sales amount each rate applied to.
      taxSummary: {
        rows: Array.from({ length: 5 }, (_, idx) => {
          const r = taxGroupR.rows[idx];
          return {
            label: `TAX${idx + 1}`,
            ratePct: r ? money(r.rate_pct) : 0,
            salesAmount: r ? money(r.sales_amt) : 0,
            taxAmount: r ? money(r.tax_amt) : 0,
          };
        }),
        totalSalesAmount: taxGroupR.rows.reduce((sum, r) => sum + money(r.sales_amt), 0),
        totalTaxAmount: totalTax,
      },
      cashDeposits: {
        openingBalance,
        cashCollected,
        payInOut: payIn - payOut,
        drops: -drops,
        expectedInDrawer: openingBalance + cashCollected + (payIn - payOut) - drops,
      },
      lotterySummary: { lottoOnline: 0, lottoPayout: 0, lottoScratch: 0 },
      salesByDepartment: departmentR.rows.map((r) => ({
        department: r.department,
        count: parseInt(r.item_count, 10) || 0,
        total: money(r.total),
      })),
      salesByNonRevenueDepartment: {
        subtotal: money(nonRevenueR.rows[0].subtotal),
        totalTaxAmount: money(nonRevenueR.rows[0].total_tax),
        grandTotal: money(nonRevenueR.rows[0].subtotal) + money(nonRevenueR.rows[0].total_tax),
      },
      // Single blended "Credit card" total -- payment_type has no brand info
      // (Visa/Mastercard/etc.) stored anywhere, so a per-brand split would be
      // fabricated. This is the same number as the Credit card row above.
      creditCardBreakdown: { total: tender('CREDIT').amount },
      // Not tracked anywhere yet -- no table logs a "no sale" (till-open)
      // event, so this is always empty rather than guessed.
      totalNoSales: [],
      shiftDetails: shiftR.rows.map((r) => ({
        role: r.role,
        employee: r.full_name,
        opened: r.clock_in,
        closed: r.clock_out, // null = still open
      })),
      departmentSalesSummary: (() => {
        const rows = deptSalesR.rows.map((r) => {
          const subtotal = money(r.subtotal);
          const cost = money(r.cost);
          const discount = money(r.discount);
          const profit = subtotal - cost - discount;
          return {
            department: r.department,
            qty: parseInt(r.qty, 10) || 0,
            subtotal,
            cost,
            discount,
            profit,
            pctProfit: subtotal > 0 ? (profit / subtotal) * 100 : 0,
          };
        });
        const totalSubtotal = rows.reduce((sum, r) => sum + r.subtotal, 0);
        const withPctSale = rows.map((r) => ({ ...r, pctSale: totalSubtotal > 0 ? (r.subtotal / totalSubtotal) * 100 : 0 }));
        const totalQty = rows.reduce((sum, r) => sum + r.qty, 0);
        const totalCost = rows.reduce((sum, r) => sum + r.cost, 0);
        const totalDiscount = rows.reduce((sum, r) => sum + r.discount, 0);
        const totalProfit = rows.reduce((sum, r) => sum + r.profit, 0);
        return {
          rows: withPctSale,
          totals: {
            qty: totalQty,
            subtotal: totalSubtotal,
            cost: totalCost,
            discount: totalDiscount,
            profit: totalProfit,
            pctProfit: totalSubtotal > 0 ? (totalProfit / totalSubtotal) * 100 : 0,
            pctSale: totalSubtotal > 0 ? 100 : 0,
          },
        };
      })(),
      // Real non-revenue departments (items.is_non_revenue), not the
      // "Lottery"/"Gift card" placeholder labels a static mockup might show
      // -- those aren't real department names in this store's data.
      nonRevenueDepartmentSales: {
        rows: nonRevenueDeptR.rows.map((r) => ({
          department: r.department,
          qty: parseInt(r.qty, 10) || 0,
          subtotal: money(r.subtotal),
        })),
      },
    });
  } catch (err) {
    console.error('GET /reports/sales-summary failed:', err);
    res.status(500).json({ error: 'Failed to load sales summary' });
  }
});

// GET /api/reports/time-card?from=&to=&employeeId=<id|all>
//
// WHAT'S REAL vs PLACEHOLDER: clock-in/clock-out and the work-time they
// imply are real, from time_card. Break time and adjusted time are always
// 0 -- time_card has no columns for either (no break-punch type, no
// adjustment/correction field), so rather than guess a break from the gap
// between two clock-outs/clock-ins (which wouldn't be reliable -- a gap
// could just as easily be an unrelated absence), this reports them as not
// tracked until the schema actually records them.
router.get('/time-card', async (req, res) => {
  try {
    const from = req.query.from;
    const to = req.query.to;
    if (!from || !to) return res.status(400).json({ error: 'from and to (YYYY-MM-DD) are required' });
    const employeeId = req.query.employeeId && req.query.employeeId !== 'all' ? parseInt(req.query.employeeId, 10) : null;

    const result = await pool.query(
      `SELECT tc.time_card_id, tc.employee_id, e.full_name, e.role, tc.clock_in, tc.clock_out
       FROM time_card tc
       JOIN employees e ON e.employee_id = tc.employee_id
       WHERE tc.clock_in >= $1::date
         AND tc.clock_in < ($2::date + interval '1 day')
         AND ($3::int IS NULL OR tc.employee_id = $3)
       ORDER BY tc.clock_in`,
      [from, to, employeeId]
    );

    let totalWorkMinutes = 0;
    const rows = result.rows.map((r) => {
      let workMinutes = null;
      if (r.clock_out) {
        workMinutes = Math.round((new Date(r.clock_out) - new Date(r.clock_in)) / 60000);
        totalWorkMinutes += workMinutes;
      }
      return {
        employee: r.full_name,
        role: r.role,
        clockIn: r.clock_in,
        clockOut: r.clock_out, // null = still open
        workMinutes,
      };
    });

    // Employee name shown at the top -- only meaningful when one employee
    // was requested; blank for an all-employees view (filters row never
    // mixes several names into one "Employee" tile).
    const employeeName = employeeId != null && result.rows.length > 0 ? result.rows[0].full_name : null;

    res.json({
      from,
      to,
      employeeId,
      employeeName,
      rows,
      totals: { workMinutes: totalWorkMinutes, breakMinutes: 0, adjustedMinutes: 0 },
    });
  } catch (err) {
    console.error('GET /reports/time-card failed:', err);
    res.status(500).json({ error: 'Failed to load time card sheet' });
  }
});

// GET /api/reports/registers -- for the "Register: All" dropdown.
router.get('/registers', async (req, res) => {
  try {
    const result = await pool.query(`SELECT register_id, register_no, device_name FROM registers ORDER BY register_no`);
    res.json(result.rows);
  } catch (err) {
    console.error('GET /reports/registers failed:', err);
    res.status(500).json({ error: 'Failed to load registers' });
  }
});

// GET /api/reports/cash-drawer?from=&to=&registerId=<id|all>
//
// WHAT'S REAL vs PLACEHOLDER: type, date-time, employee, reason, amount are
// all real columns on cash_drawer_log. There's no dedicated "check number"
// column, so CHECK NO. is sourced from pay_by (the closest match) -- if
// pay_by actually stores a payment METHOD (e.g. "CASH"/"CHECK") rather than
// a check number, this column needs a different source once that's
// clarified. There's also no shift reference on cash_drawer_log, so SHIFT
// is derived (not fabricated) by finding the time_card row whose clock-in/
// clock-out window contains this entry's created_at, for the same employee.
router.get('/cash-drawer', async (req, res) => {
  try {
    const from = req.query.from;
    const to = req.query.to;
    if (!from || !to) return res.status(400).json({ error: 'from and to (YYYY-MM-DD) are required' });
    const registerId = req.query.registerId && req.query.registerId !== 'all' ? parseInt(req.query.registerId, 10) : null;
    const params = [from, to, registerId];

    const rowsQ = pool.query(
      `SELECT cdl.log_id, cdl.movement_type, cdl.created_at, cdl.distributor, cdl.reason, cdl.pay_by, cdl.amount,
              e.full_name AS employee_name,
              (SELECT tc.time_card_id FROM time_card tc
                WHERE tc.employee_id = cdl.employee_id
                  AND tc.clock_in <= cdl.created_at
                  AND (tc.clock_out IS NULL OR tc.clock_out >= cdl.created_at)
                ORDER BY tc.clock_in DESC LIMIT 1) AS shift_id
       FROM cash_drawer_log cdl
       LEFT JOIN employees e ON e.employee_id = cdl.employee_id
       WHERE cdl.created_at >= $1::date
         AND cdl.created_at < ($2::date + interval '1 day')
         AND ($3::int IS NULL OR cdl.register_id = $3)
       ORDER BY cdl.created_at`,
      params
    );
    const summaryQ = pool.query(
      `SELECT UPPER(movement_type) AS movement_type, COALESCE(SUM(amount), 0) AS amt
       FROM cash_drawer_log
       WHERE created_at >= $1::date
         AND created_at < ($2::date + interval '1 day')
         AND ($3::int IS NULL OR register_id = $3)
       GROUP BY UPPER(movement_type)`,
      params
    );

    const [rowsR, summaryR] = await Promise.all([rowsQ, summaryQ]);
    const byType = {};
    for (const r of summaryR.rows) byType[r.movement_type] = money(r.amt);
    const payIn = byType['PAIDIN'] || 0;
    const payOut = byType['PAIDOUT'] || 0;
    const drop = byType['DROP'] || 0;

    res.json({
      from,
      to,
      rows: rowsR.rows.map((r) => ({
        type: r.movement_type,
        dateTime: r.created_at,
        shiftId: r.shift_id,
        employee: r.employee_name,
        description: r.distributor,
        reason: r.reason,
        checkNo: r.pay_by,
        amount: money(r.amount),
      })),
      summary: { payIn, payOut, drop, total: payIn - payOut - drop },
    });
  } catch (err) {
    console.error('GET /reports/cash-drawer failed:', err);
    res.status(500).json({ error: 'Failed to load cash drawer function report' });
  }
});

// GET /api/reports/action-log?from=&to=
//
// STUB -- there is no table in this schema that logs deletes, voids, or
// no-sales (checked the full table list on 2026-12-26: no action/void/
// audit log exists; "sales_events" is an unrelated promotional-sale table).
// Until a real action_log table exists and the Cash Register screen is
// wired to write to it (capturing a reason whenever a cashier deletes a
// cart line, voids a sale, or hits No Sale), this always returns an empty
// report rather than fabricating rows. Replace this handler's body once
// that table/instrumentation exists.
router.get('/action-log', async (req, res) => {
  const from = req.query.from;
  const to = req.query.to;
  if (!from || !to) return res.status(400).json({ error: 'from and to (YYYY-MM-DD) are required' });
  res.json({
    from,
    to,
    rows: [],
    summary: { noSaleCount: 0, deleteCount: 0, deleteAmount: 0, voidCount: 0, voidAmount: 0, total: 0 },
    notTracked: true,
  });
});

// GET /api/reports/zero-movement?from=&to=
//
// Active items with no completed sale in the selected date range. Real
// throughout: Stock is items.qty_on_hand, Current cost is items.unit_cost.
// Price is items.retail_price (items also has card_price -- that reads like
// a separate card-tender price, not "the" price, so retail_price is used
// here; flag if that's backwards for your pricing setup).
router.get('/zero-movement', async (req, res) => {
  try {
    const from = req.query.from;
    const to = req.query.to;
    if (!from || !to) return res.status(400).json({ error: 'from and to (YYYY-MM-DD) are required' });

    const result = await pool.query(
      `SELECT i.sku, i.name, i.qty_on_hand, i.unit_cost, i.retail_price
       FROM items i
       WHERE i.is_active = true
         AND NOT EXISTS (
           SELECT 1 FROM sales_transaction_items sti
           JOIN sales_transactions st ON st.transaction_id = sti.transaction_id
           WHERE sti.item_id = i.item_id
             AND st.status = 'COMPLETE'
             AND NOT st.is_return
             AND st.created_at >= $1::date
             AND st.created_at < ($2::date + interval '1 day')
         )
       ORDER BY i.name`,
      [from, to]
    );

    const rows = result.rows.map((r) => ({
      sku: r.sku,
      name: r.name,
      stock: parseInt(r.qty_on_hand, 10) || 0,
      cost: money(r.unit_cost),
      price: money(r.retail_price),
    }));
    const totalStock = rows.reduce((sum, r) => sum + r.stock, 0);

    res.json({ from, to, rows, totalStock });
  } catch (err) {
    console.error('GET /reports/zero-movement failed:', err);
    res.status(500).json({ error: 'Failed to load zero movement report' });
  }
});

// GET /api/reports/tender-breakdown?from=&to=
//
// WHAT'S REAL vs PLACEHOLDER: Method, Transactions, Amount, Gross sale,
// Total tax and Total non-revenue received are all real. Merchant Fee is
// always $0 -- sales_transactions has no surcharge/processing-fee column at
// all (flagged as NOT TRACKED at the top of this file), so this shows 0
// rather than an invented percentage. Total gift card redeemed is always
// $0 too -- payment_type has no GIFT_CARD value yet.
router.get('/tender-breakdown', async (req, res) => {
  try {
    const from = req.query.from;
    const to = req.query.to;
    if (!from || !to) return res.status(400).json({ error: 'from and to (YYYY-MM-DD) are required' });
    const params = [from, to];

    const tenderQ = pool.query(
      `SELECT payment_type, COUNT(*) AS cnt, COALESCE(SUM(grand_total), 0) AS amt
       FROM sales_transactions
       WHERE status = 'COMPLETE' AND NOT is_return
         AND created_at >= $1::date AND created_at < ($2::date + interval '1 day')
       GROUP BY payment_type
       ORDER BY amt DESC`,
      params
    );
    const grossQ = pool.query(
      `SELECT COALESCE(SUM(grand_total), 0) AS gross_sale
       FROM sales_transactions
       WHERE status = 'COMPLETE' AND NOT is_return
         AND created_at >= $1::date AND created_at < ($2::date + interval '1 day')`,
      params
    );
    const taxQ = pool.query(
      `SELECT COALESCE(SUM(sti.tax_amount), 0) AS total_tax
       FROM sales_transaction_items sti
       JOIN sales_transactions st ON st.transaction_id = sti.transaction_id
       WHERE st.status = 'COMPLETE' AND NOT st.is_return
         AND st.created_at >= $1::date AND st.created_at < ($2::date + interval '1 day')`,
      params
    );
    const nonRevenueQ = pool.query(
      `SELECT COALESCE(SUM(sti.line_total), 0) AS non_revenue_subtotal
       FROM sales_transaction_items sti
       JOIN sales_transactions st ON st.transaction_id = sti.transaction_id
       JOIN items i ON i.item_id = sti.item_id
       WHERE st.status = 'COMPLETE' AND NOT st.is_return AND i.is_non_revenue = true
         AND st.created_at >= $1::date AND st.created_at < ($2::date + interval '1 day')`,
      params
    );

    const [tenderR, grossR, taxR, nrR] = await Promise.all([tenderQ, grossQ, taxQ, nonRevenueQ]);

    const labelFor = (pt) => {
      const u = (pt || '').toUpperCase();
      if (u === 'CASH') return 'Cash';
      if (u === 'CREDIT') return 'Credit';
      if (u === 'DEBIT') return 'Debit';
      if (u === 'EBT') return 'EBT';
      if (u === 'SPLIT') return 'Split tender';
      return pt || 'Unknown';
    };

    const rows = tenderR.rows.map((r) => ({
      method: labelFor(r.payment_type),
      transactions: parseInt(r.cnt, 10) || 0,
      amount: money(r.amt),
      merchantFee: 0,
    }));
    const totalTransactions = rows.reduce((sum, r) => sum + r.transactions, 0);
    const totalAmount = rows.reduce((sum, r) => sum + r.amount, 0);

    const grossSale = money(grossR.rows[0].gross_sale);
    const totalTax = money(taxR.rows[0].total_tax);
    const nonRevenueReceived = money(nrR.rows[0].non_revenue_subtotal);
    const giftCardRedeemed = 0;
    const netSale = grossSale - totalTax - nonRevenueReceived + giftCardRedeemed;

    res.json({
      from,
      to,
      rows,
      totals: { transactions: totalTransactions, amount: totalAmount, merchantFee: 0 },
      netSale: { giftCardRedeemed, nonRevenueReceived, grossSale, totalTax, netSale },
    });
  } catch (err) {
    console.error('GET /reports/tender-breakdown failed:', err);
    res.status(500).json({ error: 'Failed to load tender breakdown report' });
  }
});

// GET /api/reports/sales-by-date?from=&to=
//
// One row per calendar day in the range (even a day with no sales still
// gets a row, all zeros) -- real throughout: Credit/Cash/Other are
// payment_type buckets (Other = everything that isn't CREDIT or CASH, i.e.
// DEBIT/EBT/SPLIT), Tax is the real per-line tax_amount, Non rev is real
// (items.is_non_revenue), Paid out/Drop are real from cash_drawer_log
// (will be $0 across the board until that table actually has rows, same
// caveat as the other reports that touch it).
router.get('/sales-by-date', async (req, res) => {
  try {
    const from = req.query.from;
    const to = req.query.to;
    if (!from || !to) return res.status(400).json({ error: 'from and to (YYYY-MM-DD) are required' });
    const params = [from, to];

    const result = await pool.query(
      `WITH days AS (
         SELECT generate_series($1::date, $2::date, interval '1 day')::date AS day
       ),
       sales AS (
         SELECT date_trunc('day', st.created_at)::date AS day,
                COALESCE(SUM(st.grand_total) FILTER (WHERE UPPER(st.payment_type) = 'CREDIT'), 0) AS credit,
                COALESCE(SUM(st.grand_total) FILTER (WHERE UPPER(st.payment_type) = 'CASH'), 0) AS cash,
                COALESCE(SUM(st.grand_total) FILTER (WHERE UPPER(st.payment_type) NOT IN ('CREDIT', 'CASH')), 0) AS other
         FROM sales_transactions st
         WHERE st.status = 'COMPLETE' AND NOT st.is_return
           AND st.created_at >= $1::date AND st.created_at < ($2::date + interval '1 day')
         GROUP BY date_trunc('day', st.created_at)::date
       ),
       tax AS (
         SELECT date_trunc('day', st.created_at)::date AS day,
                COALESCE(SUM(sti.tax_amount), 0) AS tax
         FROM sales_transaction_items sti
         JOIN sales_transactions st ON st.transaction_id = sti.transaction_id
         WHERE st.status = 'COMPLETE' AND NOT st.is_return
           AND st.created_at >= $1::date AND st.created_at < ($2::date + interval '1 day')
         GROUP BY date_trunc('day', st.created_at)::date
       ),
       nonrev AS (
         SELECT date_trunc('day', st.created_at)::date AS day,
                COALESCE(SUM(sti.line_total), 0) AS non_rev
         FROM sales_transaction_items sti
         JOIN sales_transactions st ON st.transaction_id = sti.transaction_id
         JOIN items i ON i.item_id = sti.item_id
         WHERE st.status = 'COMPLETE' AND NOT st.is_return AND i.is_non_revenue = true
           AND st.created_at >= $1::date AND st.created_at < ($2::date + interval '1 day')
         GROUP BY date_trunc('day', st.created_at)::date
       ),
       drawer AS (
         SELECT created_at::date AS day,
                COALESCE(SUM(amount) FILTER (WHERE UPPER(movement_type) = 'PAIDOUT'), 0) AS paid_out,
                COALESCE(SUM(amount) FILTER (WHERE UPPER(movement_type) = 'DROP'), 0) AS drop_amt
         FROM cash_drawer_log
         WHERE created_at >= $1::date AND created_at < ($2::date + interval '1 day')
         GROUP BY created_at::date
       )
       SELECT d.day,
              COALESCE(s.credit, 0) AS credit,
              COALESCE(s.cash, 0) AS cash,
              COALESCE(s.other, 0) AS other,
              COALESCE(t.tax, 0) AS tax,
              COALESCE(nr.non_rev, 0) AS non_rev,
              COALESCE(dr.paid_out, 0) AS paid_out,
              COALESCE(dr.drop_amt, 0) AS drop_amt
       FROM days d
       LEFT JOIN sales s ON s.day = d.day
       LEFT JOIN tax t ON t.day = d.day
       LEFT JOIN nonrev nr ON nr.day = d.day
       LEFT JOIN drawer dr ON dr.day = d.day
       ORDER BY d.day`,
      params
    );

    const rows = result.rows.map((r) => {
      const credit = money(r.credit);
      const cash = money(r.cash);
      const other = money(r.other);
      const total = credit + cash + other;
      const tax = money(r.tax);
      return {
        date: r.day,
        credit,
        cash,
        other,
        total,
        tax,
        netSale: total - tax,
        paidOut: money(r.paid_out),
        drop: money(r.drop_amt),
        nonRev: money(r.non_rev),
      };
    });
    const totals = rows.reduce(
      (acc, r) => {
        acc.credit += r.credit;
        acc.cash += r.cash;
        acc.other += r.other;
        acc.total += r.total;
        acc.tax += r.tax;
        acc.netSale += r.netSale;
        acc.paidOut += r.paidOut;
        acc.drop += r.drop;
        acc.nonRev += r.nonRev;
        return acc;
      },
      { credit: 0, cash: 0, other: 0, total: 0, tax: 0, netSale: 0, paidOut: 0, drop: 0, nonRev: 0 }
    );

    res.json({ from, to, rows, totals });
  } catch (err) {
    console.error('GET /reports/sales-by-date failed:', err);
    res.status(500).json({ error: 'Failed to load sales summary by date report' });
  }
});

// GET /api/reports/employee-detail?from=&to=
//
// WHAT'S REAL vs PLACEHOLDER: Employee, Role, Transactions, Net sales,
// Discounts, Avg txn, and the whole Hours Worked table are all real.
// Voids/Deletes/No sales are always 0 -- same reason as the Action Log
// report: there's no action-log table anywhere in this schema recording
// those events (checked the full table list on 2026-12-26), so this isn't
// a guess, it's "not tracked yet". Break Time in Hours Worked is likewise
// always 0 (time_card has no break-punch column -- same caveat as the Time
// Card Sheet report). Shift is the employee's most recent time_card row
// that started within the selected range (real, derived -- not stored
// directly on sales_transactions).
router.get('/employee-detail', async (req, res) => {
  try {
    const from = req.query.from;
    const to = req.query.to;
    if (!from || !to) return res.status(400).json({ error: 'from and to (YYYY-MM-DD) are required' });
    const params = [from, to];

    const mainQ = pool.query(
      `SELECT e.employee_id, e.full_name, e.role,
              COUNT(st.transaction_id) AS txn_count,
              COALESCE(SUM(st.grand_total), 0) AS net_sales,
              COALESCE(SUM(st.discount_total), 0) AS discounts,
              (SELECT tc.time_card_id FROM time_card tc
                WHERE tc.employee_id = e.employee_id
                  AND tc.clock_in >= $1::date AND tc.clock_in < ($2::date + interval '1 day')
                ORDER BY tc.clock_in DESC LIMIT 1) AS shift_id
       FROM employees e
       JOIN sales_transactions st
         ON st.employee_id = e.employee_id
        AND st.status = 'COMPLETE' AND NOT st.is_return
        AND st.created_at >= $1::date AND st.created_at < ($2::date + interval '1 day')
       GROUP BY e.employee_id, e.full_name, e.role
       ORDER BY net_sales DESC`,
      params
    );

    const hoursQ = pool.query(
      `SELECT tc.clock_in, tc.clock_out, e.full_name
       FROM time_card tc
       JOIN employees e ON e.employee_id = tc.employee_id
       WHERE tc.clock_in >= $1::date AND tc.clock_in < ($2::date + interval '1 day')
       ORDER BY e.full_name, tc.clock_in`,
      params
    );

    const [mainR, hoursR] = await Promise.all([mainQ, hoursQ]);

    const rows = mainR.rows.map((r) => {
      const transactions = parseInt(r.txn_count, 10) || 0;
      const netSales = money(r.net_sales);
      const discounts = money(r.discounts);
      return {
        employee: r.full_name,
        role: r.role,
        shiftId: r.shift_id,
        transactions,
        netSales,
        discounts,
        voids: 0,
        deletes: 0,
        noSales: 0,
        avgTxn: transactions > 0 ? netSales / transactions : 0,
      };
    });
    const totalTxn = rows.reduce((sum, r) => sum + r.transactions, 0);
    const totalNetSales = rows.reduce((sum, r) => sum + r.netSales, 0);
    const totalDiscounts = rows.reduce((sum, r) => sum + r.discounts, 0);

    const hoursWorked = hoursR.rows.map((r) => ({
      employee: r.full_name,
      clockIn: r.clock_in,
      clockOut: r.clock_out,
      workMinutes: r.clock_out ? Math.round((new Date(r.clock_out) - new Date(r.clock_in)) / 60000) : null,
      breakMinutes: 0,
    }));

    res.json({
      from,
      to,
      rows,
      totals: {
        transactions: totalTxn,
        netSales: totalNetSales,
        discounts: totalDiscounts,
        voids: 0,
        deletes: 0,
        noSales: 0,
        avgTxn: totalTxn > 0 ? totalNetSales / totalTxn : 0,
      },
      hoursWorked,
    });
  } catch (err) {
    console.error('GET /reports/employee-detail failed:', err);
    res.status(500).json({ error: 'Failed to load employee detail report' });
  }
});

module.exports = router;