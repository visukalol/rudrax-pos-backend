// routes/time_clock.js
//
// Backs the Time Card Main Screen (live clock-in/clock-out/break dashboard,
// not the Time Card Sheet *report* -- that one's in reports.js and reads
// history; this one reads/writes *current* state).
//
// Drop this file in backend/routes/time_clock.js and mount it in server.js
// the same way the other route files are mounted:
//
//   app.use('/api/time-clock', require('./routes/time_clock'));
//
// REQUIRES a new table that doesn't exist in this schema yet: break_log.
// See migration_break_log.sql (run it once in Neon's SQL editor) -- without
// it, every /break/start call will fail with "relation break_log does not
// exist".
//
// TIMEZONE NOTE: this writes clock_in/clock_out/break_start/break_end using
// Postgres's own now(), the same convention the reports in reports.js
// assume when they display these columns with Dart's .toLocal() (i.e.
// "the stored value is a UTC instant with no tz marker"). If your existing
// PIN-based clock-in route in auth.js actually stores the *device's local*
// wall-clock time instead, these two code paths will disagree by your UTC
// offset -- worth checking auth.js's clock-in handler against this before
// relying on both side by side.
//
// WHAT'S REAL: every number here is computed live from time_card and the
// new break_log table -- nothing in this file is a placeholder.

const express = require('express');
const router = express.Router();
const _dbPool = require('../db/pool');
const pool = _dbPool.pool || _dbPool;

async function getOpenShift(employeeId) {
  const r = await pool.query(
    `SELECT time_card_id, clock_in FROM time_card
     WHERE employee_id = $1 AND clock_out IS NULL
     ORDER BY clock_in DESC LIMIT 1`,
    [employeeId]
  );
  return r.rows[0] || null;
}

async function getOpenBreak(timeCardId) {
  const r = await pool.query(
    `SELECT break_id, break_start FROM break_log
     WHERE time_card_id = $1 AND break_end IS NULL
     ORDER BY break_start DESC LIMIT 1`,
    [timeCardId]
  );
  return r.rows[0] || null;
}

// GET /api/time-clock/status
router.get('/status', async (req, res) => {
  try {
    const [employeesR, openShiftsR] = await Promise.all([
      pool.query(`SELECT employee_id, full_name, role FROM employees WHERE is_active = true ORDER BY employee_id`),
      pool.query(
        `SELECT DISTINCT ON (tc.employee_id) tc.time_card_id, tc.employee_id, tc.clock_in
         FROM time_card tc
         WHERE tc.clock_out IS NULL
         ORDER BY tc.employee_id, tc.clock_in DESC`
      ),
    ]);

    const timeCardIds = openShiftsR.rows.map((r) => r.time_card_id);
    let breaksByTimeCard = {};
    if (timeCardIds.length > 0) {
      const breaksR = await pool.query(
        `SELECT time_card_id, break_start, break_end FROM break_log
         WHERE time_card_id = ANY($1::int[])
         ORDER BY break_start`,
        [timeCardIds]
      );
      for (const b of breaksR.rows) {
        (breaksByTimeCard[b.time_card_id] ||= []).push({ breakStart: b.break_start, breakEnd: b.break_end });
      }
    }

    const shiftByEmployee = {};
    for (const s of openShiftsR.rows) {
      const breaks = breaksByTimeCard[s.time_card_id] || [];
      shiftByEmployee[s.employee_id] = {
        timeCardId: s.time_card_id,
        clockIn: s.clock_in,
        breaks,
        isOnBreak: breaks.some((b) => b.breakEnd == null),
      };
    }

    const allEmployees = employeesR.rows.map((e) => {
      const shift = shiftByEmployee[e.employee_id];
      const status = !shift ? 'not_clocked_in' : shift.isOnBreak ? 'on_break' : 'clocked_in';
      return {
        employeeId: e.employee_id,
        name: e.full_name,
        role: e.role,
        isStoreOwner: `${e.role}`.toUpperCase() === 'STOREOWNER',
        status,
      };
    });

    const clockedInEmployees = openShiftsR.rows.map((s) => {
      const shift = shiftByEmployee[s.employee_id];
      const emp = employeesR.rows.find((e) => e.employee_id === s.employee_id);
      return {
        employeeId: s.employee_id,
        name: emp ? emp.full_name : null,
        clockIn: shift.clockIn,
        breaks: shift.breaks,
        isOnBreak: shift.isOnBreak,
      };
    });

    const clockedIn = clockedInEmployees.length;
    const onBreak = clockedInEmployees.filter((e) => e.isOnBreak).length;

    res.json({
      totalEmployees: employeesR.rows.length,
      clockedIn,
      onBreak,
      clockedOut: employeesR.rows.length - clockedIn,
      clockedInEmployees,
      allEmployees,
    });
  } catch (err) {
    console.error('GET /time-clock/status failed:', err);
    res.status(500).json({ error: 'Failed to load time clock status' });
  }
});

