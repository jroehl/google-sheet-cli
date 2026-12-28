import { randomInt } from 'node:crypto';
import { auth, sheets, sheets_v4 } from '@googleapis/sheets';
import { CredentialsInput, normalizeCredentials } from './credentials';
import { log } from './log';
import { colToA, getLongestArray, getRange, gridRangeFor, parseRange, rangeWorksheet, requiredGrid } from './utils';

export namespace GoogleSheetCli {
  export interface Credentials {
    client_email: string;
    private_key: string;
  }

  export type RawData = (string | number | boolean | null)[][];

  export enum ValueInputOption {
    USER_ENTERED = 'USER_ENTERED',
    RAW = 'RAW',
  }

  export interface QueryOptions {
    minCol?: number;
    maxCol?: number;
    minRow?: number;
    maxRow?: number;
    range?: string;
    valueInputOption?: ValueInputOption;
    worksheetTitle?: string | null;
    hasHeaderRow?: boolean;
  }

  export interface FormattedData {
    [name: string]: string;
  }

  export interface SheetData {
    rawData: RawData;
    formatted: FormattedData[];
    header: string[];
    range?: string | null;
  }
}

// The Sheets API scope. 2.x asked for the retired Sheets v3 feed scope, which Google still
// accepted for v4 calls; this is the scope the v4 API actually documents, and it covers every
// call this class makes, `spreadsheets.create` included. Service account JWTs carry their scope
// in the assertion rather than in a consent screen, so nothing has to be re-granted.
const SHEETS_SCOPE = 'https://www.googleapis.com/auth/spreadsheets';

const LOG_NAMESPACE = 'gsheet:sheets';

/**
 * Say on stderr why a call did nothing. Not gated behind DEBUG, unlike the credentials
 * output: a silent no-op is the thing worth warning about, so the caller has to see it
 * without knowing to ask.
 */
const warn = (message: string): void => log(LOG_NAMESPACE, message);

/**
 * How long to wait before each retry of a quota rejection, in ms.
 *
 * Google answers a spent per-minute quota with `429 RESOURCE_EXHAUSTED` and asks for exponential
 * backoff (https://developers.google.com/workspace/sheets/api/limits). Retrying that is already
 * happening: `googleapis-common` sets `retry: true` on every request it builds, and 429 is in
 * gaxios' default `statusCodesToRetry`. What is not happening is waiting long enough. gaxios'
 * default schedule is 100ms, 500ms, 1500ms, so - measured against the fake in test/fake-sheets.ts
 * - all four attempts land inside 2.1s of a limit that is counted over a whole minute, and each
 * of them spends another unit of the quota they are queueing for.
 *
 * Three waits of 3s, 12s and 48s put the last attempt 63s after the first rejection, so the
 * minute that rejection was counted in has rolled over by the time it is made. A bucket still
 * empty then is not transient, and the call fails carrying Google's own message.
 */
const QUOTA_BACKOFF_MS = [3_000, 12_000, 48_000];

/**
 * Retry settings handed to every request the client makes.
 *
 * `retryBackoff` is the only thing set, and it replaces nothing but the length of the wait.
 * For every request that does not pass its own options, gaxios keeps deciding *whether* to retry -
 * the same statuses, the same methods, the same three retries - and a request that succeeds never
 * reaches any of this. A rejection that is not a 429 keeps gaxios' own delay.
 *
 * gaxios only retries GET, HEAD, PUT, OPTIONS and DELETE, so this alone covers `spreadsheets.get`
 * and `values.update` but no POST. The `batchUpdate` calls opt in one by one with
 * `BATCH_UPDATE_RETRY`. `spreadsheets.create` retries a 429 only (`CREATE_RETRY`), because a
 * create Google carried out before answering with a 5xx would be replayed into a second
 * spreadsheet.
 */
const RETRY_CONFIG = {
  retryBackoff: (error: any, defaultBackoffMs: number): Promise<void> => {
    // gaxios has already counted this attempt when it calls us, so the first retry is 1. A 5xx
    // retry before a 429 moves the schedule on too, which only makes the quota wait longer.
    const attempt: number = error?.config?.retryConfig?.currentRetryAttempt || 1;
    const quota = error?.response?.status === 429;
    const ms = quota ? QUOTA_BACKOFF_MS[attempt - 1] ?? QUOTA_BACKOFF_MS[QUOTA_BACKOFF_MS.length - 1] : defaultBackoffMs;
    // A silent 48 second pause is indistinguishable from a hang, so say what is being waited for.
    if (quota) warn(`quota exceeded, retrying in ${Math.round(ms / 1000)}s (attempt ${attempt} of ${QUOTA_BACKOFF_MS.length})`);
    return new Promise((resolve) => setTimeout(resolve, ms));
  },
};

