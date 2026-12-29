import { Alpha, HandlerRequest, InternalAlphaRequestConfig } from '../src';
import nock from 'nock';
import {
  Lambda,
  InvokeCommand,
  InvokeCommandInput,
} from '@aws-sdk/client-lambda';
import { mockClient } from 'aws-sdk-client-mock';
import { prepResponse, createResponse } from './utils';
import { AxiosHeaders } from 'axios';
import {
  lambdaResponse,
  Payload,
} from '../src/adapters/helpers/lambdaResponse';
import { captureAWSv3Client } from 'aws-xray-sdk-core';

jest.mock('aws-xray-sdk-core', () => ({
  captureAWSv3Client: jest.fn((client) => client),
  isAutomaticMode: () => false,
  setContextMissingStrategy: jest.fn(),
}));

const mockCaptureAWSv3Client = captureAWSv3Client as jest.MockedFunction<
  typeof captureAWSv3Client
>;

const mockLambda = mockClient(Lambda);
const FakeLambda = jest.fn() as jest.MockedClass<typeof Lambda>;

interface TestContext {
  alpha: Alpha;
  abort: jest.MockedFn<() => void>;
}
let ctx: TestContext;

beforeAll(() => {
  nock.disableNetConnect();
});

afterAll(() => {
  nock.enableNetConnect();
});

beforeEach(() => {
  ctx = {} as TestContext;
  ctx.alpha = new Alpha('lambda://test-function', { adapter: undefined });
  ctx.abort = jest.fn();
  FakeLambda.mockReturnValue(new Lambda({}));
});

afterEach(() => {
  mockLambda.reset();
});

const getIn = (call = 0): InvokeCommandInput => {
  const calls = mockLambda.commandCalls(InvokeCommand);
  return calls[call].firstArg.input;
};

const getPayload = (cmd: InvokeCommandInput) => {
  return JSON.parse(Buffer.from(cmd.Payload as Uint8Array).toString('utf-8'));
};

test('Making a GET request with the lambda protocol invokes the lambda function', async () => {
  createResponse(mockLambda, {
    StatusCode: 200,
    Payload: {
      body: 'hello!',
      headers: { 'test-header': 'some value' },
      statusCode: 200,
    },
  });

  const response = await ctx.alpha.get('/some/path?param1=value1', {
    params: { param2: 'value2' },
  });

  expect(response.data).toBe('hello!');
  expect(response.status).toBe(200);
  expect(response.headers).toEqual(
    new AxiosHeaders({ 'test-header': 'some value' }),
  );

  const cmdInput = getIn();

  expect(cmdInput).toEqual({
    FunctionName: 'test-function',
    InvocationType: 'RequestResponse',
    Payload: expect.any(Buffer),
  });

  const payload = getPayload(cmdInput);

  expect(payload.body).toBe('');
  expect(payload.headers).toBeTruthy();
  expect(payload.httpMethod).toBe('GET');
  expect(payload.path).toBe('/some/path');
  expect(payload.queryStringParameters).toEqual({
    param1: 'value1',
    param2: 'value2',
  });
});

test("Making a GET request with responseType 'arraybuffer' returns the correct body type", async () => {
  createResponse(mockLambda, {
    StatusCode: 200,
    Payload: {
      body: 'hello!',
      headers: { 'test-header': 'some value' },
      statusCode: 200,
    },
  });

  const response = await ctx.alpha.get<Buffer>('/some/path?param1=value1', {
    params: { param2: 'value2' },
    responseType: 'arraybuffer',
  });

  // Assert that the right type is returned
  expect(Object.prototype.toString.call(response.data)).toBe(
    '[object Uint8Array]',
  );
  // Assert that the right content is returned
  expect(Buffer.from(response.data).toString('utf8')).toBe('hello!');
  expect(response.status).toBe(200);
});

test("Making a GET request with responseType 'stream' throws an unsupported error", async () => {
  createResponse(mockLambda, {
    StatusCode: 200,
    Payload: {
      body: 'hello!',
      headers: { 'test-header': 'some value' },
      statusCode: 200,
    },
  });

  const response = ctx.alpha.get('/some/path?param1=value1', {
    params: { param2: 'value2' },
    responseType: 'stream',
  });
  await expect(response).rejects.toThrow(
    'Unhandled responseType requested: stream',
  );
});

