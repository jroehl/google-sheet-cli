import { GoogleSheetCli } from './google-sheet';

const ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ';

/**
 * One A1 cell reference: an optional column (with its own "$" marker) and an optional
 * row (with its own "$" marker), or a row on its own. Each "$" must precede the part
 * it marks, so a dangling "$" (such as "A$") is not a cell reference.
 */
const A1_CELL = /^(?:\$?([A-Z]+)(\$?)(\d+)?|\$?(\d+))$/;

/**
 * Get the longest array of array of arrays
 *
 * @param {any[][]} array
 * @returns {{ index: number; array: any[]; length: number }}
 */
export const getLongestArray = (array: any[][]): { index: number; array: any[]; length: number } => {
  if (!Array.isArray(array) || !array.length) return { index: -1, array: [], length: 0 };
  const index = array.reduce((p: number, c: any[], i: number, a: any[][]) => (a[p].length > c.length ? p : i), 0);
  const longest = array[index];
  return { index, array: longest, length: longest.length };
};

/**
 * Convert number to A1 notation
 *
 * @param {number} col
 * @returns {string}
 */
export const colToA = (col: number): string => {
  if (col < 1) throw new Error('col has to be greater than 1');

  const { length } = ALPHABET;

  let div = col;
  let columnLabel = '';
  while (div) {
    let mod = div % length;
    div = Math.floor(div / length);
    if (mod == 0) {
      mod = ALPHABET.length;
      div -= 1;
    }
    columnLabel = `${ALPHABET[mod - 1]}${columnLabel}`;
  }
  return columnLabel;
};

/**
 * Convert A1 notation to number
 *
 * @param {string} label
 * @returns {number}
 */
export const aToCol = (label: string): number => {
  const match = label.match(/[A-Z0-9]+/);
  if (!match || match[0].length !== label.length) throw new Error(`Label has to be uppercase alphabet letter but is "${label}"`);

  const col = label
    .split('')
    .reverse()
    .reduce((col, char, i) => {
      return col + (char.charCodeAt(0) - 64) * ALPHABET.length ** i;
    }, 0);

  return col;
};

/**
 * Parse a single a1Notation cell reference. Either half may be missing ("B", "5", "B5").
 *
 * @param {string} a1Notation
 * @returns {{ col?: number; row?: number }}
 */
const parseA1Notation = (a1Notation: string): { col?: number; row?: number } => {
  const match = a1Notation.match(A1_CELL);
  // match[2] is the row's "$" marker and needs a row; match[4] is a row with no column.
  if (!match || (match[2] && !match[3]) || (!match[1] && !match[4])) {
    throw new Error(`Unparseable cell reference "${a1Notation}"`);
  }
  const row = match[3] || match[4];
  const parsed = {
    col: match[1] ? aToCol(match[1]) : undefined,
    row: row ? parseInt(row, 10) : undefined,
  };
  // Row zero is not a cell coordinate: reject it instead of treating the falsy zero as omitted.
  if (parsed.row !== undefined && parsed.row < 1) {
    throw new Error(`Unparseable cell reference "${a1Notation}"`);
  }
  return parsed;
};

/**
 * Split a range into its worksheet title and its a1Notation. A quoted title may contain
 * spaces, exclamation marks and apostrophes escaped by doubling them ('O''Brien').
 *
 * @param {string} range
 * @returns {{ worksheetTitle?: string; a1Notation: string; quoted: boolean }}
 */
const splitRange = (range: string): { worksheetTitle?: string; a1Notation: string; quoted: boolean } => {
  const quote = range[0];
  if (quote === "'" || quote === '"') {
    let index = 1;
    let worksheetTitle = '';
    for (; index < range.length; index++) {
      if (range[index] === quote) {
        if (range[index + 1] === quote) {
          worksheetTitle += quote;
          index++;
          continue;
        }
        break;
      }
      worksheetTitle += range[index];
    }
    // an unterminated quote, or a quoted title that is not followed by "!", is not a range
    if (range[index] !== quote) throw new Error(`Invalid range "${range}"`);
    const rest = range.slice(index + 1);
    if (rest[0] !== '!') throw new Error(`Invalid range "${range}"`);
    return { worksheetTitle, a1Notation: rest.slice(1), quoted: true };
  }

  const separator = range.lastIndexOf('!');
  if (separator < 0) return { a1Notation: range, quoted: false };
  return { worksheetTitle: range.slice(0, separator), a1Notation: range.slice(separator + 1), quoted: false };
};

/**
 * The worksheet a range names, and whether the range put it in quotes.
 *
 * Up to 2.2.0 the range parser was a regex that only recognised a *quoted* title, and getData
 * overwrote its `worksheetTitle` option with whatever came back. So a quoted title inside a
 * range has always won, and an unquoted one has always been ignored. Callers depend on both
 * halves of that, so the difference has to stay visible to the methods.
 *
 * @param {string} range
 * @returns {{ worksheetTitle?: string; quoted: boolean }}
 */
export const rangeWorksheet = (range: string): { worksheetTitle?: string; quoted: boolean } => {
  const { worksheetTitle, quoted } = splitRange(range);
  return { worksheetTitle, quoted };
};

/**
 * Parse a range from a1Notation to options
 *
 * @param {string} range
 * @returns {Pick<GoogleSheetCli.QueryOptions, 'maxCol' | 'minCol' | 'maxRow' | 'minRow' | 'worksheetTitle'>}
 */