/**
 * Per-request options that let a `spreadsheets.batchUpdate` POST be retried on 429 and 5xx (#467).
 *
 * A single transient 503 on `addWorksheet` failed a whole release run, because POST is not in
 * gaxios' default method list. googleapis-common deep-merges these options over the client's, so
 * `RETRY_CONFIG.retryBackoff` - and with it the quota schedule - still decides how long to wait.
 * That merge combines arrays index by index, so `RETRY_CONFIG` must not set either list itself:
 * `['POST']` would only overwrite its first entry.
 *
 * The status list is spelled out, since gaxios' default would also replay 1xx and 408, and
 * `noResponseRetries` is 0: a request that got no answer may have been carried out, and only a
 * status says it was not.
 *
 * A 5xx waits 1s, 2s and 12s, where gaxios' default of 100ms, 500ms and 1.5s gave up 2.1s after
 * the first 503, short enough that a backend hiccup of a few seconds still failed the run. A 429
 * keeps the quota schedule, which `retryBackoff` picks by status.
 */
const BATCH_UPDATE_RETRY = {
  retryConfig: {
    httpMethodsToRetry: ['POST'],
    statusCodesToRetry: [
      [429, 429],
      [500, 599],
    ],
    noResponseRetries: 0,
    // these two produce 1s, 2s, 12s; GRID_SIZING_SERVER_ERROR_DELAYS_MS repeats that by hand
    retryDelay: 1_000,
    retryDelayMultiplier: 5,
  },
};

/**
 * Retry options for a fixed-range values write (`values.batchUpdateByDataFilter`).
 *
 * Replacing the same cells with the same values is idempotent, so a POST may be replayed after
 * a connection reset or a 408 as well as a 429 or 5xx: the values.update PUT this replaced was
 * retried on those by gaxios' defaults. POST is enabled while the status list and
 * `noResponseRetries` keep those transport retries, and `retryBackoff` still gives a 429 the
 * quota schedule.
 */
const VALUE_WRITE_RETRY = {
  retryConfig: {
    httpMethodsToRetry: ['POST'],
    statusCodesToRetry: [
      [100, 199],
      [408, 408],
      [429, 429],
      [500, 599],
    ],
    noResponseRetries: 2,
    // these two produce 1s, 2s, 12s, the same schedule as BATCH_UPDATE_RETRY
    retryDelay: 1_000,
    retryDelayMultiplier: 5,
  },
};

/**
 * `BATCH_UPDATE_RETRY` for one call, plus whether that call was answered with a 5xx before it
 * was replayed.
 *
 * A batch is applied whole or not at all, so the one case a replay gets wrong is a batch Google
 * applied and then answered with a 5xx: the replay of an `addSheet` or `deleteSheet` is then
 * refused, because the sheet is already there or already gone, and the caller would see a bare
 * 400 for an operation that may have happened. Knowing a 5xx came first lets the caller check
 * the spreadsheet for the outcome.
 *
 * `appendDimension` is relative, so its replay would grow the grid a second time instead of being
 * refused. `ensureGridSize` therefore does not use this; see `GRID_SIZING_RETRY`.
 *
 * @returns {{ options: { retryConfig: typeof BATCH_UPDATE_RETRY.retryConfig & { onRetryAttempt: (error: any) => void } }; replayedAfterServerError: () => boolean }}
 */
const batchUpdateRetry = () => {
  let serverError = false;
  return {
    options: {
      retryConfig: {
        ...BATCH_UPDATE_RETRY.retryConfig,
        onRetryAttempt: (error: any): void => {
          if (error?.response?.status >= 500) serverError = true;
        },
      },
    },
    replayedAfterServerError: (): boolean => serverError,
  };
};

/**
 * Grid sizing retries a 429 like any other batch, but handles a 5xx itself. A 429 is a rejection,
 * while a 5xx may follow a batch Google applied, and replaying a relative `appendDimension` then
 * grows the grid twice: spare cells that count against the spreadsheet's size limit. So after a
 * 5xx `ensureGridSize` waits, reads the grid back and appends only what is still missing. The
 * waits are the ones `BATCH_UPDATE_RETRY` gives every other batch.
 */
const GRID_SIZING_RETRY = {
  retryConfig: {
    ...BATCH_UPDATE_RETRY.retryConfig,
    statusCodesToRetry: [[429, 429]],
  },
};
/**
 * A 429 is a rejection, so a create it answered made nothing and can be sent again on the quota
 * schedule. A 5xx is not retried: the spreadsheet may exist, and a replay would make a second one.
 */
// its own object, so that widening grid sizing's retry never reaches a create
const CREATE_RETRY = {
  retryConfig: {
    ...BATCH_UPDATE_RETRY.retryConfig,
    statusCodesToRetry: [[429, 429]],
  },
};

// what BATCH_UPDATE_RETRY's retryDelay and retryDelayMultiplier make gaxios wait; change together
const GRID_SIZING_SERVER_ERROR_DELAYS_MS = [1_000, 2_000, 12_000];

/**
 * GoogleSheet helper class for CRUD operations
 *
 * @export
 * @class GoogleSheet
 */
export default class GoogleSheet {
  private sheets!: sheets_v4.Sheets;

