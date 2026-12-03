// Real jsonwebtoken (not mocked): proves the verification allowlist rejects a
// token that was signed with a different HMAC algorithm.
jest.mock("../dist/OTelContext", () => ({
  OTelTracer: () => ({ startSpan: () => ({ end: jest.fn() }) }),
  OTelLogger: () => ({
    createModuleLogger: () => ({
      info: jest.fn(),
      warn: jest.fn(),
      error: jest.fn(),
    }),
  }),
}));
jest.mock("../dist/users/UsersData", () => ({
  UsersDataGet: jest.fn(),
}));

const jwt = require("jsonwebtoken");
const {
  AuthInit,
  AuthGetUserSession,
  AuthGetSessionStartedAt,
} = require("../dist/users/Auth");
const { UsersDataGet } = require("../dist/users/UsersData");

const JWT_KEY = "strong-signing-key-123456789012345";

function signToken(algorithm) {
  return jwt.sign(
    { userId: "user-1", userName: "admin", tokenVersion: 0 },
    JWT_KEY,
    { algorithm },
  );
}

beforeEach(async () => {
  await AuthInit(undefined, { JWT_KEY });
  UsersDataGet.mockResolvedValue({
    id: "user-1",
    name: "admin",
    tokenVersion: 0,
  });
});

describe("JWT algorithm pinning", () => {
  test("accepts a session token signed with HS256", async () => {
    const token = signToken("HS256");
    const session = await AuthGetUserSession({
      headers: { authorization: `Bearer ${token}` },
    });
    expect(session).toEqual({ isAuthenticated: true, userId: "user-1" });
  });

  test("rejects a token signed with HS512", async () => {
    const token = signToken("HS512");
    const session = await AuthGetUserSession({
      headers: { authorization: `Bearer ${token}` },
    });
    expect(session.isAuthenticated).toBe(false);
    expect(
      AuthGetSessionStartedAt({ headers: { authorization: `Bearer ${token}` } }),
    ).toBeUndefined();
  });
});