test('Invalid URLs cause Errors to be thrown', async () => {
  const assertInvalidUrl = async (url: string) => {
    // Override the shared alpha client to include a qualifier
    ctx.alpha = new Alpha(url);
    const response = ctx.alpha.get('/some/path');
    await expect(response).rejects.toThrow(
      `The config.url, '${url}/some/path' does not appear to be a Lambda Function URL`,
    );
  };
  await assertInvalidUrl('lambda://test-function.test');
  await assertInvalidUrl('lambda://test-function.test/test');
  await assertInvalidUrl('lambda://test-function.test:2345');
  await assertInvalidUrl('lambda://test-function.test:2345:another');
  await assertInvalidUrl('lambda://test-function.test:2345:another/test');
});

const testLambdaWithQualifier = async (qualifier: string) => {
  // Override the shared alpha client to include a qualifier
  ctx.alpha = new Alpha(`lambda://test-function:${qualifier}`);
  createResponse(mockLambda, {
    StatusCode: 200,
    Payload: {
      body: 'hello!',
      headers: { 'test-header': 'some value' },
      statusCode: 200,
    },
  });

  const response = await ctx.alpha.get('/some/path');

  expect(response.data).toBe('hello!');
  expect(response.status).toBe(200);
  expect(response.headers).toEqual(
    new AxiosHeaders({ 'test-header': 'some value' }),
  );

  const cmdInput = getIn();
  expect(cmdInput).toEqual({
    FunctionName: 'test-function',
    InvocationType: 'RequestResponse',
    Qualifier: qualifier,
    Payload: expect.any(Buffer),
  });

  const payload = getPayload(cmdInput);

  expect(payload.body).toBe('');
  expect(payload.headers).toBeTruthy();
  expect(payload.httpMethod).toBe('GET');
  expect(payload.path).toBe('/some/path');
  expect(payload.queryStringParameters).toEqual({});
};

test('Making a GET request with the lambda protocol with a numeric qualifier invokes the lambda function using a qualifier', async () => {
  await testLambdaWithQualifier('2');
});

test('Making a GET request with the lambda protocol with a non-numeric qualifier invokes the lambda function using a qualifier', async () => {
  await testLambdaWithQualifier('deployed');
});

test('Making a GET request with the lambda protocol with an explicit $LATEST qualifier invokes the lambda function using a qualifier', async () => {
  await testLambdaWithQualifier('$LATEST');
});

test('When a lambda function returns an error code an error is thrown', async () => {
  createResponse(mockLambda, {
    StatusCode: 200,
    Payload: {
      body: { error: 'Bad request.' },
      headers: {},
      statusCode: 400,
    },
  });

  const promise = ctx.alpha.get('/some/path');
  await expect(promise).rejects.toThrow(
    'Request GET lambda://test-function/some/path failed with status code 400',
  );
  const error = await promise.catch((error) => error);

  expect(error.config).toBeTruthy();
  expect(error.config.url).toBe('lambda://test-function/some/path');

  expect(error.response.status).toBe(400);
  expect(error.response.headers).toEqual(new AxiosHeaders({}));
  expect(error.response.data).toEqual({ error: 'Bad request.' });

  expect(error.request.FunctionName).toBe('test-function');
  expect(error.request.InvocationType).toBe('RequestResponse');
  expect(error.request.Payload.length > 0).toBe(true);

  const payload = JSON.parse(error.request.Payload as string);

  expect(payload.body).toBe('');
  expect(payload.headers).toBeTruthy();
  expect(payload.httpMethod).toBe('GET');
  expect(payload.path).toBe('/some/path');
  expect(payload.queryStringParameters).toEqual({});

  expect(Object.keys(error as Object).includes('code')).toBe(false);
  expect(mockLambda.commandCalls(InvokeCommand)).toHaveLength(1);
});