// POST /api/time-clock/clock-in { employeeId, registerId? }
router.post('/clock-in', async (req, res) => {
  try {
    const employeeId = parseInt(req.body.employeeId, 10);
    if (!employeeId) return res.status(400).json({ error: 'employeeId is required' });
    const registerId = req.body.registerId != null ? parseInt(req.body.registerId, 10) : null;

    const existing = await getOpenShift(employeeId);
    if (existing) return res.status(400).json({ error: 'Already clocked in' });

    const r = await pool.query(
      `INSERT INTO time_card (employee_id, register_id, clock_in) VALUES ($1, $2, now()) RETURNING time_card_id, clock_in`,
      [employeeId, registerId]
    );
    res.json({ timeCardId: r.rows[0].time_card_id, clockIn: r.rows[0].clock_in });
  } catch (err) {
    console.error('POST /time-clock/clock-in failed:', err);
    res.status(500).json({ error: 'Failed to clock in' });
  }
});

// POST /api/time-clock/clock-out { employeeId }
router.post('/clock-out', async (req, res) => {
  try {
    const employeeId = parseInt(req.body.employeeId, 10);
    if (!employeeId) return res.status(400).json({ error: 'employeeId is required' });

    const shift = await getOpenShift(employeeId);
    if (!shift) return res.status(400).json({ error: 'Not clocked in' });

    const openBreak = await getOpenBreak(shift.time_card_id);
    if (openBreak) return res.status(400).json({ error: 'Resume from break before clocking out' });

    const r = await pool.query(`UPDATE time_card SET clock_out = now() WHERE time_card_id = $1 RETURNING clock_out`, [shift.time_card_id]);
    res.json({ timeCardId: shift.time_card_id, clockOut: r.rows[0].clock_out });
  } catch (err) {
    console.error('POST /time-clock/clock-out failed:', err);
    res.status(500).json({ error: 'Failed to clock out' });
  }
});

// POST /api/time-clock/break/start { employeeId }
router.post('/break/start', async (req, res) => {
  try {
    const employeeId = parseInt(req.body.employeeId, 10);
    if (!employeeId) return res.status(400).json({ error: 'employeeId is required' });

    const shift = await getOpenShift(employeeId);
    if (!shift) return res.status(400).json({ error: 'Not clocked in' });

    const openBreak = await getOpenBreak(shift.time_card_id);
    if (openBreak) return res.status(400).json({ error: 'Already on break' });

    const r = await pool.query(
      `INSERT INTO break_log (time_card_id, employee_id, break_start) VALUES ($1, $2, now()) RETURNING break_id, break_start`,
      [shift.time_card_id, employeeId]
    );
    res.json({ breakId: r.rows[0].break_id, breakStart: r.rows[0].break_start });
  } catch (err) {
    console.error('POST /time-clock/break/start failed:', err);
    res.status(500).json({ error: 'Failed to start break' });
  }
});

// POST /api/time-clock/break/end { employeeId }
router.post('/break/end', async (req, res) => {
  try {
    const employeeId = parseInt(req.body.employeeId, 10);
    if (!employeeId) return res.status(400).json({ error: 'employeeId is required' });

    const shift = await getOpenShift(employeeId);
    if (!shift) return res.status(400).json({ error: 'Not clocked in' });

    const openBreak = await getOpenBreak(shift.time_card_id);
    if (!openBreak) return res.status(400).json({ error: 'Not on break' });

    const r = await pool.query(`UPDATE break_log SET break_end = now() WHERE break_id = $1 RETURNING break_end`, [openBreak.break_id]);
    res.json({ breakId: openBreak.break_id, breakEnd: r.rows[0].break_end });
  } catch (err) {
    console.error('POST /time-clock/break/end failed:', err);
    res.status(500).json({ error: 'Failed to end break' });
  }
});

module.exports = router;
