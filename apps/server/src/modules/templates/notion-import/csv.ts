/**
 * Minimal RFC 4180 CSV parser for Notion database exports.
 * Handles quoted fields, doubled quotes, CRLF and newlines inside quotes.
 */

/** Notion writes a UTF-8 byte order mark at the start of its CSV files. */
function stripBom(text: string): string {
  return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
}

interface CsvState {
  text: string;
  rows: string[][];
  row: string[];
  field: string;
  quoted: boolean;
}

function endField(state: CsvState): void {
  state.row.push(state.field);
  state.field = '';
}

function endRow(state: CsvState): void {
  endField(state);
  state.rows.push(state.row);
  state.row = [];
}

/** Read one character inside quotes. Returns the index of the last character used. */
function readQuoted(state: CsvState, i: number): number {
  const ch = state.text[i]!;
  if (ch !== '"') {
    state.field += ch;
    return i;
  }
  if (state.text[i + 1] === '"') {
    state.field += '"';
    return i + 1;
  }
  state.quoted = false;
  return i;
}

/** Read one character outside quotes. Returns the index of the last character used. */
function readPlain(state: CsvState, i: number): number {
  const ch = state.text[i]!;
  if (ch === '"' && state.field.length === 0) {
    state.quoted = true;
  } else if (ch === ',') {
    endField(state);
  } else if (ch === '\n' || ch === '\r') {
    endRow(state);
    if (ch === '\r' && state.text[i + 1] === '\n') return i + 1;
  } else {
    state.field += ch;
  }
  return i;
}

export function parseCsv(input: string): string[][] {
  const state: CsvState = { text: stripBom(input), rows: [], row: [], field: '', quoted: false };
  for (let i = 0; i < state.text.length; i++) {
    i = state.quoted ? readQuoted(state, i) : readPlain(state, i);
  }
  if (state.field.length > 0 || state.row.length > 0) endRow(state);
  return state.rows.filter((r) => r.some((cell) => cell.trim().length > 0));
}
