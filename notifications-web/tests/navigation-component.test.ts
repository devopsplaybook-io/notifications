// @vitest-environment happy-dom
import { flushPromises, mount } from "@vue/test-utils";
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../services/Config", () => ({
  default: { get: vi.fn().mockResolvedValue({ SERVER_URL: "/api" }) },
}));

import Navigation from "../components/Navigation.vue";

// Nuxt auto-imports these stores in the app; provide minimal fakes as globals
// so the component under test resolves them the same way it does at runtime.
const authStore = {
  isAuthenticated: false,
  ensureAuthenticated: vi.fn().mockResolvedValue(false),
};
const notesStore = {
  unreadCount: 0,
  loadUnreadCount: vi.fn(),
  startUnreadPolling: vi.fn(),
};
(globalThis as any).AuthenticationStore = () => authStore;
(globalThis as any).NotificationsStore = () => notesStore;

function mountNavigation() {
  return mount(Navigation, {
    global: {
      mocks: { $route: { fullPath: "/" } },
      stubs: { NuxtLink: true },
    },
  });
}

describe("navigation component", () => {
  beforeEach(() => {
    localStorage.clear();
    document.documentElement.removeAttribute("data-theme");
    vi.clearAllMocks();
    authStore.ensureAuthenticated.mockResolvedValue(false);
  });

  it("starts the shared unread poller once when authenticated", async () => {
    authStore.ensureAuthenticated.mockResolvedValue(true);

    mountNavigation();
    await flushPromises();

    expect(notesStore.loadUnreadCount).toHaveBeenCalledTimes(1);
    expect(notesStore.startUnreadPolling).toHaveBeenCalledTimes(1);
  });

  it("mounts without reference errors and applies the saved theme", async () => {
    localStorage.setItem("UI_THEME", "dark");

    const wrapper = mountNavigation();
    await flushPromises();

    expect(wrapper.exists()).toBe(true);
    expect(document.documentElement.getAttribute("data-theme")).toBe("dark");
  });

  it("falls back to the system theme when nothing is stored", async () => {
    vi.stubGlobal("matchMedia", vi.fn(() => ({ matches: true })));

    mountNavigation();
    await flushPromises();

    expect(document.documentElement.getAttribute("data-theme")).toBe("dark");
    vi.unstubAllGlobals();
  });
});
