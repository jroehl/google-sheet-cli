import { expect } from 'chai';
import GoogleSheet from '../src/lib/google-sheet';
import { FakeSheets } from './fake-sheets';

/**
 * #611: appending to a worksheet whose grid is full used to fail with
 * "Range (xxx!A1017) exceeds grid limits. Max rows: 1016", because the target row was
 * derived from getData and then written with values.batchUpdateByDataFilter, which never grows the sheet.
 */

const SPREADSHEET_ID = 'fake-spreadsheet-id';
const SPREADSHEET_TITLE = 'Grid growth spreadsheet';
const FULL = 'Full';

const FILLED = [
  ['A1', 'B1'],
  ['A2', 'B2'],
  ['A3', 'B3'],
];

const FOUR_BY_THREE = [
  ['C1', 'D1', 'E1'],
  ['C2', 'D2', 'E2'],
  ['C3', 'D3', 'E3'],
  ['C4', 'D4', 'E4'],
];

/**
 * Run a call that is expected to reject and hand back whatever it threw
 *
 * @param {() => Promise<any>} fn
 * @returns {Promise<any>}
 */
const rejection = async (fn: () => Promise<any>): Promise<any> => {
  try {
    await fn();
  } catch (error) {
    return error;
  }
  throw new Error('expected the call to reject, but it resolved');
};

/**
 * Run a call and hand back everything the library wrote to stderr while it ran
 *
 * @param {() => Promise<any>} fn
 * @returns {Promise<string>}
 */
const stderrOf = async (fn: () => Promise<any>): Promise<string> => {
  const original = process.stderr.write;
  let captured = '';
  (process.stderr as any).write = (chunk: any): boolean => {
    captured += String(chunk);
    return true;
  };
  try {
    await fn();
  } finally {
    (process.stderr as any).write = original;
  }
  return captured;
};