  /**
   * Creates an instance of GoogleSheet.
   * @param {string} [spreadsheetId]
   * @param {string} [worksheetTitle]
   * @memberof GoogleSheet
   */
  constructor(private spreadsheetId?: string, private worksheetTitle?: string | null) {}

  /**
   * Authorize with credentials, either passed directly or read from a service account JSON file
   *
   * @param {CredentialsInput} credentials
   * @returns {Promise<void>}
   * @memberof GoogleSheet
   */
  async authorize(credentials: CredentialsInput): Promise<void> {
    const { client_email, private_key } = normalizeCredentials(credentials);
    if (!client_email) throw new Error('client_email is required to authorize');
    if (!private_key) throw new Error('private_key is required to authorize');
    // Create the JWT client
    const client = new auth.JWT({ email: client_email, key: private_key, scopes: [SHEETS_SCOPE] });
    this.sheets = sheets({ version: 'v4', auth: client, retryConfig: RETRY_CONFIG });
  }

  /**
   * Get information about the spreadsheet.
   *
   * @param {string} [spreadsheetId]
   * @returns {Promise<sheets_v4.Schema$Spreadsheet>}
   * @memberof GoogleSheet
   */
  async getSpreadsheet(spreadsheetId?: string): Promise<sheets_v4.Schema$Spreadsheet> {
    const { data: sheet } = await this.sheets.spreadsheets.get({
      spreadsheetId: spreadsheetId || this.spreadsheetId,
    });

    if (!sheet) throw new Error(`Spreadsheet "${spreadsheetId || this.spreadsheetId}" not found`);
    return sheet;
  }

  /**
   * Get information about the worksheet.
   *
   * @param {string} title
   * @param {string} [spreadsheetId]
   * @param {{ spreadsheet?: sheets_v4.Schema$Spreadsheet }} [snapshot] shared metadata cache
   * @returns {Promise<sheets_v4.Schema$Sheet>}
   * @memberof GoogleSheet
   */
  async getWorksheet(
    title: string,
    spreadsheetId?: string,
    snapshot?: { spreadsheet?: sheets_v4.Schema$Spreadsheet }
  ): Promise<sheets_v4.Schema$Sheet> {
    const spreadsheet = snapshot?.spreadsheet ?? (await this.getSpreadsheet(spreadsheetId));
    if (snapshot) snapshot.spreadsheet = spreadsheet;
    return this.worksheetFrom(spreadsheet, title);
  }

  /**
   * Find a worksheet in an already fetched spreadsheet and remember it as the current title.
   *
   * @param {sheets_v4.Schema$Spreadsheet} spreadsheet
   * @param {string} title
   * @returns {sheets_v4.Schema$Sheet}
   * @memberof GoogleSheet
   */
  private worksheetFrom(
    spreadsheet: sheets_v4.Schema$Spreadsheet,
    title: string,
    caseInsensitive = false
  ): sheets_v4.Schema$Sheet {
    const { sheets = [], properties: { title: ssTitle = '' } = {} } = spreadsheet;
    const wanted = title.toLowerCase();

    const sheet = sheets.find(({ properties: { title: ws } = {} }) =>
      caseInsensitive ? (ws ?? '').toLowerCase() === wanted : ws === title
    );
    if (!sheet) throw new Error(`Sheet "${title}" not found in "${ssTitle}"`);

    this.worksheetTitle = sheet?.properties?.title;
    return sheet;
  }

