const { queryOne, run } = require('./d1');

/**
 * Generate next document number like DOC-2026-00001
 */
async function nextDocNumber() {
  const year = new Date().getFullYear();

  // Get current sequence for this year
  let seq = await queryOne(
    'SELECT * FROM doc_sequence WHERE year = ?',
    [year]
  );

  if (!seq) {
    // New year — insert fresh sequence
    await run(
      'INSERT INTO doc_sequence (year, last_number) VALUES (?, 1)',
      [year]
    );
    return formatDocNumber(year, 1);
  }

  const next = seq.last_number + 1;

  await run(
    'UPDATE doc_sequence SET last_number = ? WHERE year = ?',
    [next, year]
  );

  return formatDocNumber(year, next);
}

function formatDocNumber(year, number) {
  return `DOC-${year}-${String(number).padStart(5, '0')}`;
}

module.exports = { nextDocNumber };