describe('grid growth (#611)', () => {
  const fake = new FakeSheets();
  let gsheet: GoogleSheet;

  before(() => fake.install());
  after(() => fake.uninstall());

  beforeEach(async () => {
    fake.reset();
    // a worksheet whose grid is exactly as big as its data, the shape that used to fail
    fake.addSpreadsheet(SPREADSHEET_ID, SPREADSHEET_TITLE, [{ title: FULL, rowCount: 3, columnCount: 2 }]);
    gsheet = new GoogleSheet(SPREADSHEET_ID);
    await gsheet.authorize(fake.credentials);
    await gsheet.updateData(FILLED, { worksheetTitle: FULL, minCol: 1, minRow: 1 });
  });

  it('appends past the end of a full grid', async () => {
    await gsheet.appendData(FOUR_BY_THREE, { worksheetTitle: FULL, minCol: 1 });

    const sheet = fake.worksheet(SPREADSHEET_ID, FULL);
    expect(sheet.rowCount).to.be.at.least(7);
    expect(sheet.columnCount).to.be.at.least(3);

    const data = await gsheet.getData({ worksheetTitle: FULL, minCol: 1, minRow: 1 });
    expect(data.rawData).to.eql([
      ['A1', 'B1', ''],
      ['A2', 'B2', ''],
      ['A3', 'B3', ''],
      ['C1', 'D1', 'E1'],
      ['C2', 'D2', 'E2'],
      ['C3', 'D3', 'E3'],
      ['C4', 'D4', 'E4'],
    ]);
  });

  it('updates through a range that reaches past the grid', async () => {
    await gsheet.updateData(
      [
        ['X5', 'Y5', 'Z5'],
        ['X6', 'Y6', 'Z6'],
      ],
      { worksheetTitle: FULL, range: `'${FULL}'!A5:C6` }
    );

    const sheet = fake.worksheet(SPREADSHEET_ID, FULL);
    expect(sheet.rowCount).to.be.at.least(6);
    expect(sheet.columnCount).to.be.at.least(3);

    const data = await gsheet.getData({ worksheetTitle: FULL, minCol: 1, minRow: 1 });
    expect(data.rawData).to.eql([
      ['A1', 'B1', ''],
      ['A2', 'B2', ''],
      ['A3', 'B3', ''],
      ['', '', ''],
      ['X5', 'Y5', 'Z5'],
      ['X6', 'Y6', 'Z6'],
    ]);
  });

  it('still fails to append through a range that reaches past the grid', async () => {
    // KNOWN LIMITATION, written up in test-docs/revive-v3.md. appendData reads before it
    // writes, and the read carries the caller's range unchanged, so the API refuses it before
    // any of this task's grid growth gets a chance to run. Growing the grid fixes appendData
    // with minCol and minRow, which is what #611 reported; it does not fix appendData with a
    // range that already points outside the grid.
    const error = await rejection(() => gsheet.appendData(FOUR_BY_THREE, { worksheetTitle: FULL, range: `'${FULL}'!A1:C8` }));
    expect(error.message).to.equal(`Range (${FULL}!C8) exceeds grid limits. Max rows: 3, max columns: 2`);

    const sheet = fake.worksheet(SPREADSHEET_ID, FULL);
    expect(sheet.rowCount).to.equal(3);
    expect(sheet.columnCount).to.equal(2);
    expect(fake.cell(SPREADSHEET_ID, FULL, 'A1')).to.equal('A1');
  });

  it('updates through a range that reaches past the grid, because updateData never reads', async () => {
    await gsheet.updateData([['P', 'Q', 'R']], { worksheetTitle: FULL, range: `'${FULL}'!A8:C8` });
    expect(fake.worksheet(SPREADSHEET_ID, FULL).rowCount).to.be.at.least(8);
    expect(fake.cell(SPREADSHEET_ID, FULL, 'A8')).to.equal('P');
    expect(fake.cell(SPREADSHEET_ID, FULL, 'C8')).to.equal('R');
  });

  it('grows the grid without moving unrelated data', async () => {
    fake.reset();
    fake.addSpreadsheet(SPREADSHEET_ID, SPREADSHEET_TITLE, [{ title: FULL, rowCount: 12, columnCount: 8 }]);
    fake.setCells(SPREADSHEET_ID, FULL, 'E10', [['sentinel']]);
    await gsheet.updateData(FILLED, { worksheetTitle: FULL, minCol: 1, minRow: 1 });

    // the sentinel is the last row that holds data, so the append starts under it at row 11
    await gsheet.appendData(FOUR_BY_THREE, { worksheetTitle: FULL, minCol: 1 });
    expect(fake.worksheet(SPREADSHEET_ID, FULL).rowCount).to.be.at.least(14);
    expect(fake.cell(SPREADSHEET_ID, FULL, 'A11')).to.equal('C1');
    expect(fake.cell(SPREADSHEET_ID, FULL, 'C14')).to.equal('E4');
    expect(fake.cell(SPREADSHEET_ID, FULL, 'E10')).to.equal('sentinel');

    await gsheet.updateData([['X20', 'Y20', 'Z20']], { worksheetTitle: FULL, range: `'${FULL}'!A20:C20` });
    const sheet = fake.worksheet(SPREADSHEET_ID, FULL);
    expect(sheet.rowCount).to.be.at.least(20);
    expect(fake.cell(SPREADSHEET_ID, FULL, 'A20')).to.equal('X20');
    expect(fake.cell(SPREADSHEET_ID, FULL, 'E10')).to.equal('sentinel');
    expect(fake.cell(SPREADSHEET_ID, FULL, 'A1')).to.equal('A1');
    expect(fake.cell(SPREADSHEET_ID, FULL, 'A11')).to.equal('C1');
  });

  it('grows the grid in a single batchUpdate', async () => {
    fake.requests.length = 0;
    await gsheet.appendData(FOUR_BY_THREE, { worksheetTitle: FULL, minCol: 1 });
    const batches = fake.requests.filter((request) => request.url.endsWith(':batchUpdate'));
    expect(batches.length).to.equal(1);
    expect(batches[0].body.requests.map((request: any) => request.appendDimension.dimension)).to.eql(['ROWS', 'COLUMNS']);
  });

  it('does not touch the grid when the data already fits', async () => {
    fake.requests.length = 0;
    await gsheet.updateData([['a', 'b']], { worksheetTitle: FULL, minCol: 1, minRow: 1 });
    expect(fake.requests.filter((request) => request.url.endsWith(':batchUpdate'))).to.eql([]);
  });

  it('rejects data that does not fit a bounded range', async () => {
    const error = await rejection(() =>
      gsheet.updateData(
        [
          [1, 2, 3],
          [4, 5, 6],
          [7, 8, 9],
        ],
        { worksheetTitle: FULL, range: `'${FULL}'!A1:B2` }
      )
    );
    expect(error.message).to.equal(`data (3x3) does not fit range '${FULL}'!A1:B2`);
  });

  it('warns, then writes to the range worksheet, when it contradicts worksheetTitle', async () => {
    // 2.2.0 wrote to the range's sheet and said nothing. 2.3.0 says which one wins and writes
    // to the same place. 3.0.0 keeps it a warning rather than a refusal (test-docs/revive-v3.md).
    await gsheet.addWorksheet('Other');
    const said = await stderrOf(() => gsheet.updateData([['a']], { worksheetTitle: FULL, range: `'Other'!A1` }));
    expect(said).to.contain(`range "'Other'!A1" targets worksheet "Other" but worksheetTitle is "${FULL}"; writing to "Other", as 2.2.x did`);
    expect(fake.cell(SPREADSHEET_ID, 'Other', 'A1')).to.equal('a');
    expect(fake.cell(SPREADSHEET_ID, FULL, 'A1')).to.equal('A1');
  });

  it('does nothing, successfully, when there are no rows to write', async () => {
    // a job that writes "whatever arrived today" and finds nothing succeeded on every quiet day
    // before 2.3.0, so an empty array stays a success - it just no longer costs a request
    fake.requests.length = 0;
    const result = await gsheet.updateData([], { worksheetTitle: FULL, minCol: 1, minRow: 1 });
    expect(result).to.equal(undefined);
    expect(fake.requests).to.eql([]);
    expect(fake.cell(SPREADSHEET_ID, FULL, 'A1')).to.equal('A1');
  });

  it('still rejects data that is not a nested array', async () => {
    const error = await rejection(() => gsheet.updateData(<any>['a'], { worksheetTitle: FULL, minCol: 1, minRow: 1 }));
    expect(error).to.be.an.instanceOf(Error);
    expect(error.message).to.equal('Check "data" property - has to be supplied as nested array ([["1", "2"], ["3", "4"]])');
  });

  it('keeps ragged rows ragged and sizes the grid from the longest one', async () => {
    await gsheet.updateData([['a'], ['b', 'c', 'd', 'e'], ['f', 'g']], { worksheetTitle: FULL, minCol: 1, minRow: 4 });
    const sheet = fake.worksheet(SPREADSHEET_ID, FULL);
    expect(sheet.rowCount).to.be.at.least(6);
    expect(sheet.columnCount).to.be.at.least(4);
    expect(fake.cell(SPREADSHEET_ID, FULL, 'A4')).to.equal('a');
    expect(fake.cell(SPREADSHEET_ID, FULL, 'B4')).to.equal('');
    expect(fake.cell(SPREADSHEET_ID, FULL, 'D5')).to.equal('e');
    expect(fake.cell(SPREADSHEET_ID, FULL, 'C6')).to.equal('');
  });

  it('rejects a row-zero A1 range instead of writing to row one', async () => {
    const error = await rejection(() => gsheet.updateData([['x']], { worksheetTitle: FULL, range: `'${FULL}'!A0` }));
    expect(error).to.be.an.instanceOf(Error);
    expect(error.message).to.equal(`Invalid range "'${FULL}'!A0"`);
    expect(fake.cell(SPREADSHEET_ID, FULL, 'A1')).to.equal('A1');
  });

  it('writes a sheet-less range to the first visible worksheet by tab index', async () => {
    const id = 'visible-sheet-spreadsheet';
    fake.addSpreadsheet(id, 'Visible test', [
      { title: 'Hidden', hidden: true },
      { title: 'Visible' },
    ]);
    const visibleSheet = new GoogleSheet(id, 'Visible');
    await visibleSheet.authorize(fake.credentials);
    await visibleSheet.updateData([['landed']], { worksheetTitle: 'Visible', range: 'A1' });
    expect(fake.cell(id, 'Visible', 'A1')).to.equal('landed');
    expect(fake.cell(id, 'Hidden', 'A1')).to.equal('');
  });

  it('resolves a bare named range before parsing it as A1 coordinates', async () => {
    const id = 'named-range-spreadsheet';
    const spreadsheet = fake.addSpreadsheet(id, 'Named range test', [{ title: 'Main' }, { title: 'Tab' }]);
    const tab = spreadsheet.sheets.find((sheet) => sheet.title === 'Tab')!;
    spreadsheet.namedRanges = [
      {
        namedRangeId: 'named-range-1',
        name: 'ZZ',
        range: { sheetId: tab.sheetId, startRowIndex: 4, endRowIndex: 5, startColumnIndex: 3, endColumnIndex: 4 },
      },
    ];
    const namedSheet = new GoogleSheet(id, 'Main');
    await namedSheet.authorize(fake.credentials);
    await namedSheet.updateData([['named']], { worksheetTitle: 'Main', range: 'ZZ' });
    expect(fake.cell(id, 'Tab', 'D5')).to.equal('named');
    expect(fake.cell(id, 'Main', 'ZZ1')).to.equal('');
  });
  it('matches named-range names case-insensitively before parsing them as coordinates', async () => {
    const id = 'named-range-case-spreadsheet';
    const spreadsheet = fake.addSpreadsheet(id, 'Named range case', [{ title: 'Main' }, { title: 'Tab' }]);
    const tab = spreadsheet.sheets.find((sheet) => sheet.title === 'Tab')!;
    spreadsheet.namedRanges = [
      {
        namedRangeId: 'named-range-case',
        name: 'zz',
        range: { sheetId: tab.sheetId, startRowIndex: 4, endRowIndex: 5, startColumnIndex: 3, endColumnIndex: 4 },
      },
    ];
    const namedSheet = new GoogleSheet(id, 'Main');
    await namedSheet.authorize(fake.credentials);
    await namedSheet.updateData([['named']], { worksheetTitle: 'Main', range: 'ZZ' });
    expect(fake.cell(id, 'Tab', 'D5')).to.equal('named');
    expect(fake.cell(id, 'Main', 'ZZ1')).to.equal('');
  });

  it('resolves a bare worksheet title as a whole-sheet write before A1 coordinates', async () => {
    const id = 'bare-worksheet-title-spreadsheet';
    fake.addSpreadsheet(id, 'Bare worksheet title', [
      { title: 'Main', rowCount: 3, columnCount: 2 },
      { title: 'FOO', rowCount: 1, columnCount: 1 },
    ]);
    const sheet = new GoogleSheet(id, 'Main');
    await sheet.authorize(fake.credentials);
    const said = await stderrOf(() =>
      sheet.updateData(
        [
          ['x', 'y'],
          ['z', 'w'],
        ],
        { worksheetTitle: 'Main', range: 'FOO' }
      )
    );
    expect(said).to.contain('range "FOO" targets worksheet "FOO" but worksheetTitle is "Main"; writing to "FOO", as 2.2.x did');
    expect(fake.cell(id, 'FOO', 'A1')).to.equal('x');
    expect(fake.cell(id, 'FOO', 'B2')).to.equal('w');
    expect(fake.worksheet(id, 'FOO').rowCount).to.be.at.least(2);
    expect(fake.worksheet(id, 'FOO').columnCount).to.be.at.least(2);
    // Main was neither written to nor grown for column FOO (4461).
    expect(fake.cell(id, 'Main', 'A1')).to.equal('');
    expect(fake.worksheet(id, 'Main').columnCount).to.equal(2);
  });

  it('keeps a cell-shaped reference on the target worksheet when a tab has that name', async () => {
    const id = 'cell-shaped-tab-spreadsheet';
    fake.addSpreadsheet(id, 'Cell-shaped tab name', [
      { title: 'Main', rowCount: 3, columnCount: 3 },
      { title: 'B2', rowCount: 3, columnCount: 3 },
    ]);
    const sheet = new GoogleSheet(id, 'Main');
    await sheet.authorize(fake.credentials);
    await sheet.updateData([['x']], { worksheetTitle: 'Main', range: 'B2' });
    expect(fake.cell(id, 'Main', 'B2')).to.equal('x');
    expect(fake.cell(id, 'B2', 'A1')).to.equal('');
    await sheet.updateData([['quoted']], { worksheetTitle: 'Main', range: "'B2'!A1" });
    expect(fake.cell(id, 'B2', 'A1')).to.equal('quoted');
  });

  it('matches a bare worksheet title case-insensitively and keeps named ranges first', async () => {
    const id = 'bare-worksheet-case-spreadsheet';
    const spreadsheet = fake.addSpreadsheet(id, 'Bare worksheet case', [
      { title: 'Main', rowCount: 3, columnCount: 2 },
      { title: 'FOO', rowCount: 3, columnCount: 2 },
      { title: 'Bar', rowCount: 3, columnCount: 2 },
    ]);
    const foo = spreadsheet.sheets.find((item) => item.title === 'FOO')!;
    const bar = spreadsheet.sheets.find((item) => item.title === 'Bar')!;
    spreadsheet.namedRanges = [
      {
        namedRangeId: 'named-range-over-sheet',
        name: 'FOO',
        range: { sheetId: bar.sheetId, startRowIndex: 4, endRowIndex: 5, startColumnIndex: 3, endColumnIndex: 4 },
      },
    ];
    const sheet = new GoogleSheet(id, 'Main');
    await sheet.authorize(fake.credentials);
    // The named range wins over the worksheet of the same name.
    await sheet.updateData([['named']], { worksheetTitle: 'Main', range: 'FOO' });
    expect(fake.cell(id, 'Bar', 'D5')).to.equal('named');
    expect(fake.cell(id, 'FOO', 'A1')).to.equal('');
    // Once the named range is gone, the same bare range resolves to the worksheet itself.
    spreadsheet.namedRanges = [];
    await sheet.updateData([['whole']], { worksheetTitle: 'Bar', range: 'foo' });
    expect(fake.cell(id, 'FOO', 'A1')).to.equal('whole');
    expect(fake.cell(id, 'Bar', 'A1')).to.equal('');
    expect(foo.sheetId).to.be.a('number');
  });

  it('rejects surplus A1 range segments before converting to a grid range', async () => {
    const error = await rejection(() =>
      gsheet.updateData([['x']], { worksheetTitle: FULL, range: `'${FULL}'!A1:B2:C3` })
    );
    expect(error).to.be.an.instanceOf(Error);
    expect(error.message).to.equal(`Invalid range "'${FULL}'!A1:B2:C3"`);
    expect(fake.cell(SPREADSHEET_ID, FULL, 'A1')).to.equal('A1');
  });

  it('rejects a dangling absolute marker instead of writing to A1', async () => {
    const id = 'dangling-absolute-spreadsheet';
    fake.addSpreadsheet(id, 'Dangling absolute marker', [{ title: 'Tab' }]);
    const sheet = new GoogleSheet(id, 'Tab');
    await sheet.authorize(fake.credentials);
    const error = await rejection(() => sheet.updateData([['x']], { worksheetTitle: 'Tab', range: 'A$' }));
    expect(error).to.be.an.instanceOf(Error);
    expect(error.message).to.equal('Invalid range "A$"');
    expect(fake.cell(id, 'Tab', 'A1')).to.equal('');
  });

  it('resolves unquoted range titles case-insensitively while preserving the remembered default', async () => {
    const id = 'range-title-case-spreadsheet';
    fake.addSpreadsheet(id, 'Range title case', [{ title: 'Main' }, { title: 'Tab' }]);
    const sheet = new GoogleSheet(id, 'Main');
    await sheet.authorize(fake.credentials);
    await sheet.getWorksheet('Main');
    await sheet.updateData([['written']], { range: 'tab!A1' });
    expect(fake.cell(id, 'Tab', 'A1')).to.equal('written');
    expect(fake.cell(id, 'Main', 'A1')).to.equal('');
    await sheet.updateData([['remembered']], { minRow: 2, minCol: 1 });
    expect(fake.cell(id, 'Main', 'A2')).to.equal('remembered');
    expect(fake.cell(id, 'Tab', 'A2')).to.equal('');
  });

  it('rejects named-range writes that exceed the named range endpoints', async () => {
    const id = 'named-range-bounds-spreadsheet';
    const spreadsheet = fake.addSpreadsheet(id, 'Named range bounds', [{ title: 'Tab' }]);
    const tab = spreadsheet.sheets.find((sheet) => sheet.title === 'Tab')!;
    spreadsheet.namedRanges = [
      {
        namedRangeId: 'named-range-bounds',
        name: 'ZZ',
        // D5:D6
        range: { sheetId: tab.sheetId, startRowIndex: 4, endRowIndex: 6, startColumnIndex: 3, endColumnIndex: 4 },
      },
    ];
    const bounded = new GoogleSheet(id, 'Tab');
    await bounded.authorize(fake.credentials);
    const error = await rejection(() =>
      bounded.updateData([['r1'], ['r2'], ['r3']], { worksheetTitle: 'Tab', range: 'ZZ' })
    );
    expect(error.message).to.equal('data (3x1) does not fit range ZZ');
    expect(fake.cell(id, 'Tab', 'D7')).to.equal('');

    await bounded.updateData([['r1'], ['r2']], { worksheetTitle: 'Tab', range: 'ZZ' });
    expect(fake.cell(id, 'Tab', 'D5')).to.equal('r1');
    expect(fake.cell(id, 'Tab', 'D6')).to.equal('r2');
  });

  it('remembers an explicit worksheet title after a named-range write', async () => {
    const id = 'named-range-title-spreadsheet';
    const spreadsheet = fake.addSpreadsheet(id, 'Named range title', [{ title: 'Main' }, { title: 'Tab' }]);
    const tab = spreadsheet.sheets.find((sheet) => sheet.title === 'Tab')!;
    spreadsheet.namedRanges = [
      {
        namedRangeId: 'named-range-title',
        name: 'ZZ',
        range: { sheetId: tab.sheetId, startRowIndex: 4, endRowIndex: 5, startColumnIndex: 3, endColumnIndex: 4 },
      },
    ];
    const namedSheet = new GoogleSheet(id, 'Tab');
    await namedSheet.authorize(fake.credentials);
    await namedSheet.getWorksheet('Main');
    await namedSheet.updateData([['named']], { worksheetTitle: 'Tab', range: 'ZZ' });
    expect(fake.cell(id, 'Tab', 'D5')).to.equal('named');

    await namedSheet.updateData([['after']], { minRow: 2, minCol: 1 });
    expect(fake.cell(id, 'Tab', 'A2')).to.equal('after');
    expect(fake.cell(id, 'Main', 'A2')).to.equal('');
  });

  it('rejects an empty A1 reference instead of writing to A1', async () => {
    const error = await rejection(() => gsheet.updateData([['x']], { worksheetTitle: FULL, range: '!' }));
    expect(error).to.be.an.instanceOf(Error);
    expect(error.message).to.equal('Invalid range "!"');
    expect(fake.cell(SPREADSHEET_ID, FULL, 'A1')).to.equal('A1');
  });

  it('uses one metadata read for a sheet-less range write', async () => {
    const id = 'sheetless-metadata-spreadsheet';
    fake.addSpreadsheet(id, 'Sheetless test', [
      { title: 'Hidden', hidden: true },
      { title: 'Visible' },
    ]);
    const sheet = new GoogleSheet(id, 'Visible');
    await sheet.authorize(fake.credentials);
    fake.requests.length = 0;
    await sheet.updateData([['landed']], { worksheetTitle: 'Visible', range: 'A1:B2' });
    expect(fake.cell(id, 'Visible', 'A1')).to.equal('landed');
    expect(fake.cell(id, 'Hidden', 'A1')).to.equal('');
    const metadataReads = fake.requests.filter(
      (request) => request.method === 'GET' && /\/v4\/spreadsheets\/[^/]+$/.test(request.url)
    );
    expect(metadataReads).to.have.length(1);
  });

  it('returns from an empty write with a known title before reading spreadsheet metadata', async () => {
    fake.requests.length = 0;
    const said = await stderrOf(() => gsheet.updateData([], { worksheetTitle: FULL, range: 'A1' }));
    expect(said).to.contain('no rows to write');
    expect(fake.requests).to.eql([]);
  });
});