  /**
   * Get the data of the specified cells (or every available cell data)
   *
   * @param {GoogleSheetCli.QueryOptions} [options={}]
   * @param {string} [spreadsheetId]
   * @returns {Promise<GoogleSheetCli.SheetData>}
   * @memberof GoogleSheet
   */
  async getData(options: GoogleSheetCli.QueryOptions = {}, spreadsheetId?: string): Promise<GoogleSheetCli.SheetData> {
    options.worksheetTitle = options.worksheetTitle || this.worksheetTitle;
    if (options.range) {
      const parsedOptions = parseRange(options.range);
      // A quoted title inside the range overwrites worksheetTitle; an unquoted one does not.
      // That is not a preference, it is what 2.2.0 did - its regex only ever recognised the
      // quoted form - and the choice is remembered on the instance, so it steers every later
      // command in the run as well. Both halves have to stay.
      if (parsedOptions.worksheetTitle && rangeWorksheet(options.range).quoted) {
        options.worksheetTitle = parsedOptions.worksheetTitle;
      }
      if (parsedOptions.minCol) {
        options.minCol = parsedOptions.minCol;
      }
      if (parsedOptions.maxCol) {
        options.maxCol = parsedOptions.maxCol;
      }
      if (parsedOptions.minRow) {
        options.minRow = parsedOptions.minRow;
      }
      if (parsedOptions.maxRow) {
        options.maxRow = parsedOptions.maxRow;
      }
    }

    if (!options.worksheetTitle) {
      throw new Error('Option property "worksheetTitle" is required');
    }

    const sheet = await this.getWorksheet(options.worksheetTitle, spreadsheetId);
    const { rowCount = 0, columnCount = 0 } = sheet?.properties?.gridProperties || {};

    const sanitizedOptions: GoogleSheetCli.QueryOptions = {
      ...options,
      maxCol: options.maxCol || columnCount || 0,
      maxRow: options.maxRow || rowCount || 0,
    };

    const res = await this.sheets.spreadsheets.values.get({
      spreadsheetId: spreadsheetId || this.spreadsheetId,
      range: getRange(sanitizedOptions),
    });

    const range = res.data.range;
    let values = res.data.values;

    let header: string[] = [];
    if (sanitizedOptions.hasHeaderRow) {
      if (!sanitizedOptions.minRow || sanitizedOptions.minRow <= 1) {
        [header, ...values] = values || [];
      } else {
        const res = await this.sheets.spreadsheets.values.get({
          spreadsheetId: spreadsheetId || this.spreadsheetId,
          range: getRange({
            ...sanitizedOptions,
            worksheetTitle: options.worksheetTitle,
            minRow: 1,
            maxRow: 1,
            range: undefined,
          }),
        });
        [header] = res.data.values ?? [[]];
        if (!header.length) throw new Error('No header row exists');
      }
    }

    // Where the generated `(A)`, `(B)` labels below start counting, and how many of them there
    // are. With an explicit minCol it is minCol, as it always was. With minCol absent it depends
    // on whether 2.2.x got this far at all, and the two cases are deliberately different.
    //
    // 2.2.x used 0 here. `colToA` refuses anything below 1, and the loop below only calls it for
    // a blank heading, so `colToA(0)` was reached exactly when minCol was absent *and* header[0]
    // was falsy - and only at c === 0, because for c >= 1 the argument was already at least 1.
    // That splits every call into two populations that cannot overlap, since one call has one
    // header[0]:
    //
    //   header[0] present -> 2.2.x returned a result. Its generated labels were wrong: with
    //                        origin 0 it named column B "(A)" and column D "(C)", one column to
    //                        the left of the cell each label sits over, and the same arithmetic
    //                        emitted one label too many when the read returned no rows. Those
    //                        wrong labels are the keys of the `formatted` objects, and the
    //                        GitHub action serialises them into its `results` output, so a
    //                        workflow may be reading them today. They are kept. Do not "fix"
    //                        them here: correcting them is a change to output that currently
    //                        works, which belongs in a release that announces it.
    //   header[0] absent  -> 2.2.x threw `col has to be greater than 1` and returned nothing.
    //                        Nothing can depend on a throw, so this is the one place free to use
    //                        the origin the range actually has: `getRange` reads from
    //                        `colToA(minCol || 1)`, so column 1 it is.
    //
    // The asymmetry is the point. It preserves everything that worked and unblocks everything
    // that did not, and it is measured against published 2.2.0 in test-docs/revive-v3.md.
    const returnedOn22x = Boolean(header && header[0]);
    const labelOrigin = sanitizedOptions.minCol || (returnedOn22x ? 0 : 1);

    let maxCol = (sanitizedOptions.maxCol ? sanitizedOptions.maxCol + 1 : 0) - labelOrigin;
    let maxRow = 0;
    if (values) {
      maxCol = getLongestArray(values).length;
      maxRow = values.length;
    }

    // fill missing headings
    for (let c = 0; c < maxCol; c++) {
      header[c] = header[c] || `(${colToA(c + labelOrigin)})`;
    }

    let formatted: GoogleSheetCli.FormattedData[] = [];
    let rawData: GoogleSheetCli.RawData = [];
    for (let r = 0; r < maxRow; r++) {
      const row = values?.[r] || [];
      const rawRow = [];
      let set = {};
      for (let c = 0; c < maxCol; c++) {
        const heading = header[c];
        const cell = row[c] || '';
        rawRow[c] = cell;
        set = { ...set, [heading]: cell };
      }
      formatted = [...formatted, set];
      rawData = [...rawData, rawRow];
    }

    return { rawData, formatted, header, range };
  }

  /**
   * Append row data to a worksheet, starting after the last row in a specific column
   *
   * @param {GoogleSheetCli.RawData} data
   * @param {GoogleSheetCli.QueryOptions} options
   * @param {string} [spreadsheetId]
   * @returns {Promise<void>}
   * @memberof GoogleSheet
   */
  async appendData(data: GoogleSheetCli.RawData, options: GoogleSheetCli.QueryOptions, spreadsheetId?: string): Promise<void> {
    // `getData` fills `worksheetTitle` in on the object it is handed, from the range or from the
    // title remembered on the instance. Hand it a copy: `updateData` has to see the title the
    // caller passed to *this* call, or its absence, not one an earlier command left behind.
    // Only `minRow` is written back, because callers (and the action's e2e) read it there.
    const { rawData }: GoogleSheetCli.SheetData = await this.getData({ ...options }, spreadsheetId);
    options.minRow = rawData.length + 1;
    await this.updateData(data, options, spreadsheetId);
  }