test('lambda error can handle missing method', () => {
  expect(() =>
    lambdaResponse(
      {
        url: 'lambda://test-function/some/path',
        validateStatus: (status: number) => status < 400,
      } as any as InternalAlphaRequestConfig,
      {} as any as HandlerRequest,
      { statusCode: 400 } as any as Payload,
    ),
  ).toThrow(
    'Request lambda://test-function/some/path failed with status code 400',
  );
});

test('When status validation is disabled errors are not thrown', async () => {
  createResponse(mockLambda, {
    StatusCode: 200,
    Payload: {
      body: 'error!',
      statusCode: 400,
    },
  });

  const response = await ctx.alpha.get('/some/path', {
    validateStatus: undefined,
  });

  expect(response.status).toBe(400);
  expect(response.data).toBe('error!');
});

test('When a lambda function returns an Unhandled FunctionError an error is thrown', async () => {
  const errorMessage = 'A failure';
  createResponse(mockLambda, {
    StatusCode: 200,
    FunctionError: 'Unhandled',
    Payload: { errorMessage },
  });

  const promise = ctx.alpha.get('/some/path');
  await expect(promise).rejects.toThrow(errorMessage);
  const error = await promise.catch((error) => error);

  expect(error.config).toBeTruthy();
  expect(error.config.url).toBe('lambda://test-function/some/path');

  expect(error.request.FunctionName).toBe('test-function');
  expect(error.request.InvocationType).toBe('RequestResponse');
  expect(error.request.Payload.length > 0).toBe(true);

  const payload = JSON.parse(error.request.Payload as string);

  expect(payload.body).toBe('');
  expect(payload.headers).toBeTruthy();
  expect(payload.httpMethod).toBe('GET');
  expect(payload.path).toBe('/some/path');
  expect(payload.queryStringParameters).toEqual({});

  expect(Object.keys(error as Object).includes('code')).toBe(false);
  expect(mockLambda.commandCalls(InvokeCommand)).toHaveLength(1);
});

test('When a lambda function returns a Handled FunctionError an error is thrown', async () => {
  const errorMessage = 'A failure';
  createResponse(mockLambda, {
    StatusCode: 200,
    FunctionError: 'Handled',
    Payload: { errorMessage },
  });

  const promise = ctx.alpha.get('/some/path');
  await expect(promise).rejects.toThrow(errorMessage);
  const error = await promise.catch((error) => error);

  expect(error.config).toBeTruthy();
  expect(error.config.url).toBe('lambda://test-function/some/path');

  expect(error.request.FunctionName).toBe('test-function');
  expect(error.request.InvocationType).toBe('RequestResponse');
  expect(error.request.Payload.length > 0).toBe(true);

  const payload = JSON.parse(error.request.Payload as string);

  expect(payload.body).toBe('');
  expect(payload.headers).toBeTruthy();
  expect(payload.httpMethod).toBe('GET');
  expect(payload.path).toBe('/some/path');
  expect(payload.queryStringParameters).toEqual({});

  expect(Object.keys(error as Object).includes('code')).toBe(false);
  expect(mockLambda.commandCalls(InvokeCommand)).toHaveLength(1);
});

test('When the Payload attribute is null an error is thrown', async () => {
  const response = {
    StatusCode: 500,
  };
  createResponse(mockLambda, response);

  const promise = ctx.alpha.get('/some/path');
  await expect(promise).rejects.toThrow(
    `Unexpected Payload shape from lambda://test-function/some/path. The full response was\n${JSON.stringify(
      response,
      null,
      '  ',
    )}`,
  );
  const error = await promise.catch((error) => error);

  expect(error.config).toBeTruthy();
  expect(error.config.url).toBe('lambda://test-function/some/path');

  expect(error.request.FunctionName).toBe('test-function');
  expect(error.request.InvocationType).toBe('RequestResponse');
  expect(error.request.Payload.length > 0).toBe(true);

  const payload = JSON.parse(error.request.Payload as string);

  expect(payload.body).toBe('');
  expect(payload.headers).toBeTruthy();
  expect(payload.httpMethod).toBe('GET');
  expect(payload.path).toBe('/some/path');
  expect(payload.queryStringParameters).toEqual({});

  expect(Object.keys(error as Object).includes('code')).toBe(false);
  expect(mockLambda.commandCalls(InvokeCommand)).toHaveLength(1);
});

