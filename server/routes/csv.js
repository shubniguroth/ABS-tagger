// server/routes/csv.js
//
// CRUD for CSV files in the data directory. Used by the Push pane to:
//   - list available enrichment runs
//   - preview a CSV's contents before pushing
//   - delete CSVs the user no longer wants

import { Router } from 'express';
import { listCsvFiles, readCsv, deleteCsv } from '../lib/csvStore.js';

export const csvRouter = Router();

csvRouter.get('/', async (_req, res) => {
  try {
    const files = await listCsvFiles();
    res.json({ files });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

csvRouter.get('/:filename', async (req, res) => {
  try {
    const rows = await readCsv(req.params.filename);
    res.json({ filename: req.params.filename, rows });
  } catch (err) {
    res.status(404).json({ error: err.message });
  }
});

csvRouter.delete('/:filename', async (req, res) => {
  try {
    await deleteCsv(req.params.filename);
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});
