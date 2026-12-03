jest.mock("../dist/OTelContext", () => ({
  OTelRequestSpan: () => undefined,
  OTelTracer: () => ({ startSpan: () => ({ end: jest.fn() }) }),
  OTelLogger: () => ({
    createModuleLogger: () => ({
      info: jest.fn(),
      warn: jest.fn(),
      error: jest.fn(),
    }),
  }),
}));
jest.mock("../dist/users/Auth", () => ({
  AuthGetUserSession: jest.fn(),
  AuthGenerateJWT: jest.fn().mockResolvedValue("session-token"),
}));
jest.mock("../dist/users/UsersData", () => ({
  UsersDataGet: jest.fn(),
}));
jest.mock("../dist/users/UserPassword", () => ({
  UserPasswordCheckPassword: jest.fn().mockResolvedValue(false),
}));
jest.mock("../dist/apitokens/ApiTokensData", () => ({
  ApiTokensValidate: jest.fn(),
}));

const Fastify = require("fastify");
const {
  LoginCodesRoutes,
  LoginCodeHashCode,
} = require("@devopsplaybook.io/common-utils/users/login-codes");
const { AuthGetUserSession } = require("../dist/users/Auth");
const { UsersDataGet } = require("../dist/users/UsersData");
const { ApiTokensValidate } = require("../dist/apitokens/ApiTokensData");
const {
  LoginCodesBuildRoutesOptions,
} = require("../dist/users/LoginCodes");

const JWT_KEY = "abcdefghijklmnopqrstuvwxyz0123456789";
const TEST_CODE = "BCDFGHJK";
const PREFIX = "/api/users/login-codes";

function configFor() {
  return {
    JWT_KEY,
    LOGIN_CODE_ENABLED: true,
    // Disable the per-route limits so the assertions cannot hit a 429.
    LOGIN_CODE_RATE_LIMIT_CREATE_MAX: 0,
    LOGIN_CODE_RATE_LIMIT_POLL_MAX: 0,
    LOGIN_CODE_RATE_LIMIT_APPROVE_MAX: 0,
    AUTH_RATE_LIMIT_WINDOW_SECONDS: 60,
  };
}

function createStore({ available = true } = {}) {
  const now = Date.now();
  const record = {
    id: "request-1",
    requestTokenHash: "request-token-hash",
    codeHash: LoginCodeHashCode(TEST_CODE, JWT_KEY),
    previousCodeHash: null,
    codeExpiresAt: new Date(now + 30_000).toISOString(),
    previousCodeExpiresAt: null,
    status: "pending",
    createdAt: new Date(now).toISOString(),
    updatedAt: new Date(now).toISOString(),
    expiresAt: new Date(now + 300_000).toISOString(),
    approvedAt: null,
    approvedByUserId: null,
    consumedAt: null,
    attempts: 0,
    requestUserAgent: "test-agent",
  };
  return {
    record,
    available: jest.fn().mockResolvedValue(available),
    create: jest.fn(),
    getByRequestTokenHash: jest.fn().mockResolvedValue(null),
    getByCodeHash: jest
      .fn()
      .mockImplementation(async (hash) => (hash === record.codeHash ? record : null)),
    rotate: jest.fn(),
    approve: jest.fn().mockResolvedValue(true),
    consume: jest.fn(),
    cancel: jest.fn(),
    markExpired: jest.fn().mockResolvedValue(true),
    markFailed: jest.fn().mockResolvedValue(true),
    recordAttempt: jest.fn().mockResolvedValue(true),
    cleanup: jest.fn().mockResolvedValue(0),
  };
}

// Reproduces the app's async onSend hooks (AuthRenewSession, OTel): the reply
// is not ended when the handler resolves, which used to let Fastify send the
// reply a second time (ERR_HTTP_HEADERS_SENT) on guard rejections.
const asyncOnSend = async (_req, _res, payload) => {
  await new Promise((resolve) => setImmediate(resolve));
  return payload;
};

async function registerApp(options, logLines) {
  const stream = {
    write: (line) => {
      logLines.push(line);
      return true;
    },
  };
  const app = Fastify({ logger: { level: "warn", stream } });
  app.addHook("onSend", asyncOnSend);
  await app.register(
    async (instance) => {
      await LoginCodesRoutes(instance, options);
    },
    { prefix: PREFIX },
  );
  await app.ready();
  return app;
}

function expectNoDoubleSend(logLines) {
  expect(logLines.join("\n")).not.toMatch(
    /ERR_HTTP_HEADERS_SENT|already sent|did you forget to return reply/,
  );
}

describe("login-code guard responses over a real socket", () => {
  let app;
  let baseUrl;
  let logLines;

  beforeEach(() => {
    jest.clearAllMocks();
    logLines = [];
    AuthGetUserSession.mockResolvedValue({ isAuthenticated: false, userId: null });
    ApiTokensValidate.mockResolvedValue(false);
    UsersDataGet.mockResolvedValue(null);
  });

  afterEach(async () => {
    if (app) {
      await app.close();
      app = null;
    }
  });

  async function listen(options) {
    app = await registerApp(options, logLines);
    baseUrl = await app.listen({ port: 0, host: "127.0.0.1" });
  }

  async function post(pathname, body, headers = {}) {
    return fetch(`${baseUrl}${PREFIX}${pathname}`, {
      method: "POST",
      headers: { "content-type": "application/json", ...headers },
      body: JSON.stringify(body),
    });
  }

  test("sends the 401 exactly once for preview and approve", async () => {
    await listen(LoginCodesBuildRoutesOptions(configFor(), createStore()));

    const preview = await post("/preview", { code: TEST_CODE });
    expect(preview.status).toBe(401);
    expect((await preview.json()).code).toBe("UNAUTHENTICATED");

    const approve = await post("/approve", { code: TEST_CODE });
    expect(approve.status).toBe(401);
    expect((await approve.json()).code).toBe("UNAUTHENTICATED");

    expectNoDoubleSend(logLines);
  });

  test("sends the 403 exactly once for preview and approve", async () => {
    ApiTokensValidate.mockResolvedValue(true);
    await listen(LoginCodesBuildRoutesOptions(configFor(), createStore()));
    const headers = { authorization: "Bearer api-token-value" };

    const preview = await post("/preview", { code: TEST_CODE }, headers);
    expect(preview.status).toBe(403);
    expect((await preview.json()).code).toBe("FORBIDDEN");

    const approve = await post("/approve", { code: TEST_CODE }, headers);
    expect(approve.status).toBe(403);
    expect((await approve.json()).code).toBe("FORBIDDEN");

    expectNoDoubleSend(logLines);
  });

  test("sends the 503 exactly once for create, poll and cancel", async () => {
    await listen(
      LoginCodesBuildRoutesOptions(configFor(), createStore({ available: false })),
    );

    for (const pathname of ["/", "/poll", "/cancel"]) {
      const response = await post(pathname, { requestToken: "token" });
      expect(response.status).toBe(503);
      expect((await response.json()).code).toBe("LOGIN_CODE_UNAVAILABLE");
    }

    expectNoDoubleSend(logLines);
  });
});