test.each([301, 302])(
  'Redirects are automatically followed (%i)',
  async (redirectCode) => {
    mockLambda
      .on(InvokeCommand)
      .resolvesOnce(
        prepResponse({
          StatusCode: 200,
          Payload: {
            headers: { location: '/redirect' },
            statusCode: redirectCode,
          },
        }),
      )
      .resolvesOnce(
        prepResponse({
          StatusCode: 200,
          Payload: {
            body: 'we made it alive!',
            statusCode: 200,
          },
        }),
      );

    const response = await ctx.alpha.get('/some/path');

    expect(response.status).toBe(200);
    expect(response.data).toBe('we made it alive!');

    let cmdIn = getIn();
    expect(cmdIn).toEqual({
      FunctionName: 'test-function',
      InvocationType: 'RequestResponse',
      Payload: expect.any(Buffer),
    });

    let payload = getPayload(cmdIn);

    expect(payload.body).toBe('');
    expect(payload.headers).toBeTruthy();
    expect(payload.httpMethod).toBe('GET');
    expect(payload.path).toBe('/some/path');
    expect(payload.queryStringParameters).toEqual({});

    cmdIn = getIn(1);

    expect(cmdIn).toEqual({
      FunctionName: 'test-function',
      InvocationType: 'RequestResponse',
      Payload: expect.any(Buffer),
    });

    payload = getPayload(cmdIn);

    expect(payload.body).toBe('');
    expect(payload.headers).toBeTruthy();
    expect(payload.httpMethod).toBe('GET');
    expect(payload.path).toBe('/redirect');
    expect(payload.queryStringParameters).toEqual({});
  },
);

test('Binary content is base64 encoded', async () => {
  createResponse(mockLambda, {
    StatusCode: 200,
    Payload: { statusCode: 200 },
  });

  const content = Buffer.from('hello!');
  const response = await ctx.alpha.put('/some/path', content);

  expect(response.status).toBe(200);

  const cmdIn = getIn();
  expect(cmdIn).toEqual({
    FunctionName: 'test-function',
    InvocationType: 'RequestResponse',
    Payload: expect.any(Buffer),
  });

  const payload = getPayload(cmdIn);

  expect(payload.body).toBe(content.toString('base64'));
  expect(payload.headers).toBeTruthy();
  expect(payload.httpMethod).toBe('PUT');
  expect(payload.isBase64Encoded).toBe(true);
  expect(payload.path).toBe('/some/path');
  expect(payload.queryStringParameters).toEqual({});
});

const delayedLambda = (delay: number, errorToThrow?: any) => {
  mockLambda.on(InvokeCommand).callsFake(
    () =>
      new Promise((resolve, reject) => {
        if (errorToThrow) {
          return reject(errorToThrow);
        }
        setTimeout(() => {
          resolve({
            StatusCode: 200,
            Payload: Buffer.from(
              JSON.stringify({
                body: 'hello!',
                headers: { 'test-header': 'some value' },
                statusCode: 200,
              }),
            ),
          });
        }, delay);
      }),
  );

  return FakeLambda;
};

test('timeout values are provided to the HTTP client used by the Lambda client', async () => {
  const FakeLambda = jest.fn() as jest.MockedClass<typeof Lambda>;
  FakeLambda.mockReturnValue(new Lambda({}));
  createResponse(mockLambda, {
    StatusCode: 200,
    Payload: {
      body: 'hello!',
      headers: { 'test-header': 'some value' },
      statusCode: 200,
    },
  });

  await ctx.alpha.get('/some/path', { timeout: 5, Lambda: FakeLambda });

  expect(FakeLambda).toHaveBeenCalledTimes(1);
  const { requestHandler } = FakeLambda.mock.calls[0][0];
  const config = await (requestHandler as any).configProvider;
  expect(config).toEqual(
    expect.objectContaining({
      connectionTimeout: 5,
      socketTimeout: 5,
    }),
  );
});

