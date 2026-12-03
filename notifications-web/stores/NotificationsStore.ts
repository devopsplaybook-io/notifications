import axios from "axios";
import { acceptHMRUpdate, defineStore } from "pinia";
import Config from "../services/Config";
import { AuthService } from "../services/AuthService";

// One shared 60 s unread poller for the whole app (Navigation + index page).
let unreadPollTimer: ReturnType<typeof setInterval> | null = null;

export const NotificationsStore = defineStore("NotificationsStore", {
  state: () => ({
    notifications: [] as any[],
    total: 0,
    sources: [] as string[],
    sourceUnreadCounts: {} as Record<string, number>,
    sourceFilter: "",
    readFilter: "unread",
    severityFilter: "",
    searchQuery: "",
    loading: false,
    loaded: false,
    unreadCount: 0,
    requestId: 0,
    listActive: false,
  }),

  actions: {
    async loadNotifications(append = false): Promise<void> {
      if (append && (this.loading || this.notifications.length >= this.total)) {
        return;
      }
      const requestId = ++this.requestId;
      this.loading = true;
      try {
        const headers = await AuthService.getAuthHeader();
        const offset = append ? this.notifications.length : 0;
        let url = `${(await Config.get()).SERVER_URL}/notifications?limit=50&offset=${offset}&read=${this.readFilter}`;
        if (this.sourceFilter) {
          url += `&source=${encodeURIComponent(this.sourceFilter)}`;
        }
        if (this.severityFilter) {
          url += `&severity=${encodeURIComponent(this.severityFilter)}`;
        }
        if (this.searchQuery) {
          url += `&q=${encodeURIComponent(this.searchQuery)}`;
        }
        const res = await axios.get(url, headers);
        if (requestId !== this.requestId) return;
        this.notifications = append
          ? [
              ...this.notifications,
              ...res.data.notifications.filter(
                (item: any) =>
                  !this.notifications.some((current: any) => current.id === item.id),
              ),
            ]
          : res.data.notifications;
        this.total = res.data.total;
        this.loaded = true;
        await this.loadUnreadCount();
      } catch (err) {
        if (requestId === this.requestId) {
          console.error("Failed to load notifications", err);
        }
      } finally {
        if (requestId === this.requestId) {
          this.loading = false;
        }
      }
    },

    async loadUnreadCount(): Promise<void> {
      try {
        const headers = await AuthService.getAuthHeader();
        const res = await axios.get(
          `${(await Config.get()).SERVER_URL}/notifications/unread-count`,
          headers,
        );
        this.unreadCount = res.data.total;
      } catch (err) {
        console.error("Failed to load unread notification count", err);
      }
    },

    setListActive(active: boolean): void {
      this.listActive = active;
    },

    // Idempotent: a second start (e.g. Navigation + the index page) reuses the
    // single existing interval so only one poll loop ever runs.
    startUnreadPolling(intervalMs = 60000): void {
      if (typeof window === "undefined" || unreadPollTimer !== null) {
        return;
      }
      unreadPollTimer = setInterval(() => void this.pollUnread(), intervalMs);
    },

    stopUnreadPolling(): void {
      if (unreadPollTimer !== null) {
        clearInterval(unreadPollTimer);
        unreadPollTimer = null;
      }
    },

    async pollUnread(): Promise<void> {
      if (typeof document !== "undefined" && document.visibilityState !== "visible") {
        return;
      }
      const before = this.unreadCount;
      await this.loadUnreadCount();
      if (this.listActive && this.unreadCount !== before) {
        // The index page is open: refresh the visible list when the badge moved.
        await Promise.all([this.loadSources(), this.loadNotifications()]);
      }
    },

    async loadSources(): Promise<void> {
      try {
        const headers = await AuthService.getAuthHeader();
        const res = await axios.get(
          `${(await Config.get()).SERVER_URL}/notifications/sources`,
          headers,
        );
        this.sources = res.data.sources;
        this.sourceUnreadCounts = res.data.unreadCounts ?? {};
      } catch (err) {
        console.error("Failed to load notification sources", err);
      }
    },

    async getNotification(id: string): Promise<any | null> {
      try {
        const headers = await AuthService.getAuthHeader();
        const res = await axios.get(
          `${(await Config.get()).SERVER_URL}/notifications/${id}`,
          headers,
        );
        return res.data;
      } catch (err) {
        console.error("Failed to load notification", err);
        return null;
      }
    },

    /**
     * Fetch the full record (body/data) for a list item on demand. Returns the
     * existing item after merging the detail, or the fetched record when the
     * item is not in the list; null on failure.
     */
    async loadNotificationDetail(id: string): Promise<any | null> {
      const existing = this.notifications.find((item) => item.id === id);
      if (existing && typeof existing.body === "string") {
        return existing;
      }
      const detail = await this.getNotification(id);
      if (!detail) {
        return null;
      }
      if (existing) {
        Object.assign(existing, detail);
        return existing;
      }
      return detail;
    },

    async ensureNotificationVisible(id: string): Promise<any | null> {
      const existing = this.notifications.find((item) => item.id === id);
      if (existing) {
        return existing;
      }
      const notification = await this.getNotification(id);
      if (!notification) {
        return null;
      }
      this.notifications.unshift(notification);
      this.total += 1;
      return notification;
    },

    async setSourceFilter(source: string): Promise<void> {
      this.sourceFilter = source;
      await this.loadNotifications();
    },

    async setReadFilter(read: string): Promise<void> {
      this.readFilter = read;
      await this.loadNotifications();
    },

    async setSeverityFilter(severity: string): Promise<void> {
      this.severityFilter = severity;
      await this.loadNotifications();
    },

    async setSearchQuery(query: string): Promise<void> {
      this.searchQuery = query.trim();
      await this.loadNotifications();
    },

    async markRead(id: string, read: boolean): Promise<void> {
      try {
        const headers = await AuthService.getAuthHeader();
        await axios.put(
          `${(await Config.get()).SERVER_URL}/notifications/${id}/read`,
          { read },
          headers,
        );
        const notification = this.notifications.find((item) => item.id === id);
        if (notification && notification.read !== read) {
          this.unreadCount += read ? -1 : 1;
          notification.read = read;
        }
      } catch (err) {
        console.error("Failed to update notification read state", err);
      }
    },

    async markAllRead(): Promise<void> {
      try {
        const headers = await AuthService.getAuthHeader();
        let url = `${(await Config.get()).SERVER_URL}/notifications/read-all?read=${this.readFilter}`;
        if (this.sourceFilter) {
          url += `&source=${encodeURIComponent(this.sourceFilter)}`;
        }
        if (this.severityFilter) {
          url += `&severity=${encodeURIComponent(this.severityFilter)}`;
        }
        if (this.searchQuery) {
          url += `&q=${encodeURIComponent(this.searchQuery)}`;
        }
        const res = await axios.put(url, {}, headers);
        this.notifications.forEach((notification) => {
          notification.read = true;
        });
        if (this.readFilter === "unread") {
          this.unreadCount = Math.max(0, this.unreadCount - res.data.updated);
        } else {
          await this.loadUnreadCount();
        }
      } catch (err) {
        console.error("Failed to mark notifications as read", err);
      }
    },

    async deleteNotification(id: string): Promise<void> {
      try {
        const headers = await AuthService.getAuthHeader();
        await axios.delete(
          `${(await Config.get()).SERVER_URL}/notifications/${id}`,
          headers,
        );
        await this.loadNotifications();
      } catch (err) {
        console.error("Failed to delete notification", err);
      }
    },

    async deleteAll(): Promise<void> {
      try {
        const headers = await AuthService.getAuthHeader();
        let url = `${(await Config.get()).SERVER_URL}/notifications?read=${this.readFilter}`;
        if (this.sourceFilter) {
          url += `&source=${encodeURIComponent(this.sourceFilter)}`;
        }
        if (this.severityFilter) {
          url += `&severity=${encodeURIComponent(this.severityFilter)}`;
        }
        if (this.searchQuery) {
          url += `&q=${encodeURIComponent(this.searchQuery)}`;
        }
        await axios.delete(url, headers);
        await this.loadNotifications();
      } catch (err) {
        console.error("Failed to delete notifications", err);
      }
    },
  },
});

if (import.meta.hot) {
  import.meta.hot.accept(acceptHMRUpdate(NotificationsStore, import.meta.hot));
}
