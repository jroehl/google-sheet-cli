import { expect } from 'chai';
import GoogleSheet from '../src/lib/google-sheet';
import { FakeSheets } from './fake-sheets';

/**
 * #467. googleapis-common sets `retry: true` on every request, but gaxios only replays GET, HEAD,
 * PUT, OPTIONS and DELETE, so a single 503 on a `spreadsheets.batchUpdate` POST failed the run:
 * "The service is currently unavailable. at GoogleSheet.addWorksheet". These cases pin that every
 * write going through `batchUpdate` survives a transient 429 or 5xx, that it still gives up, and
 * that it is not replayed on anything else.
 *
 * Each failure is aimed at the POST itself. renameWorksheet, removeWorksheet and the grid sizing
 * all look the worksheet up with a GET first, which gaxios already retried; a failure that landed
 * there would let these cases pass without the fix.
 */

const SPREADSHEET_ID = 'fake-spreadsheet-id';
const SHEET = 'Data';
const BATCH_UPDATE = /:batchUpdate$/;
const CREATE = /^\/v4\/spreadsheets$/;

interface Attempt {
  delays: number[];
  error?: any;
  value?: any;
}

/**
 * Run a call with every `setTimeout` collapsed to no wait, and report the waits it asked for.
 * The same harness as test/quota-retry.test.ts: a successful request through `FakeSheets` sets no
 * timer, so the delays recorded are the backoff and nothing else.
 *
 * @param {() => Promise<any>} fn
 * @returns {Promise<Attempt>}
 */
const run = async (fn: () => Promise<any>): Promise<Attempt> => {
  const delays: number[] = [];
  const realSetTimeout = global.setTimeout;
  const realWrite = process.stderr.write;
  const collapsed: any = (handler: any, ms?: number, ...args: any[]) => {
    delays.push(ms ?? 0);
    return (realSetTimeout as any)(handler, 0, ...args);
  };
  Object.assign(collapsed, realSetTimeout);
  (global as any).setTimeout = collapsed;
  // the quota backoff announces itself on stderr; keep the test output clean
  (process.stderr as any).write = (): boolean => true;
  try {
    return { delays, value: await fn() };
  } catch (error) {
    return { delays, error };
  } finally {
    (global as any).setTimeout = realSetTimeout;
    (process.stderr as any).write = realWrite;
  }
};