  /**
   * Update the data starting at a specific row and column
   *
   * @param {GoogleSheetCli.RawData} data [['A1', 'A2', 'A3', 'A4', 'A5'], ['B1', 'B2', 'B3', 'B4', 'B5', 'B6']]
   * @param {GoogleSheetCli.QueryOptions} options
   * @param {string} [spreadsheetId]
   * @returns {Promise<void>}
   * @memberof GoogleSheet
   */
  async updateData(data: GoogleSheetCli.RawData, options: GoogleSheetCli.QueryOptions, spreadsheetId?: string): Promise<void> {
    // what the caller actually named, before the remembered title fills the gap. Only a title
    // the caller passed can contradict a range; a title left over from an earlier command on
    // the same instance is not something they said here.
    const namedTitle = options.worksheetTitle;
    options.worksheetTitle = options.worksheetTitle || this.worksheetTitle;

    // Which worksheet this call resolves to follows getData: a quoted title inside the range
    // wins, an unquoted one does not, because that is what 2.2.0 did.
    const { worksheetTitle: rangeTitle, quoted } = options.range ? rangeWorksheet(options.range) : { worksheetTitle: undefined, quoted: false };

    // A caller who names one worksheet and a range naming another has said two contradictory
    // things, whichever way the range spelled it. 2.2.0 resolved that silently in the range's
    // favour, because getRange hands the range to the API untouched, and a fix release may not
    // turn a call that worked into a failure. So: say which one wins, then do what 2.2.0 did.
    // 3.0.0 keeps the warning rather than turning it into a refusal: a refusal would break a
    // call every 2.x release completed, and every other break in that major is a platform
    // move. See test-docs/revive-v3.md for the decision.
    const sameTitle = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();
    const contradicted = Boolean(rangeTitle && namedTitle && !sameTitle(rangeTitle, namedTitle));
    if (contradicted) {
      warn(`range "${options.range}" targets worksheet "${rangeTitle}" but worksheetTitle is "${namedTitle}"; writing to "${rangeTitle}", as 2.2.x did`);
    }

    // The range's worksheet is where the write lands whenever it won, so it is also the one to
    // resolve and to grow. Growing the other one would add rows to a sheet nobody wrote to.
    const targetTitle = (quoted || contradicted ? rangeTitle : undefined) || options.worksheetTitle;

    // A job that writes "whatever came in today" and finds nothing succeeded on every quiet day
    // before 2.3.0, so an empty array stays a success. It just no longer costs a request: when a
    // worksheet title is already known there is nothing to resolve, so return before any lookup.
    if (Array.isArray(data) && data.every(Array.isArray) && !data.length && targetTitle) {
      warn('no rows to write, nothing was sent to the spreadsheet');
      return;
    }

    // A bare range name may be a named range or a worksheet title rather than A1 coordinates.
    // Resolve it from the spreadsheet before parseRange turns an uppercase name such as `ZZ`
    // into column 702, or rejects a lowercase title such as `foo`. A cell-shaped reference
    // such as `B2` stays a cell reference on the target worksheet: quoting is required to
    // select a worksheet whose title looks like a cell.
    const cellShaped = options.range ? /^\$?[A-Za-z]+\$?\d+$/.test(options.range) : false;
    const bareRange =
      options.range &&
      !cellShaped &&
      !options.range.includes('!') &&
      !options.range.includes(':') &&
      !/^['\"]/.test(options.range)
        ? options.range
        : undefined;

    // An explicit range that names neither a worksheet nor any cell, row or column (for
    // example `!`) is not an omitted range: reject it before the grid resolver defaults to A1.
    if (options.range && !rangeTitle && !bareRange) {
      const parsedRange = parseRange(options.range);
      const hasCoordinates = [parsedRange.minCol, parsedRange.maxCol, parsedRange.minRow, parsedRange.maxRow].some(
        (value) => value !== undefined
      );
      if (!parsedRange.worksheetTitle && !hasCoordinates) throw new Error(`Invalid range "${options.range}"`);
    }
    // One metadata snapshot serves the named-range lookup, the sheet lookup and, for a
    // sheet-less range, the choice of destination worksheet.
    const snapshot: { spreadsheet?: sheets_v4.Schema$Spreadsheet } = {};
    const loadSpreadsheet = async (): Promise<sheets_v4.Schema$Spreadsheet> => {
      if (!snapshot.spreadsheet) snapshot.spreadsheet = await this.getSpreadsheet(spreadsheetId);
      return snapshot.spreadsheet;
    };
    let namedRange: sheets_v4.Schema$GridRange | undefined;
    let bareWorksheet: sheets_v4.Schema$Sheet | undefined;
    if (bareRange) {
      const spreadsheet = await loadSpreadsheet();
      const wanted = bareRange.toLowerCase();
      namedRange = (spreadsheet.namedRanges ?? []).find((item) => item.name?.toLowerCase() === wanted)?.range ?? undefined;
      if (!namedRange) {
        // A bare name that is not a named range may still be a worksheet title. Sheets reads
        // it as the whole sheet, never as A1 coordinates: `FOO` is sheet FOO, not column 4461.
        bareWorksheet = (spreadsheet.sheets ?? []).find((item) => (item.properties?.title ?? '').toLowerCase() === wanted);
      }
    }
    if (!targetTitle && !namedRange && !bareWorksheet) throw new Error('Specify worksheetTitle');
    if (!Array.isArray(data) || !data.every(Array.isArray)) {
      throw new Error('Check "data" property - has to be supplied as nested array ([["1", "2"], ["3", "4"]])');
    }
    if (!data.length) {
      warn('no rows to write, nothing was sent to the spreadsheet');
      return;
    }

    if (namedRange) {
      const sheetId = namedRange.sheetId;
      if (sheetId === undefined || sheetId === null) throw new Error(`Named range "${bareRange}" has no sheet id`);
      const sheet = (snapshot.spreadsheet?.sheets ?? []).find((item) => item.properties?.sheetId === sheetId);
      if (!sheet) throw new Error(`Worksheet for named range "${bareRange}" not found`);
      const startRowIndex = namedRange.startRowIndex ?? 0;
      const startColumnIndex = namedRange.startColumnIndex ?? 0;
      const { length: dataCols } = getLongestArray(data);
      // The named range's explicit endpoints are the permitted write rectangle, so data that
      // would reach past them is refused instead of widening the filter over other cells.
      const requiredEndRow = startRowIndex + data.length;
      const requiredEndCol = startColumnIndex + dataCols;
      const explicitEndRow = namedRange.endRowIndex ?? undefined;
      const explicitEndCol = namedRange.endColumnIndex ?? undefined;
      if (
        (explicitEndRow !== undefined && requiredEndRow > explicitEndRow) ||
        (explicitEndCol !== undefined && requiredEndCol > explicitEndCol)
      ) {
        throw new Error(`data (${data.length}x${dataCols}) does not fit range ${bareRange}`);
      }
      const writeEndRow = explicitEndRow ?? requiredEndRow;
      const writeEndCol = explicitEndCol ?? requiredEndCol;
      // Grid capacity is sized separately from the write rectangle, so the grid still holds
      // the whole named range even when the data covers only part of it.
      await this.ensureGridSize(sheet, Math.max(writeEndRow, requiredEndRow), Math.max(writeEndCol, requiredEndCol), spreadsheetId);
      if (namedTitle) this.worksheetTitle = namedTitle;
      await this.sheets.spreadsheets.values.batchUpdateByDataFilter({
        spreadsheetId: spreadsheetId || this.spreadsheetId,
        requestBody: {
          valueInputOption: options.valueInputOption || GoogleSheetCli.ValueInputOption.RAW,
          data: [
            {
              dataFilter: {
                gridRange: {
                  sheetId,
                  startRowIndex,
                  endRowIndex: writeEndRow,
                  startColumnIndex,
                  endColumnIndex: writeEndCol,
                },
              },
              values: data,
            },
          ],
        },
      }, VALUE_WRITE_RETRY);
      return;
    }
    if (bareWorksheet) {
      const sheetId = bareWorksheet.properties?.sheetId;
      if (sheetId === undefined || sheetId === null) throw new Error(`Worksheet "${bareWorksheet.properties?.title}" has no sheet id`);
      const sheetTitle = bareWorksheet.properties?.title ?? bareRange ?? '';
      if (namedTitle && !sameTitle(sheetTitle, namedTitle)) {
        warn(`range "${options.range}" targets worksheet "${sheetTitle}" but worksheetTitle is "${namedTitle}"; writing to "${sheetTitle}", as 2.2.x did`);
      }
      const { length: dataCols } = getLongestArray(data);
      // A whole-sheet reference starts at A1, so the data rectangle is the write filter and
      // the grid is grown to hold it, as values.update on a sheet title did.
      await this.ensureGridSize(bareWorksheet, data.length, dataCols, spreadsheetId);
      if (namedTitle) this.worksheetTitle = namedTitle;
      await this.sheets.spreadsheets.values.batchUpdateByDataFilter({
        spreadsheetId: spreadsheetId || this.spreadsheetId,
        requestBody: {
          valueInputOption: options.valueInputOption || GoogleSheetCli.ValueInputOption.RAW,
          data: [
            {
              dataFilter: {
                gridRange: {
                  sheetId,
                  startRowIndex: 0,
                  endRowIndex: data.length,
                  startColumnIndex: 0,
                  endColumnIndex: dataCols,
                },
              },
              values: data,
            },
          ],
        },
      }, VALUE_WRITE_RETRY);
      return;
    }
    if (!targetTitle) throw new Error('Specify worksheetTitle');
    const { rows, cols } = requiredGrid(data, options);
    // Only size a grid the write is going to land in, and only read the one being sized. With an
    // unquoted range and no explicit title the call resolves to the remembered worksheet while
    // getRange sends the write to the range's, so growing here would add rows to a sheet nobody
    // asked about - and fetching it would fail a write that 2.2.0 completed, whenever the
    // remembered title has since been renamed away.
    let sheet: sheets_v4.Schema$Sheet | undefined;
    if (!rangeTitle || sameTitle(rangeTitle, targetTitle)) {
      // A range and worksheetTitle that agree only in case can spell the existing tab either
      // way; resolve the range's title case-insensitively instead of requiring exact casing.
      if (rangeTitle && rangeTitle !== targetTitle) {
        sheet = this.worksheetFrom(await loadSpreadsheet(), rangeTitle, true);
      } else {
        sheet = await this.getWorksheet(targetTitle, spreadsheetId, snapshot);
      }
      await this.ensureGridSize(sheet, rows, cols, spreadsheetId);
    }
    // The write goes by sheet id, so resolve the worksheet the A1 range names. For an unquoted
    // range that differs from the remembered title, that is the range's worksheet; the lookup
    // above only sized the remembered one (and was skipped for this reason). A sheet-less range
    // (for example "A1") targets the first worksheet, as values.update did.
    let writeTitle = rangeTitle || targetTitle;
    if (options.range && !rangeTitle) {
      const { sheets: current = [] } = await loadSpreadsheet();
      // Sheets resolves an unqualified A1 range against the first visible worksheet by tab index.
      sheet = [...current]
        .sort((a, b) => (a.properties?.index ?? 0) - (b.properties?.index ?? 0))
        .find((item) => !item.properties?.hidden) ?? current[0];
      writeTitle = sheet?.properties?.title || writeTitle;
    } else if (!sheet) {
      const remembered = this.worksheetTitle;
      const spreadsheet = await loadSpreadsheet();
      // An unquoted range title follows Sheets' case-insensitive title matching.
      sheet = this.worksheetFrom(spreadsheet, rangeTitle || targetTitle, Boolean(rangeTitle));
      // Looking up the range's sheet must not adopt it as the remembered default.
      this.worksheetTitle = remembered;
    }

    const sheetId = sheet?.properties?.sheetId;
    if (sheetId === undefined || sheetId === null) throw new Error(`Worksheet "${writeTitle}" has no sheet id`);
    const gridRange = gridRangeFor(data, options, sheetId);
    await this.sheets.spreadsheets.values.batchUpdateByDataFilter({
      spreadsheetId: spreadsheetId || this.spreadsheetId,
      requestBody: {
        valueInputOption: options.valueInputOption || GoogleSheetCli.ValueInputOption.RAW,
        data: [
          {
            dataFilter: { gridRange },
            values: data,
          },
        ],
      },
    }, VALUE_WRITE_RETRY);
  }

  /**
   * Grow the worksheet grid so that it holds at least the requested number of rows and columns.
   * The API never grows the grid for a values.update, so a write past the last row or column
   * fails with "exceeds grid limits" unless the dimensions are appended first (#611).
   *
   * @param {sheets_v4.Schema$Sheet} sheet
   * @param {number} neededRows
   * @param {number} neededCols
   * @param {string} [spreadsheetId]
   * @returns {Promise<void>}
   * @memberof GoogleSheet
   */
  private async ensureGridSize(sheet: sheets_v4.Schema$Sheet, neededRows: number, neededCols: number, spreadsheetId?: string): Promise<void> {
    const sheetId = sheet.properties?.sheetId;
    let grid = sheet.properties?.gridProperties;

    for (let serverErrors = 0; ; serverErrors++) {
      const rows = grid?.rowCount ?? 0;
      const cols = grid?.columnCount ?? 0;
      const requests: sheets_v4.Schema$Request[] = [];
      if (neededRows > rows) requests.push({ appendDimension: { sheetId, dimension: 'ROWS', length: neededRows - rows } });
      if (neededCols > cols) requests.push({ appendDimension: { sheetId, dimension: 'COLUMNS', length: neededCols - cols } });
      if (!requests.length) return;

      try {
        await this.sheets.spreadsheets.batchUpdate({
          spreadsheetId: spreadsheetId || this.spreadsheetId,
          requestBody: { requests },
        }, GRID_SIZING_RETRY);
        return;
      } catch (error: any) {
        const delay = GRID_SIZING_SERVER_ERROR_DELAYS_MS[serverErrors];
        if (!(error?.status >= 500) || delay === undefined || sheetId === undefined || sheetId === null) throw error;
        await new Promise((resolve) => setTimeout(resolve, delay));
        const { sheets: current = [] } = await this.getSpreadsheet(spreadsheetId);
        const found = current.find((it) => it.properties?.sheetId === sheetId);
        // The write that follows goes by sheet id, so a rename during the wait is safe; only a
        // sheet that has gone away still fails.
        if (!found) throw error;
        grid = found.properties?.gridProperties;
      }
    }
  }

  /**
   * Add a worksheet with title
   *
   * @param {string} title
   * @param {string} [spreadsheetId]
   * @returns {Promise<sheets_v4.Schema$Sheet>}
   * @memberof GoogleSheet
   */
  async addWorksheet(title: string, spreadsheetId?: string): Promise<sheets_v4.Schema$Sheet | undefined> {
    // Chosen here rather than by Google, so that after a 5xx the sheet this call created can be told
    // apart from one that was there before. Google takes any unused id and refuses a used one
    // (AddSheetRequest, https://developers.google.com/workspace/sheets/api/reference/rest/v4/spreadsheets/request#addsheetrequest).
    const sheetId = randomInt(1, 2 ** 31 - 1);
    const retry = batchUpdateRetry();
    let sheet: sheets_v4.Schema$Sheet | undefined;
    try {
      const response = await this.sheets.spreadsheets.batchUpdate({
        spreadsheetId: spreadsheetId || this.spreadsheetId,
        requestBody: {
          requests: [
            {
              addSheet: {
                properties: {
                  sheetId,
                  title,
                },
              },
            },
          ],
        },
      }, retry.options);
      sheet = response.data.replies?.[0]?.addSheet;
    } catch (error: any) {
      // Any attempt answered with a 5xx may have added the sheet, whatever the last one got (a
      // refused replay, a 429, another 5xx): if a sheet with this call's id and title is there, an
      // attempt added it, which is what was asked.
      if (!(retry.replayedAfterServerError() || error?.status >= 500)) throw error;
      const current = (await this.getSpreadsheet(spreadsheetId).catch(() => undefined))?.sheets ?? [];
      sheet = current.find((it) => it.properties?.sheetId === sheetId && it.properties?.title === title);
      if (!sheet) throw error;
      warn(`worksheet "${title}" was added by an attempt that was answered with a server error`);
    }
    this.worksheetTitle = sheet?.properties?.title;
    return sheet;
  }

  /**
   * Remove a worksheet by title
   *
   * @param {string} title
   * @param {string} [spreadsheetId]
   * @returns {Promise<void>}
   * @memberof GoogleSheet
   */
  async removeWorksheet(title: string, spreadsheetId?: string): Promise<void> {
    const sheet = await this.getWorksheet(title, spreadsheetId);
    const retry = batchUpdateRetry();
    try {
      await this.sheets.spreadsheets.batchUpdate({
        spreadsheetId: spreadsheetId || this.spreadsheetId,
        requestBody: {
          requests: [
            {
              deleteSheet: {
                // `??`, not `||`: a spreadsheet's first worksheet has id 0
                sheetId: sheet.properties?.sheetId ?? -1,
              },
            },
          ],
        },
      }, retry.options);
    } catch (error: any) {
      // Any attempt answered with a 5xx may have removed the sheet, whatever the last one got: if
      // the sheet is gone, that is what was asked. Checked against the spreadsheet, not an error text.
      const sheetId = sheet.properties?.sheetId;
      if (!retry.replayedAfterServerError() || sheetId === undefined || sheetId === null) throw error;
      const { sheets: remaining = [] } = await this.getSpreadsheet(spreadsheetId);
      if (remaining.some((it) => it.properties?.sheetId === sheetId)) throw error;
      warn(`worksheet "${title}" was removed by an attempt that was answered with a server error`);
    }
    this.worksheetTitle = '';
  }

  /**
   * Rename a worksheet by title
   *
   * @param {string} title
   * @param {string} newTitle
   * @param {string} [spreadsheetId]
   * @returns {Promise<void>}
   * @memberof GoogleSheet
   */
  async renameWorksheet(title: string, newTitle: string, spreadsheetId?: string): Promise<void> {
    const worksheet = await this.getWorksheet(title, spreadsheetId);
    const sheetId = worksheet.properties?.sheetId;
    const retry = batchUpdateRetry();
    try {
      await this.sheets.spreadsheets.batchUpdate({
        spreadsheetId: spreadsheetId || this.spreadsheetId,
        requestBody: {
          requests: [
            {
              updateSheetProperties: {
                properties: {
                  sheetId: sheetId ?? -1,
                  title: newTitle,
                },
                fields: 'title',
              },
            },
          ],
        },
      }, retry.options);
    } catch (error: any) {
      // Any attempt answered with a 5xx may have renamed the sheet, whatever the last one got: if it
      // already carries the new title, that is what was asked.
      if (!retry.replayedAfterServerError() || sheetId === undefined || sheetId === null) throw error;
      const { sheets: current = [] } = await this.getSpreadsheet(spreadsheetId);
      if (current.find((it) => it.properties?.sheetId === sheetId)?.properties?.title !== newTitle) throw error;
      warn(`worksheet "${title}" was renamed by an attempt that was answered with a server error`);
    }
    this.worksheetTitle = newTitle;
  }

  /**
   * Add a spreadsheet with title
   *
   * @param {string} title
   * @returns {Promise<sheets_v4.Schema$Spreadsheet>}
   * @memberof GoogleSheet
   */
  async addSpreadsheet(title: string): Promise<sheets_v4.Schema$Spreadsheet> {
    const { data: sheet } = await this.sheets.spreadsheets.create({
      requestBody: {
        properties: {
          title,
        },
      },
    }, CREATE_RETRY);
    if (sheet.spreadsheetId) {
      this.spreadsheetId = sheet.spreadsheetId;
    }
    return sheet;
  }
}
