import { createPinia, setActivePinia } from "pinia";
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../services/Config", () => ({
  default: { get: vi.fn().mockResolvedValue({ SERVER_URL: "/api" }) },
}));
vi.mock("../services/AuthService", () => ({
  AuthService: {
    getAuthHeader: vi.fn().mockResolvedValue({
      headers: { Authorization: "Bearer test-session" },
    }),
  },
}));
vi.mock("axios", () => ({
  default: {
    get: vi.fn(),
    put: vi.fn(),
    delete: vi.fn(),
  },
}));

import axios from "axios";
import { NotificationsStore } from "../stores/NotificationsStore";

const mockedAxios = vi.mocked(axios);

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((resolvePromise) => {
    resolve = resolvePromise;
  });
  return { promise, resolve };
}

async function waitFor(predicate: () => boolean): Promise<void> {
  for (let attempt = 0; attempt < 30; attempt += 1) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
  throw new Error("Timed out waiting for notification requests");
}

describe("notification store", () => {
  beforeEach(() => {
    setActivePinia(createPinia());
    vi.clearAllMocks();
  });

  it("loads additional pages and updates totals and the unread badge", async () => {
    mockedAxios.get
      .mockResolvedValueOnce({
        data: { notifications: [{ id: "1" }], total: 51 },
      } as any)
      .mockResolvedValueOnce({ data: { total: 51 } } as any)
      .mockResolvedValueOnce({
        data: { notifications: [{ id: "2" }], total: 51 },
      } as any)
      .mockResolvedValueOnce({ data: { total: 50 } } as any);

    const store = NotificationsStore();
    await store.loadNotifications();
    await store.loadNotifications(true);

    expect(mockedAxios.get.mock.calls[0]![0]).toContain("limit=50&offset=0");
    expect(mockedAxios.get.mock.calls[2]![0]).toContain("limit=50&offset=1");
    expect(store.notifications.map((item) => item.id)).toEqual(["1", "2"]);
    expect(store.total).toBe(51);
    expect(store.unreadCount).toBe(50);
  });

  it("keeps the newest source/read filters when older list requests finish later", async () => {
    const requests: Array<{
      url: string;
      response: ReturnType<typeof deferred<{ data: any }>>;
    }> = [];
    mockedAxios.get.mockImplementation((url) => {
      const response = deferred<{ data: any }>();
      requests.push({ url: String(url), response });
      return response.promise as any;
    });

    const store = NotificationsStore();
    const initialLoad = store.loadNotifications();
    await waitFor(() => requests.length === 1);
    const sourceChange = store.setSourceFilter("build");
    const readChange = store.setReadFilter("all");
    await waitFor(() => requests.length === 3);

    expect(requests[2]!.url).toContain("read=all");
    expect(requests[2]!.url).toContain("source=build");
    requests[2]!.response.resolve({
      data: { notifications: [{ id: "new-filter" }], total: 1 },
    });
    await waitFor(() => requests.length === 4);
    requests[3]!.response.resolve({ data: { total: 1 } });
    await readChange;
    requests[1]!.response.resolve({
      data: { notifications: [{ id: "stale-filter" }], total: 1 },
    });
    requests[0]!.response.resolve({
      data: { notifications: [{ id: "initial" }], total: 1 },
    });
    await Promise.all([initialLoad, sourceChange]);

    expect(store.notifications.map((item) => item.id)).toEqual(["new-filter"]);
    expect(store.sourceFilter).toBe("build");
    expect(store.readFilter).toBe("all");
  });

  it("updates an item's read state without reloading the filtered list", async () => {
    mockedAxios.put.mockResolvedValueOnce({} as any);
    const store = NotificationsStore();
    store.notifications = [{ id: "1", read: false }];
    store.unreadCount = 2;

    await store.markRead("1", true);

    expect(store.notifications).toEqual([{ id: "1", read: true }]);
    expect(store.unreadCount).toBe(1);
    expect(mockedAxios.put).toHaveBeenCalledWith(
      "/api/notifications/1/read",
      { read: true },
      expect.anything(),
    );
    expect(mockedAxios.get).not.toHaveBeenCalled();
  });

  it("keeps visible items after marking all read and refreshes only the unread count", async () => {
    mockedAxios.put.mockResolvedValueOnce({ data: { updated: 2 } } as any);
    mockedAxios.get.mockResolvedValueOnce({ data: { total: 0 } } as any);
    const store = NotificationsStore();
    store.notifications = [
      { id: "1", read: false },
      { id: "2", read: false },
    ];
    store.unreadCount = 2;
    store.readFilter = "all";

    await store.markAllRead();

    expect(store.notifications).toEqual([
      { id: "1", read: true },
      { id: "2", read: true },
    ]);
    expect(store.unreadCount).toBe(0);
    expect(mockedAxios.put).toHaveBeenCalledWith(
      "/api/notifications/read-all?read=all",
      {},
      expect.anything(),
    );
    expect(mockedAxios.get).toHaveBeenCalledTimes(1);
    expect(mockedAxios.get.mock.calls[0]![0]).toBe(
      "/api/notifications/unread-count",
    );
  });

  it("uses the bulk update count for the unread badge without fetching the list", async () => {
    mockedAxios.put.mockResolvedValueOnce({ data: { updated: 2 } } as any);
    const store = NotificationsStore();
    store.notifications = [
      { id: "1", read: false },
      { id: "2", read: false },
    ];
    store.unreadCount = 3;

    await store.markAllRead();

    expect(store.notifications.every((item) => item.read)).toBe(true);
    expect(store.unreadCount).toBe(1);
    expect(mockedAxios.get).not.toHaveBeenCalled();
  });

  it("deletes notifications matching the default unread filter and reloads the list", async () => {
    mockedAxios.delete.mockResolvedValueOnce({} as any);
    mockedAxios.get
      .mockResolvedValueOnce({ data: { notifications: [], total: 0 } } as any)
      .mockResolvedValueOnce({ data: { total: 0 } } as any);
    const store = NotificationsStore();
    store.notifications = [{ id: "1" }];
    store.total = 1;
    store.unreadCount = 1;

    await store.deleteAll();

    expect(mockedAxios.delete).toHaveBeenCalledWith(
      "/api/notifications?read=unread",
      expect.anything(),
    );
    expect(mockedAxios.get.mock.calls[0]![0]).toBe(
      "/api/notifications?limit=50&offset=0&read=unread",
    );
    expect(store.notifications).toEqual([]);
    expect(store.total).toBe(0);
    expect(store.unreadCount).toBe(0);
  });

  it("fetches a notification for a deep link and prepends it when missing", async () => {
    mockedAxios.get.mockResolvedValueOnce({
      data: { id: "deep", title: "Deep link", read: false },
    } as any);
    const store = NotificationsStore();
    store.notifications = [{ id: "1" }];
    store.total = 1;

    const notification = await store.ensureNotificationVisible("deep");

    expect(mockedAxios.get).toHaveBeenCalledWith(
      "/api/notifications/deep",
      expect.anything(),
    );
    expect(notification).toEqual({ id: "deep", title: "Deep link", read: false });
    expect(store.notifications.map((item) => item.id)).toEqual(["deep", "1"]);
    expect(store.total).toBe(2);
  });

  it("does not duplicate a notification that is already visible", async () => {
    const store = NotificationsStore();
    store.notifications = [{ id: "1", read: false }];
    store.total = 1;

    const notification = await store.ensureNotificationVisible("1");

    expect(notification).toEqual({ id: "1", read: false });
    expect(store.notifications).toHaveLength(1);
    expect(mockedAxios.get).not.toHaveBeenCalled();
    expect(store.total).toBe(1);
  });

  it("returns null when the single-notification fetch fails", async () => {
    mockedAxios.get.mockRejectedValueOnce(new Error("request failed"));
    const consoleError = vi
      .spyOn(console, "error")
      .mockImplementation(() => {});
    const store = NotificationsStore();

    expect(await store.ensureNotificationVisible("missing")).toBeNull();
    expect(store.notifications).toEqual([]);
    expect(store.total).toBe(0);
    consoleError.mockRestore();
  });

  it("scopes delete-all to the current read and source filters and reflects the reload", async () => {
    mockedAxios.delete.mockResolvedValueOnce({} as any);
    mockedAxios.get
      .mockResolvedValueOnce({
        data: { notifications: [{ id: "2" }], total: 1 },
      } as any)
      .mockResolvedValueOnce({ data: { total: 1 } } as any);
    const store = NotificationsStore();
    store.notifications = [{ id: "1" }];
    store.total = 2;
    store.unreadCount = 1;
    store.readFilter = "all";
    store.sourceFilter = "build";

    await store.deleteAll();

    expect(mockedAxios.delete).toHaveBeenCalledWith(
      "/api/notifications?read=all&source=build",
      expect.anything(),
    );
    expect(store.notifications.map((item) => item.id)).toEqual(["2"]);
    expect(store.total).toBe(1);
    expect(store.unreadCount).toBe(1);
  });

  it("includes the severity and search filters in the list URL and omits them when empty", async () => {
    mockedAxios.get
      .mockResolvedValueOnce({
        data: { notifications: [{ id: "1" }], total: 1 },
      } as any)
      .mockResolvedValueOnce({ data: { total: 0 } } as any)
      .mockResolvedValueOnce({
        data: { notifications: [], total: 0 },
      } as any)
      .mockResolvedValueOnce({ data: { total: 0 } } as any)
      .mockResolvedValueOnce({
        data: { notifications: [], total: 0 },
      } as any)
      .mockResolvedValueOnce({ data: { total: 0 } } as any);

    const store = NotificationsStore();
    await store.loadNotifications();
    expect(mockedAxios.get.mock.calls[0]![0]).not.toContain("severity=");
    expect(mockedAxios.get.mock.calls[0]![0]).not.toContain("q=");

    await store.setSeverityFilter("error");
    expect(mockedAxios.get.mock.calls[2]![0]).toContain("severity=error");
    expect(mockedAxios.get.mock.calls[2]![0]).not.toContain("q=");

    await store.setSearchQuery("  100%  ");
    expect(store.searchQuery).toBe("100%");
    expect(mockedAxios.get.mock.calls[4]![0]).toContain(
      "severity=error&q=100%25",
    );
  });

  it("populates sources and per-source unread counts", async () => {
    mockedAxios.get.mockResolvedValueOnce({
      data: {
        sources: ["build", "deploy"],
        unreadCounts: { build: 3, deploy: 0 },
      },
    } as any);
    const store = NotificationsStore();

    await store.loadSources();

    expect(mockedAxios.get).toHaveBeenCalledWith(
      "/api/notifications/sources",
      expect.anything(),
    );
    expect(store.sources).toEqual(["build", "deploy"]);
    expect(store.sourceUnreadCounts).toEqual({ build: 3, deploy: 0 });
  });

  it("scopes mark-all-read and delete-all to the severity and search filters", async () => {
    mockedAxios.put.mockResolvedValueOnce({ data: { updated: 0 } } as any);
    mockedAxios.get.mockResolvedValueOnce({ data: { total: 0 } } as any);
    const store = NotificationsStore();
    store.readFilter = "all";
    store.severityFilter = "error";
    store.searchQuery = "disk";

    await store.markAllRead();

    expect(mockedAxios.put).toHaveBeenCalledWith(
      "/api/notifications/read-all?read=all&severity=error&q=disk",
      {},
      expect.anything(),
    );

    setActivePinia(createPinia());
    const deleteStore = NotificationsStore();
    deleteStore.readFilter = "all";
    deleteStore.severityFilter = "warning";
    mockedAxios.delete.mockResolvedValueOnce({} as any);
    mockedAxios.get
      .mockResolvedValueOnce({ data: { notifications: [], total: 0 } } as any)
      .mockResolvedValueOnce({ data: { total: 0 } } as any);

    await deleteStore.deleteAll();

    expect(mockedAxios.delete).toHaveBeenCalledWith(
      "/api/notifications?read=all&severity=warning",
      expect.anything(),
    );
  });

  it("loads full detail on demand and merges it into the list item", async () => {
    mockedAxios.get.mockResolvedValueOnce({
      data: { id: "1", body: "full body", data: '{"a":"b"}' },
    } as any);
    const store = NotificationsStore();
    store.notifications = [{ id: "1", excerpt: "full…", hasDetail: true }];

    const loaded = await store.loadNotificationDetail("1");

    expect(mockedAxios.get).toHaveBeenCalledWith(
      "/api/notifications/1",
      expect.anything(),
    );
    expect(loaded.body).toBe("full body");
    expect(loaded.data).toBe('{"a":"b"}');
    expect(store.notifications[0]!.body).toBe("full body");
  });

  it("does not refetch a detail that is already loaded", async () => {
    const store = NotificationsStore();
    store.notifications = [{ id: "1", body: "already" }];

    const loaded = await store.loadNotificationDetail("1");

    expect(loaded).toEqual({ id: "1", body: "already" });
    expect(mockedAxios.get).not.toHaveBeenCalled();
  });

  it("returns the fetched record when the item is not in the list", async () => {
    mockedAxios.get.mockResolvedValueOnce({
      data: { id: "x", body: "body" },
    } as any);
    const store = NotificationsStore();

    expect(await store.loadNotificationDetail("x")).toEqual({
      id: "x",
      body: "body",
    });
  });

  it("does not poll the count while the document is hidden", async () => {
    (globalThis as any).document = { visibilityState: "hidden" };
    try {
      const store = NotificationsStore();
      await store.pollUnread();
      expect(mockedAxios.get).not.toHaveBeenCalled();
    } finally {
      delete (globalThis as any).document;
    }
  });

  it("polls only the count when the list is not active", async () => {
    mockedAxios.get.mockResolvedValueOnce({ data: { total: 4 } } as any);
    const store = NotificationsStore();
    store.unreadCount = 4;

    await store.pollUnread();

    expect(mockedAxios.get).toHaveBeenCalledTimes(1);
    expect(mockedAxios.get.mock.calls[0]![0]).toBe(
      "/api/notifications/unread-count",
    );
  });

  it("refreshes sources and list when the badge changes on an active list", async () => {
    mockedAxios.get
      .mockResolvedValueOnce({ data: { total: 5 } } as any) // unread-count
      .mockResolvedValueOnce({
        data: { sources: ["a"], unreadCounts: { a: 5 } },
      } as any) // sources
      .mockResolvedValueOnce({
        data: { notifications: [{ id: "1" }], total: 1 },
      } as any) // list
      .mockResolvedValueOnce({ data: { total: 5 } } as any); // list reload unread count
    const store = NotificationsStore();
    store.listActive = true;
    store.unreadCount = 4;

    await store.pollUnread();

    const urls = mockedAxios.get.mock.calls.map((call) => call[0]);
    expect(urls[0]).toBe("/api/notifications/unread-count");
    expect(urls[1]).toBe("/api/notifications/sources");
    expect(urls[2]).toContain("/api/notifications?limit=50");
  });

  it("starts at most one polling interval however many times it is started", async () => {
    vi.useFakeTimers();
    (globalThis as any).window = globalThis;
    const store = NotificationsStore();
    try {
      mockedAxios.get.mockResolvedValue({ data: { total: 0 } } as any);

      store.startUnreadPolling(60000);
      store.startUnreadPolling(60000); // ignored: one shared poller
      await vi.advanceTimersByTimeAsync(60000);

      expect(mockedAxios.get).toHaveBeenCalledTimes(1);
      expect(mockedAxios.get.mock.calls[0]![0]).toBe(
        "/api/notifications/unread-count",
      );

      store.stopUnreadPolling();
      await vi.advanceTimersByTimeAsync(120000);
      expect(mockedAxios.get).toHaveBeenCalledTimes(1);
    } finally {
      store.stopUnreadPolling();
      delete (globalThis as any).window;
      vi.useRealTimers();
    }
  });
});