export const parseRange = (range: string): Pick<GoogleSheetCli.QueryOptions, 'maxCol' | 'minCol' | 'maxRow' | 'minRow' | 'worksheetTitle'> => {
  const { worksheetTitle, a1Notation } = splitRange(range);

  // "'title'!" addresses the whole worksheet. A range with neither half names nothing, which
  // is what the old parser returned for it, so it keeps returning that rather than throwing.
  if (!a1Notation) return { worksheetTitle: worksheetTitle || undefined };

  try {
    const segments = a1Notation.split(':');
    // Only one colon is allowed in an A1 range; surplus segments must not be
    // silently ignored and turned into a narrower write rectangle.
    if (segments.length > 2) throw new Error(`Invalid range "${range}"`);
    const [from, to] = segments;
    const start = parseA1Notation(from);
    const end = segments.length === 2 ? parseA1Notation(to) : undefined;

    return {
      maxCol: end ? end.col : start.col,
      minCol: start.col,
      maxRow: end ? end.row : start.row,
      minRow: start.row,
      worksheetTitle,
    };
  } catch (error) {
    throw new Error(`Invalid range "${range}"`);
  }
};

/**
 * Convert query options to range notation
 *
 * @param {GoogleSheetCli.QueryOptions} [options={}]
 * @returns {string}
 */
export const getRange = (options: GoogleSheetCli.QueryOptions = {}): string => {
  const { minCol, minRow, maxCol, maxRow, worksheetTitle, range } = options;
  if (range) return range;
  const title = `'${worksheetTitle}'`;
  if (!minCol && !minRow && !maxCol && !maxRow) return title;
  if (!maxCol && !maxRow) return `${title}!${colToA(minCol || 1)}${minRow || 1}`;
  return `${title}!${colToA(minCol || 1)}${minRow || 1}:${maxCol ? colToA(maxCol) : ''}${maxRow || ''}`;
};

/**
 * Work out how big the grid has to be for `data` to fit the range the options describe.
 *
 * The write lands wherever `getRange` points, so an explicit range wins over minRow and
 * minCol exactly as it does there. A range with a bounded end has to hold the data, and
 * the grid has to hold the whole range, because the API rejects a range that reaches
 * past the grid.
 *
 * @param {GoogleSheetCli.RawData} data
 * @param {GoogleSheetCli.QueryOptions} [options={}]
 * @returns {{ rows: number; cols: number }}
 */
/**
 * Turn the range rules into a GridRange addressed by sheet id. The grid range covers the
 * supplied data and any explicit bounds, using the same start and end rules as `getRange`
 * and `requiredGrid`.
 *
 * @param {GoogleSheetCli.RawData} data
 * @param {GoogleSheetCli.QueryOptions} options
 * @param {number} sheetId
 * @returns {{ sheetId: number; startRowIndex: number; endRowIndex: number; startColumnIndex: number; endColumnIndex: number }}
 */
export const gridRangeFor = (data: GoogleSheetCli.RawData, options: GoogleSheetCli.QueryOptions, sheetId: number): { sheetId: number; startRowIndex: number; endRowIndex: number; startColumnIndex: number; endColumnIndex: number } => {
  const parsed = options.range ? parseRange(options.range) : {};
  // An explicit range that names neither a worksheet nor any cell, row or column is not an
  // omitted range: reject it instead of treating it like the default top-left cell.
  const hasCoordinates = [parsed.minCol, parsed.maxCol, parsed.minRow, parsed.maxRow].some((value) => value !== undefined);
  if (options.range && !parsed.worksheetTitle && !hasCoordinates) {
    throw new Error(`Invalid range "${options.range}"`);
  }
  // An explicit range ignores options.minRow/minCol, as getRange does. Its
  // omitted start dimension defaults to 1 rather than borrowing those options.
  const startRow = options.range ? (parsed.minRow || 1) : (options.minRow || 1);
  const startCol = options.range ? (parsed.minCol || 1) : (options.minCol || 1);
  const { length: dataCols } = getLongestArray(data);

  let endRow: number;
  let endCol: number;
  if (options.range) {
    const bounded = splitRange(options.range).a1Notation.includes(':');
    endRow = (bounded && parsed.maxRow) || startRow + data.length - 1;
    endCol = (bounded && parsed.maxCol) || startCol + dataCols - 1;
  } else {
    // maxRow/maxCol are permitted write bounds, not just grid capacity: keep
    // them as the filter endpoint so oversized data is still refused.
    endRow = options.maxRow || startRow + data.length - 1;
    endCol = options.maxCol || startCol + dataCols - 1;
  }
  return {
    sheetId,
    startRowIndex: startRow - 1,
    endRowIndex: endRow,
    startColumnIndex: startCol - 1,
    endColumnIndex: endCol,
  };
};

export const requiredGrid = (data: GoogleSheetCli.RawData, options: GoogleSheetCli.QueryOptions = {}): { rows: number; cols: number } => {
  if (!Array.isArray(data) || !data.length || !data.every(Array.isArray)) {
    throw new Error('data has to be a non-empty array of rows');
  }

  const parsed = options.range ? parseRange(options.range) : {};
  const startRow = parsed.minRow || options.minRow || 1;
  const startCol = parsed.minCol || options.minCol || 1;
  const { length: longest } = getLongestArray(data);

  const rows = startRow + data.length - 1;
  const cols = startCol + longest - 1;

  // a range without a ":" is an anchor cell, not a bound; maxRow and maxCol only
  // reach the API when there is no explicit range for getRange to prefer
  let endRow = options.range ? undefined : options.maxRow;
  let endCol = options.range ? undefined : options.maxCol;
  if (options.range && splitRange(options.range).a1Notation.includes(':')) {
    endRow = parsed.maxRow;
    endCol = parsed.maxCol;
  }

  if (options.range && ((endRow && rows > endRow) || (endCol && cols > endCol))) {
    throw new Error(`data (${data.length}x${longest}) does not fit range ${options.range}`);
  }

  return { rows: Math.max(rows, endRow || 0), cols: Math.max(cols, endCol || 0) };
};