describe('write retries (#467)', () => {
  const fake = new FakeSheets();
  let gsheet: GoogleSheet;

  /** method and kind of every request that reached the Sheets API, tokens excluded */
  const attempts = (): string[] =>
    fake.requests
      .filter((it) => it.url.includes('/v4/spreadsheets'))
      .map((it) => `${it.method} ${it.url.includes('/values:batchUpdateByDataFilter') ? 'values' : /:batchUpdate(?:\?|$)/.test(it.url) ? 'batchUpdate' : it.method === 'POST' ? 'create' : 'call'}`);
  const sheetTitles = (): string[] => [...(fake.spreadsheets.get(SPREADSHEET_ID)?.sheets ?? [])].map((it) => it.title);

  before(() => fake.install());
  after(() => fake.uninstall());

  beforeEach(async () => {
    fake.reset();
    fake.addSpreadsheet(SPREADSHEET_ID, 'Retry spreadsheet', [{ title: SHEET, rowCount: 10, columnCount: 5 }]);
    gsheet = new GoogleSheet(SPREADSHEET_ID);
    await gsheet.authorize(fake.credentials);
  });

  it('replays a values write when batchUpdateByDataFilter gets a 503', async () => {
    fake.failRequests(1, { path: /\/values:batchUpdateByDataFilter$/, status: 503 });

    const { error, delays } = await run(() => gsheet.updateData([['kept']], { worksheetTitle: SHEET, minRow: 1, minCol: 1 }));

    expect(error, error?.message).to.equal(undefined);
    expect(fake.cell(SPREADSHEET_ID, SHEET, 'A1')).to.equal('kept');
    expect(attempts()).to.deep.equal(['GET call', 'POST values', 'POST values']);
    expect(delays).to.deep.equal([1000]);
  });

  it('replays a values write that got no response, since replacing the same cells is idempotent', async () => {
    fake.failRequests(1, { path: /\/values:batchUpdateByDataFilter$/, status: 0 });

    const { error, delays } = await run(() => gsheet.updateData([['kept']], { worksheetTitle: SHEET, minRow: 1, minCol: 1 }));

    expect(error, error?.message).to.equal(undefined);
    expect(fake.cell(SPREADSHEET_ID, SHEET, 'A1')).to.equal('kept');
    expect(attempts()).to.deep.equal(['GET call', 'POST values', 'POST values']);
    expect(delays).to.deep.equal([1000]);
  });

  it('replays a values write answered with 408, like the PUT it replaced', async () => {
    fake.failRequests(1, { path: /\/values:batchUpdateByDataFilter$/, status: 408 });

    const { error, delays } = await run(() => gsheet.updateData([['kept']], { worksheetTitle: SHEET, minRow: 1, minCol: 1 }));

    expect(error, error?.message).to.equal(undefined);
    expect(fake.cell(SPREADSHEET_ID, SHEET, 'A1')).to.equal('kept');
    expect(attempts()).to.deep.equal(['GET call', 'POST values', 'POST values']);
    expect(delays).to.deep.equal([1000]);
  });

  it('adds a worksheet when the first batchUpdate gets a 503, the failure from the release run', async () => {
    fake.failRequests(1, { path: BATCH_UPDATE, status: 503 });

    const { error, value, delays } = await run(() => gsheet.addWorksheet('Added'));

    expect(error, error?.message).to.equal(undefined);
    expect(value.properties.title).to.equal('Added');
    expect(sheetTitles()).to.deep.equal([SHEET, 'Added']);
    expect(attempts()).to.deep.equal(['POST batchUpdate', 'POST batchUpdate']);
    // a 5xx waits on the write schedule; only a 429 gets the quota one
    expect(delays).to.deep.equal([1000]);
  });

  it('renames a worksheet when its batchUpdate gets a 500', async () => {
    fake.failRequests(1, { path: BATCH_UPDATE, status: 500 });

    const { error } = await run(() => gsheet.renameWorksheet(SHEET, 'Renamed'));

    expect(error, error?.message).to.equal(undefined);
    expect(sheetTitles()).to.deep.equal(['Renamed']);
    expect(attempts()).to.deep.equal(['GET call', 'POST batchUpdate', 'POST batchUpdate']);
  });

  it('removes a worksheet when its batchUpdate gets a 503', async () => {
    fake.addSpreadsheet(SPREADSHEET_ID, 'Retry spreadsheet', [{ title: SHEET }, { title: 'Doomed' }]);
    fake.failRequests(1, { path: BATCH_UPDATE, status: 503 });

    const { error } = await run(() => gsheet.removeWorksheet('Doomed'));

    expect(error, error?.message).to.equal(undefined);
    expect(sheetTitles()).to.deep.equal([SHEET]);
    expect(attempts()).to.deep.equal(['GET call', 'POST batchUpdate', 'POST batchUpdate']);
  });

  it('grows the grid and writes when the sizing batchUpdate gets a 503', async () => {
    fake.failRequests(1, { path: BATCH_UPDATE, status: 503 });

    const { error } = await run(() => gsheet.updateData([['past the grid']], { worksheetTitle: SHEET, minRow: 12, minCol: 1 }));

    expect(error, error?.message).to.equal(undefined);
    expect(fake.cell(SPREADSHEET_ID, SHEET, 'A12')).to.equal('past the grid');
    // the grid is read back before the sizing is sent again
    expect(attempts()).to.deep.equal(['GET call', 'POST batchUpdate', 'GET call', 'POST batchUpdate', 'POST values']);
    expect(fake.worksheet(SPREADSHEET_ID, SHEET).rowCount).to.equal(12);
  });

  it('replays a grid sizing refused with a 429 on the quota schedule, without reading the grid back', async () => {
    fake.failRequests(1, { path: BATCH_UPDATE, status: 429 });

    const { error, delays } = await run(() => gsheet.updateData([['past the grid']], { worksheetTitle: SHEET, minRow: 12, minCol: 1 }));

    expect(error, error?.message).to.equal(undefined);
    expect(fake.cell(SPREADSHEET_ID, SHEET, 'A12')).to.equal('past the grid');
    expect(attempts()).to.deep.equal(['GET call', 'POST batchUpdate', 'POST batchUpdate', 'POST values']);
    expect(delays).to.deep.equal([3000]);
  });

  it('gives up a grid sizing after three 503s, with the same waits as any other batch', async () => {
    fake.failRequests(Infinity, { path: BATCH_UPDATE, status: 503 });

    const { error, delays } = await run(() => gsheet.updateData([['past the grid']], { worksheetTitle: SHEET, minRow: 12, minCol: 1 }));

    expect(error).to.be.instanceOf(Error);
    expect(error.status).to.equal(503);
    expect(attempts().filter((it) => it === 'POST batchUpdate')).to.have.length(4);
    expect(attempts()).to.not.include('POST values');
    expect(delays).to.deep.equal([1000, 2000, 12000]);
  });

  it('waits out a 429 on a batchUpdate with the quota schedule', async () => {
    fake.failRequests(1, { path: BATCH_UPDATE, status: 429 });

    const { error, delays } = await run(() => gsheet.addWorksheet('Added'));

    expect(error, error?.message).to.equal(undefined);
    expect(sheetTitles()).to.deep.equal([SHEET, 'Added']);
    expect(delays).to.deep.equal([3000]);
  });

  it('gives up after three retries of a 503 and fails with the message google sent', async () => {
    fake.failRequests(Infinity, { path: BATCH_UPDATE, status: 503 });

    const { error, delays } = await run(() => gsheet.addWorksheet('Added'));

    expect(error).to.be.instanceOf(Error);
    expect(error.message).to.contain('The service is currently unavailable.');
    expect(error.status).to.equal(503);
    // the read afterwards checks whether one of the 503s still added the sheet
    expect(attempts()).to.deep.equal([...Array(4).fill('POST batchUpdate'), 'GET call']);
    expect(sheetTitles()).to.deep.equal([SHEET]);
    // 15s in all: a backend hiccup of a few seconds is outlasted, gaxios' default 2.1s was not
    expect(delays).to.deep.equal([1000, 2000, 12000]);
  });

  it('does not replay a batchUpdate the api refused as invalid', async () => {
    const { error } = await run(() => gsheet.addWorksheet(SHEET));

    expect(error).to.be.instanceOf(Error);
    expect(error.message).to.contain('already exists');
    expect(attempts()).to.deep.equal(['POST batchUpdate']);
  });

  it('adds the worksheet when google applied the add before its 503 and refused the replay', async () => {
    // The sheet was added, the client never heard, and the replay is refused because the sheet is
    // there. The id this call chose tells that sheet apart from one that existed before.
    fake.failRequests(1, { path: BATCH_UPDATE, status: 503, apply: true });

    const { error, value } = await run(() => gsheet.addWorksheet('Added'));

    expect(error, error?.message).to.equal(undefined);
    expect(value.properties.title).to.equal('Added');
    expect((gsheet as any).worksheetTitle).to.equal('Added');
    expect(sheetTitles()).to.deep.equal([SHEET, 'Added']);
    expect(attempts()).to.deep.equal(['POST batchUpdate', 'POST batchUpdate', 'GET call']);
  });

  it('still fails an add refused after a 503 when the sheet was not added', async () => {
    fake.failRequests(1, { path: BATCH_UPDATE, status: 503 });
    fake.failRequests(1, { path: BATCH_UPDATE, status: 400 });

    const { error } = await run(() => gsheet.addWorksheet('Added'));

    expect(error).to.be.instanceOf(Error);
    expect(error.status).to.equal(400);
    expect(sheetTitles()).to.deep.equal([SHEET]);
  });

  it('adds the worksheet when the last attempt went through but was still answered 503', async () => {
    fake.failRequests(3, { path: BATCH_UPDATE, status: 503 });
    fake.failRequests(1, { path: BATCH_UPDATE, status: 503, apply: true });

    const { error, value } = await run(() => gsheet.addWorksheet('Added'));

    expect(error, error?.message).to.equal(undefined);
    expect(value.properties.title).to.equal('Added');
    expect(sheetTitles()).to.deep.equal([SHEET, 'Added']);
  });

  it('adds the worksheet when google applied the add before a 503 and the replays ran out on 429s', async () => {
    fake.failRequests(1, { path: BATCH_UPDATE, status: 503, apply: true });
    fake.failRequests(3, { path: BATCH_UPDATE, status: 429 });

    const { error, value } = await run(() => gsheet.addWorksheet('Added'));

    expect(error, error?.message).to.equal(undefined);
    expect(value.properties.title).to.equal('Added');
    expect(sheetTitles()).to.deep.equal([SHEET, 'Added']);
  });

  it('keeps the 429 when the replays after a 503 ran out on quota and the sheet is not there', async () => {
    fake.failRequests(1, { path: BATCH_UPDATE, status: 503 });
    fake.failRequests(3, { path: BATCH_UPDATE, status: 429 });

    const { error } = await run(() => gsheet.addWorksheet('Added'));

    expect(error.status).to.equal(429);
    expect(sheetTitles()).to.deep.equal([SHEET]);
  });

  it('removes the worksheet when google applied the remove before a 503 and the replays ran out on 429s', async () => {
    fake.addSpreadsheet(SPREADSHEET_ID, 'Retry spreadsheet', [{ title: SHEET }, { title: 'Doomed' }]);
    fake.failRequests(1, { path: BATCH_UPDATE, status: 503, apply: true });
    fake.failRequests(3, { path: BATCH_UPDATE, status: 429 });

    const { error } = await run(() => gsheet.removeWorksheet('Doomed'));

    expect(error, error?.message).to.equal(undefined);
    expect(sheetTitles()).to.deep.equal([SHEET]);
  });

  it('renames the worksheet when google applied the rename before a 503 and the replays ran out on 429s', async () => {
    fake.failRequests(1, { path: BATCH_UPDATE, status: 503, apply: true });
    fake.failRequests(3, { path: BATCH_UPDATE, status: 429 });

    const { error } = await run(() => gsheet.renameWorksheet(SHEET, 'Renamed'));

    expect(error, error?.message).to.equal(undefined);
    expect(sheetTitles()).to.deep.equal(['Renamed']);
  });

  it('keeps the 429 on a remove whose replays ran out on quota while the sheet is still there', async () => {
    fake.addSpreadsheet(SPREADSHEET_ID, 'Retry spreadsheet', [{ title: SHEET }, { title: 'Kept' }]);
    fake.failRequests(1, { path: BATCH_UPDATE, status: 503 });
    fake.failRequests(3, { path: BATCH_UPDATE, status: 429 });

    const { error } = await run(() => gsheet.removeWorksheet('Kept'));

    expect(error.status).to.equal(429);
    expect(sheetTitles()).to.deep.equal([SHEET, 'Kept']);
  });

  it('keeps the 503 when every attempt failed and the sheet is not there', async () => {
    fake.failRequests(Infinity, { path: BATCH_UPDATE, status: 503 });

    const { error } = await run(() => gsheet.addWorksheet('Added'));

    expect(error.status).to.equal(503);
    expect(attempts()).to.deep.equal([...Array(4).fill('POST batchUpdate'), 'GET call']);
  });

  it('sends its own sheet id with the add', async () => {
    const { value } = await run(() => gsheet.addWorksheet('Added'));

    const sent = fake.requests.filter((it) => it.url.endsWith(':batchUpdate'))[0].body;
    const id = sent.requests[0].addSheet.properties.sheetId;
    expect(id).to.be.a('number').and.to.be.greaterThan(0);
    expect(value.properties.sheetId).to.equal(id);
  });

  it('renames when google applied the rename before its 500 and refused the replay', async () => {
    fake.failRequests(1, { path: BATCH_UPDATE, status: 500, apply: true });
    fake.failRequests(1, { path: BATCH_UPDATE, status: 400 });

    const { error } = await run(() => gsheet.renameWorksheet(SHEET, 'Renamed'));

    expect(error, error?.message).to.equal(undefined);
    expect(sheetTitles()).to.deep.equal(['Renamed']);
  });

  it('still fails a rename refused after a 500 that did not rename', async () => {
    fake.failRequests(1, { path: BATCH_UPDATE, status: 500 });
    fake.failRequests(1, { path: BATCH_UPDATE, status: 400 });

    const { error } = await run(() => gsheet.renameWorksheet(SHEET, 'Renamed'));

    expect(error).to.be.instanceOf(Error);
    expect(error.status).to.equal(400);
    expect(sheetTitles()).to.deep.equal([SHEET]);
  });

  it('waits on the quota schedule after a 503 came before the 429', async () => {
    fake.failRequests(1, { path: BATCH_UPDATE, status: 503 });
    fake.failRequests(1, { path: BATCH_UPDATE, status: 429 });

    const { error, delays } = await run(() => gsheet.addWorksheet('Added'));

    expect(error, error?.message).to.equal(undefined);
    // the 503 retry moves the quota schedule on, as for every other request: a longer wait
    expect(delays).to.deep.equal([1000, 12000]);
  });

  it('writes to the original sheet after a 503 when the sized sheet was renamed during the wait', async () => {
    // the write goes by sheet id, so the new title naming a different tab does not redirect it
    fake.failRequests(1, { path: BATCH_UPDATE, status: 503, apply: true });
    const read = gsheet.getSpreadsheet.bind(gsheet);
    let reads = 0;
    gsheet.getSpreadsheet = async (id?: string) => {
      if (++reads === 2) fake.worksheet(SPREADSHEET_ID, SHEET).title = 'Moved';
      return read(id);
    };

    const { error } = await run(() => gsheet.updateData([['past the grid']], { worksheetTitle: SHEET, minRow: 12, minCol: 1 }));

    expect(error, error?.message).to.equal(undefined);
    expect(fake.cell(SPREADSHEET_ID, 'Moved', 'A12')).to.equal('past the grid');
    expect(attempts()).to.deep.equal(['GET call', 'POST batchUpdate', 'GET call', 'POST values']);
  });

  it('does not report a real name clash as success after a 503 that was not applied', async () => {
    fake.failRequests(1, { path: BATCH_UPDATE, status: 503 });

    const { error } = await run(() => gsheet.addWorksheet(SHEET));

    expect(error).to.be.instanceOf(Error);
    expect(error.message).to.contain('already exists');
    expect(sheetTitles()).to.deep.equal([SHEET]);
  });

  it('removes the worksheet when google applied the batch and then answered 503', async () => {
    fake.addSpreadsheet(SPREADSHEET_ID, 'Retry spreadsheet', [{ title: SHEET }, { title: 'Doomed' }]);
    fake.failRequests(1, { path: BATCH_UPDATE, status: 503, apply: true });

    const { error } = await run(() => gsheet.removeWorksheet('Doomed'));

    expect(error, error?.message).to.equal(undefined);
    expect(sheetTitles()).to.deep.equal([SHEET]);
    expect(attempts()).to.deep.equal(['GET call', 'POST batchUpdate', 'POST batchUpdate', 'GET call']);
  });

  it('still fails a remove refused after a 503 when the sheet is still there', async () => {
    // the replay is refused for a reason other than the sheet being gone
    fake.addSpreadsheet(SPREADSHEET_ID, 'Retry spreadsheet', [{ title: SHEET }, { title: 'Kept' }]);
    fake.failRequests(1, { path: BATCH_UPDATE, status: 503 });
    fake.failRequests(1, { path: BATCH_UPDATE, status: 400 });

    const { error } = await run(() => gsheet.removeWorksheet('Kept'));

    expect(error).to.be.instanceOf(Error);
    expect(error.status).to.equal(400);
    expect(sheetTitles()).to.deep.equal([SHEET, 'Kept']);
  });

  it('fails a remove applied before a 503 when the check that follows cannot reach the spreadsheet', async () => {
    // Whether the first attempt removed the sheet is unknown without that read, so this must not
    // report success.
    fake.addSpreadsheet(SPREADSHEET_ID, 'Retry spreadsheet', [{ title: SHEET }, { title: 'Doomed' }]);
    // the lookup before the write succeeds; only the read after the refused replay fails
    const doomed = await gsheet.getWorksheet('Doomed');
    gsheet.getWorksheet = async () => doomed;
    fake.failRequests(1, { path: BATCH_UPDATE, status: 503, apply: true });
    fake.failRequests(Infinity, { method: 'GET', path: /^\/v4\/spreadsheets\/[^/:]+$/, status: 503 });

    const { error } = await run(() => gsheet.removeWorksheet('Doomed'));

    expect(error).to.be.instanceOf(Error);
    expect(error.status).to.equal(503);
    expect(sheetTitles()).to.deep.equal([SHEET]);
  });

  it('grows the grid once when google applied the sizing before its 503', async () => {
    // appendDimension is relative: a blind replay would add the rows a second time
    fake.failRequests(1, { path: BATCH_UPDATE, status: 503, apply: true });

    const { error } = await run(() => gsheet.updateData([['past the grid']], { worksheetTitle: SHEET, minRow: 12, minCol: 1 }));

    expect(error, error?.message).to.equal(undefined);
    expect(fake.cell(SPREADSHEET_ID, SHEET, 'A12')).to.equal('past the grid');
    expect(fake.worksheet(SPREADSHEET_ID, SHEET).rowCount).to.equal(12);
    expect(attempts()).to.deep.equal(['GET call', 'POST batchUpdate', 'GET call', 'POST values']);
  });

  it('still fails a grid sizing refused after a 503 that did not grow the grid', async () => {
    fake.failRequests(1, { path: BATCH_UPDATE, status: 503 });
    fake.failRequests(1, { path: BATCH_UPDATE, status: 400 });

    const { error } = await run(() => gsheet.updateData([['past the grid']], { worksheetTitle: SHEET, minRow: 12, minCol: 1 }));

    expect(error).to.be.instanceOf(Error);
    expect(error.status).to.equal(400);
    expect(fake.cell(SPREADSHEET_ID, SHEET, 'A12')).to.equal('');
    expect(attempts()).to.not.include('POST values');
  });

  it('renames a worksheet when google applied the rename and then answered 500', async () => {
    fake.failRequests(1, { path: BATCH_UPDATE, status: 500, apply: true });

    const { error } = await run(() => gsheet.renameWorksheet(SHEET, 'Renamed'));

    expect(error, error?.message).to.equal(undefined);
    expect(sheetTitles()).to.deep.equal(['Renamed']);
  });

  it('still reports a real name clash that a quota retry ran into', async () => {
    // A 429 is a rejection, so the replay's "already exists" means the sheet was there before.
    fake.failRequests(1, { path: BATCH_UPDATE, status: 429 });

    const { error } = await run(() => gsheet.addWorksheet(SHEET));

    expect(error).to.be.instanceOf(Error);
    expect(error.message).to.contain('already exists');
    expect(attempts()).to.deep.equal(['POST batchUpdate', 'POST batchUpdate']);
  });

  it('renames and removes a worksheet whose id is 0, a new spreadsheet\'s first sheet', async () => {
    fake.addSpreadsheet(SPREADSHEET_ID, 'Retry spreadsheet', [{ title: SHEET }, { title: 'Other' }]);
    fake.spreadsheets.get(SPREADSHEET_ID)!.sheets[0].sheetId = 0;

    const renamed = await run(() => gsheet.renameWorksheet(SHEET, 'Renamed'));
    expect(renamed.error, renamed.error?.message).to.equal(undefined);
    expect(sheetTitles()).to.deep.equal(['Renamed', 'Other']);

    const removed = await run(() => gsheet.removeWorksheet('Renamed'));
    expect(removed.error, removed.error?.message).to.equal(undefined);
    expect(sheetTitles()).to.deep.equal(['Other']);
  });

  it('does not replay a batchUpdate that got no response, since google may have applied it', async () => {
    fake.failRequests(1, { path: BATCH_UPDATE, status: 0, apply: true });

    const { error } = await run(() => gsheet.addWorksheet('Added'));

    expect(error).to.be.instanceOf(Error);
    expect(error.response).to.equal(undefined);
    expect(attempts()).to.deep.equal(['POST batchUpdate']);
  });

  it('does not replay a batchUpdate answered with 408', async () => {
    fake.failRequests(1, { path: BATCH_UPDATE, status: 408 });

    const { error } = await run(() => gsheet.addWorksheet('Added'));

    expect(error).to.be.instanceOf(Error);
    expect(error.status).to.equal(408);
    expect(attempts()).to.deep.equal(['POST batchUpdate']);
  });

  it('does not replay spreadsheets.create after a 5xx, which may have made the spreadsheet', async () => {
    fake.failRequests(1, { path: CREATE, status: 503 });

    const { error } = await run(() => gsheet.addSpreadsheet('New'));

    expect(error).to.be.instanceOf(Error);
    expect(error.status).to.equal(503);
    expect(attempts()).to.deep.equal(['POST create']);
  });

  it('creates a spreadsheet after a 429, which google answers without creating anything', async () => {
    fake.failRequests(1, { path: CREATE, status: 429 });

    const { error, value, delays } = await run(() => gsheet.addSpreadsheet('New'));

    expect(error, error?.message).to.equal(undefined);
    expect(value.properties.title).to.equal('New');
    expect(attempts()).to.deep.equal(['POST create', 'POST create']);
    expect(delays).to.deep.equal([3000]);
  });

  it('gives up a create after three 429s', async () => {
    fake.failRequests(Infinity, { path: CREATE, status: 429 });

    const { error, delays } = await run(() => gsheet.addSpreadsheet('New'));

    expect(error.status).to.equal(429);
    expect(attempts()).to.deep.equal(Array(4).fill('POST create'));
    expect(delays).to.deep.equal([3000, 12000, 48000]);
  });

  it('leaves reads on the retry they already had', async () => {
    fake.failRequests(1, { method: 'GET', path: /^\/v4\/spreadsheets\/[^/]+$/, status: 503 });

    const { error } = await run(() => gsheet.getSpreadsheet());

    expect(error, error?.message).to.equal(undefined);
    expect(attempts()).to.deep.equal(['GET call', 'GET call']);
  });
});
