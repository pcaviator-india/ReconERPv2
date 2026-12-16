const express = require('express');
const router = express.Router();
const { authenticateToken } = require('../middleware/auth');

function formatJobRow(r) {
  return {
    jobId: r.job_id,
    type: r.job_type || '',
    refId: r.ref_id || '',
    title: r.title || '',
    status: r.status || 'RUNNING',
    progress: Number(r.progress) || 0,
    step: r.step || '',
    pdfUrl: r.pdf_url || '',
    emailSent: r.email_sent === null || r.email_sent === undefined ? null : !!Number(r.email_sent),
    error: r.error_message || '',
    createdBy: r.created_by || '',
    createdAt: r.created_at || '',
    updatedAt: r.updated_at || ''
  };
}

/**
 * GET /api/v1/jobs/:jobId
 * Get status of a background job
 */
router.get('/:jobId', authenticateToken, async (req, res) => {
  try {
    const db = req.app.locals.db;
    const stmt = await db.prepare('SELECT * FROM background_jobs WHERE job_id = ?');
    const job = await stmt.bind(req.params.jobId).first();

    if (!job) {
      return res.status(404).json({ status: 'error', message: 'Job not found' });
    }

    res.json({ status: 'success', data: formatJobRow(job) });
  } catch (err) {
    console.error('Get job error:', err);
    res.status(500).json({ status: 'error', message: 'Internal server error' });
  }
});

/**
 * POST /api/v1/jobs
 * Batch get multiple job statuses
 * Body: { jobIds: [...] }
 */
router.post('/', authenticateToken, async (req, res) => {
  try {
    const { jobIds } = req.body;

    if (!jobIds || !Array.isArray(jobIds)) {
      return res.status(400).json({ status: 'error', message: 'jobIds array is required' });
    }

    if (jobIds.length === 0) {
      return res.json({ status: 'success', data: [] });
    }

    const db = req.app.locals.db;
    const placeholders = jobIds.map(() => '?').join(',');
    const stmt = await db.prepare(`
      SELECT * FROM background_jobs WHERE job_id IN (${placeholders})
    `);

    const result = await stmt.bind(...jobIds).all();
    const rows = result.results || result || [];
    const byId = {};
    rows.forEach((r) => { byId[r.job_id] = r; });

    const formatted = jobIds.map((id) => {
      const row = byId[id];
      if (!row) {
        return { jobId: id, status: 'UNKNOWN', progress: 0, step: 'Expired or unknown job' };
      }
      return formatJobRow(row);
    });

    res.json({ status: 'success', data: formatted });
  } catch (err) {
    console.error('Get jobs error:', err);
    res.status(500).json({ status: 'error', message: 'Internal server error' });
  }
});

module.exports = router;