test('A timeout can be configured for the invoked lambda function', async () => {
  delayedLambda(1000);
  const promise = ctx.alpha.get('/some/path', {
    Lambda: FakeLambda, // lambda will take 1000 ms
    timeout: 5, // timeout at 5 ms
  });
  await expect(promise).rejects.toThrow();
  const error = await promise.catch((err) => err);

  expect((error as any).code).toBe('ECONNABORTED');
  const { abortSignal } = mockLambda.commandCalls(InvokeCommand)[0].lastArg;
  expect(abortSignal).toHaveProperty('_aborted', true);
});

test('A configured timeout does not hinder normal lambda function invocation behavior', async () => {
  delayedLambda(1);
  const response = await ctx.alpha.get('/some/path', {
    Lambda: FakeLambda,
    timeout: 10,
  });
  expect(response.data).toBe('hello!');
  expect(response.status).toBe(200);
  expect(response.headers).toEqual(
    new AxiosHeaders({ 'test-header': 'some value' }),
  );

  // By ending the test 10ms after the timeout, we ensure that the internal setTimeout firing doesn't
  // cause any negative side effects, such as attempting to abort after the lambda finished.
  await new Promise((resolve) => {
    setTimeout(() => {
      expect(ctx.abort).toHaveBeenCalledTimes(0);
      resolve(undefined);
    }, 20);
  });
});

test('A configured timeout does not eat lambda function invocation errors', async () => {
  jest.useFakeTimers({ doNotFake: ['performance'] });
  jest.spyOn(global, 'setTimeout');
  jest.spyOn(global, 'clearTimeout');
  delayedLambda(1, new Error('Other error'));
  const promise = ctx.alpha.get('/some/path', {
    Lambda: FakeLambda,
    timeout: 1000,
  });
  await expect(promise).rejects.toThrow('Other error');
  expect(ctx.abort).not.toHaveBeenCalled();

  expect(setTimeout).toHaveBeenCalledTimes(1);
  expect(clearTimeout).toHaveBeenCalledTimes(1);
});

test('lambda function invocation errors are re-thrown', async () => {
  delayedLambda(1, new Error('Other error'));
  await expect(
    ctx.alpha.get('/some/path', {
      Lambda: FakeLambda,
    }),
  ).rejects.toThrow('Other error');
});

test('lambdaEndpoint config option is provided to the Lambda client', async () => {
  const alpha = new Alpha('lambda://test-function', {
    lambdaEndpoint: 'http://test-endpoint',
    Lambda: FakeLambda,
  });
  createResponse(mockLambda, {
    StatusCode: 200,
    Payload: {
      body: 'test',
      statusCode: 200,
    },
  });

  const response = await alpha.get('/test');

  expect(response.data).toBe('test');
  expect(response.status).toBe(200);

  expect(FakeLambda).toHaveBeenCalledWith({ endpoint: 'http://test-endpoint' });
});

test('lambdaRegion config option is provided to the Lambda client', async () => {
  const alpha = new Alpha('lambda://test-function', {
    lambdaRegion: 'ap-southeast-2',
    Lambda: FakeLambda,
  });
  createResponse(mockLambda, {
    StatusCode: 200,
    Payload: {
      body: 'test',
      statusCode: 200,
    },
  });

  const response = await alpha.get('/test');

  expect(response.data).toBe('test');
  expect(response.status).toBe(200);

  expect(FakeLambda).toHaveBeenCalledWith({ region: 'ap-southeast-2' });
});

