import http from 'http';
import { AddressInfo } from 'net';

/**
 * These tests use real X-Ray SDKs, because the behavior under test only exists between two copies.
 *
 * Every copy in a process shares one "current segment", and the copy that loads last creates it.
 * A service can therefore hand alpha a segment from a copy that alpha does not use.
 */
const OWN_COPY = 'aws-xray-sdk-core';
const INCOMPATIBLE_COPY = 'aws-xray-sdk-core-3-3-3';
const COMPATIBLE_COPY = 'aws-xray-sdk-core-3-11-0';

const originalEnv = process.env;
let server: http.Server;
let traceHeaders: (string | undefined)[];
let emitWarning: jest.SpyInstance;

beforeEach(async () => {
  jest.resetModules();
  emitWarning = jest.spyOn(process, 'emitWarning').mockImplementation(() => undefined);
  traceHeaders = [];
  server = http.createServer((req, res) => {
    traceHeaders.push(req.headers['x-amzn-trace-id'] as string | undefined);
    req.resume().on('end', () => res.end(JSON.stringify({ statusCode: 200, body: 'hello!' })));
  });
  await new Promise<void>((resolve) => { server.listen(0, '127.0.0.1', resolve); });
});

afterEach(async () => {
  process.env = originalEnv;
  await new Promise((resolve) => { server.close(resolve); });
});

const setLambdaEnv = (sampled: string, overrides: NodeJS.ProcessEnv = {}) => {
  process.env = {
    ...originalEnv,
    AWS_ACCESS_KEY_ID: 'test',
    AWS_SECRET_ACCESS_KEY: 'test',
    AWS_REGION: 'us-east-1',
    AWS_XRAY_LOG_LEVEL: 'silent',
    LAMBDA_ENDPOINT: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    LAMBDA_TASK_ROOT: 'root',
    _X_AMZN_TRACE_ID: `Root=1-5759e988-bd862e3fe1be46a994272793;Parent=53995c3f42cd8ad8;Sampled=${sampled}`,
    ...overrides,
  };
};

const createAlpha = () => {
  const { Alpha } = jest.requireActual<typeof import('../src')>('../src');
  return new Alpha();
};

const url = 'lambda://service:deployed/some/path';
const traced = (sampled: string) =>
  expect.stringMatching(new RegExp(`^Root=1-5759e988-bd862e3fe1be46a994272793;Parent=\\w+;Sampled=${sampled}`));
const mismatchWarnings = () =>
  emitWarning.mock.calls.filter(([warning]) => warning.code === 'ALPHA_XRAY_SEGMENT_MISMATCH');

describe.each([
  { owner: 'the copy alpha uses', loadOrder: [OWN_COPY], isTraced: true },
  { owner: 'an incompatible copy', loadOrder: [OWN_COPY, INCOMPATIBLE_COPY], isTraced: false },
  { owner: 'a different compatible copy', loadOrder: [OWN_COPY, COMPATIBLE_COPY], isTraced: false },
])('when $owner created the current segment', ({ loadOrder, isTraced }) => {
  test.each(['0', '1'])(`the invoke succeeds with traced=${isTraced} and Sampled=%s`, async (sampled) => {
    setLambdaEnv(sampled);
    loadOrder.forEach((name) => jest.requireActual(name));

    const response = await createAlpha().get(url);

    expect(response.status).toBe(200);
    expect(response.data).toBe('hello!');
    expect(traceHeaders).toEqual([isTraced ? traced(sampled) : undefined]);
    expect(mismatchWarnings()).toHaveLength(isTraced ? 0 : 1);
  });
});

test('the invoke is traced when the current segment is a subsegment from the copy alpha uses', async () => {
  setLambdaEnv('1');
  const xray = jest.requireActual<typeof import('aws-xray-sdk-core')>(OWN_COPY);
  const alpha = createAlpha();

  const response = await xray.captureAsyncFunc('parent', async (subsegment) => {
    const result = await alpha.get(url);
    subsegment?.close();
    return result;
  });

  expect(response.data).toBe('hello!');
  expect(traceHeaders).toEqual([traced('1')]);
  expect(mismatchWarnings()).toHaveLength(0);
});

test('the invoke succeeds untraced when nothing created a segment', async () => {
  setLambdaEnv('1', { LAMBDA_TASK_ROOT: undefined });

  const response = await createAlpha().get(url);

  expect(response.data).toBe('hello!');
  expect(traceHeaders).toEqual([undefined]);
  expect(mismatchWarnings()).toHaveLength(0);
});

test('the invoke succeeds untraced when X-Ray is in manual mode', async () => {
  setLambdaEnv('1');
  jest.requireActual<typeof import('aws-xray-sdk-core')>(OWN_COPY).enableManualMode();

  const response = await createAlpha().get(url);

  expect(response.data).toBe('hello!');
  expect(traceHeaders).toEqual([undefined]);
  expect(mismatchWarnings()).toHaveLength(0);
});

test('the mismatch warning is emitted once per process, not once per invoke', async () => {
  setLambdaEnv('0');
  [OWN_COPY, INCOMPATIBLE_COPY].forEach((name) => jest.requireActual(name));
  const alpha = createAlpha();

  await Promise.all(Array.from({ length: 20 }, () => alpha.get(url)));

  expect(traceHeaders).toHaveLength(20);
  expect(mismatchWarnings()).toHaveLength(1);
});