describe('X-Ray tracing', () => {
  const originalTraceId = process.env._X_AMZN_TRACE_ID;
  const originalOptIn = process.env.ALPHA_XRAY_TRACING;

  beforeEach(() => {
    // `resetMocks: true` wipes implementations between tests, so (re)install
    // the pass-through behavior captureAWSv3Client has by default.
    mockCaptureAWSv3Client.mockImplementation((client) => client);
    delete process.env._X_AMZN_TRACE_ID;
    delete process.env.ALPHA_XRAY_TRACING;
  });

  afterAll(() => {
    if (originalTraceId === undefined) {
      delete process.env._X_AMZN_TRACE_ID;
    } else {
      process.env._X_AMZN_TRACE_ID = originalTraceId;
    }
    if (originalOptIn === undefined) {
      delete process.env.ALPHA_XRAY_TRACING;
    } else {
      process.env.ALPHA_XRAY_TRACING = originalOptIn;
    }
  });

  test('a lambda:// invoke wraps the Lambda client when ALPHA_XRAY_TRACING is enabled', async () => {
    process.env.ALPHA_XRAY_TRACING = 'true';
    createResponse(mockLambda, {
      StatusCode: 200,
      Payload: {
        body: 'hello!',
        headers: { 'test-header': 'some value' },
        statusCode: 200,
      },
    });

    const response = await ctx.alpha.get('/some/path');

    expect(response.data).toBe('hello!');
    expect(response.status).toBe(200);
    expect(mockCaptureAWSv3Client).toHaveBeenCalledTimes(1);
    expect(mockCaptureAWSv3Client).toHaveBeenCalledWith(expect.any(Lambda));
  });

  test('a lambda:// invoke wraps the Lambda client for tracing when X-Ray is active', async () => {
    process.env._X_AMZN_TRACE_ID = 'Root=1-5e1b4151-5ac6c58f5b3e6f6f00000000';
    createResponse(mockLambda, {
      StatusCode: 200,
      Payload: {
        body: 'hello!',
        headers: { 'test-header': 'some value' },
        statusCode: 200,
      },
    });

    const response = await ctx.alpha.get('/some/path');

    // The downstream invoke still returns the expected payload...
    expect(response.data).toBe('hello!');
    expect(response.status).toBe(200);

    // ...and the Lambda client used for the invoke was wrapped by X-Ray.
    expect(mockCaptureAWSv3Client).toHaveBeenCalledTimes(1);
    expect(mockCaptureAWSv3Client).toHaveBeenCalledWith(expect.any(Lambda));
  });

  test('an injected config.Lambda client is still wrapped for tracing', async () => {
    process.env._X_AMZN_TRACE_ID = 'Root=1-5e1b4151-5ac6c58f5b3e6f6f00000000';
    createResponse(mockLambda, {
      StatusCode: 200,
      Payload: {
        body: 'test',
        statusCode: 200,
      },
    });

    const response = await ctx.alpha.get('/test', { Lambda: FakeLambda });

    expect(response.data).toBe('test');
    expect(FakeLambda).toHaveBeenCalledTimes(1);
    // The instance produced by the injected class is what gets traced.
    expect(mockCaptureAWSv3Client).toHaveBeenCalledTimes(1);
    expect(mockCaptureAWSv3Client).toHaveBeenCalledWith(expect.any(Lambda));
  });

  test('the untraced path is safe: the client is not wrapped and the invoke succeeds', async () => {
    // No _X_AMZN_TRACE_ID and no opt-in => tracing must be a no-op.
    createResponse(mockLambda, {
      StatusCode: 200,
      Payload: {
        body: 'hello!',
        headers: { 'test-header': 'some value' },
        statusCode: 200,
      },
    });

    const response = await ctx.alpha.get('/some/path');

    expect(response.data).toBe('hello!');
    expect(response.status).toBe(200);
    expect(mockCaptureAWSv3Client).not.toHaveBeenCalled();
  });

  test('instrumentation failures never break the invoke (falls back to the unwrapped client)', async () => {
    process.env._X_AMZN_TRACE_ID = 'Root=1-5e1b4151-5ac6c58f5b3e6f6f00000000';
    mockCaptureAWSv3Client.mockImplementation(() => {
      throw new Error('boom');
    });
    createResponse(mockLambda, {
      StatusCode: 200,
      Payload: {
        body: 'hello!',
        statusCode: 200,
      },
    });

    const response = await ctx.alpha.get('/some/path');

    // The wrap was attempted but threw; the original client still serviced the
    // invoke, so consumers are never broken by tracing.
    expect(mockCaptureAWSv3Client).toHaveBeenCalledTimes(1);
    expect(response.data).toBe('hello!');
    expect(response.status).toBe(200);
  });
});
