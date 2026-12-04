import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  SUBSCRIPTION_STORAGE_KEY,
  loadSubscription,
  parseSubscription
} from "./subscription";

describe("parseSubscription", () => {
  it("treats a missing key as undeclared", () => {
    expect(parseSubscription(null)).toBe("undeclared");
  });

  it("reads the stored boolean", () => {
    expect(parseSubscription("true")).toBe("subscribed");
    expect(parseSubscription("false")).toBe("undeclared");
  });

  it.each(["garbage", "1", '"true"', "null", "[]"])(
    "treats an illegal persisted value (%s) as unknown",
    (raw) => {
      expect(parseSubscription(raw)).toBe("unknown");
    }
  );
});

describe("loadSubscription", () => {
  it("reads the value from storage when present", () => {
    expect(loadSubscription({ getItem: () => "true" })).toBe("subscribed");
    expect(loadSubscription({ getItem: () => null })).toBe("undeclared");
  });

  it("returns unknown when storage itself cannot be read", () => {
    expect(
      loadSubscription({
        getItem: () => {
          throw new Error("storage unavailable");
        }
      })
    ).toBe("unknown");
  });
});

describe("subscription store", () => {
  beforeEach(() => {
    localStorage.clear();
    vi.resetModules();
  });

  async function store() {
    return import("./subscription");
  }

  it("defaults to undeclared without writing anything", async () => {
    const { getSubscription } = await store();
    expect(getSubscription()).toBe("undeclared");
    expect(localStorage.getItem(SUBSCRIPTION_STORAGE_KEY)).toBeNull();
  });

  it("persists subscribed and removes the key when switched back", async () => {
    const { getSubscription, isSubscriptionPersisted, setSubscription } = await store();
    expect(setSubscription(true)).toBe("subscribed");
    expect(getSubscription()).toBe("subscribed");
    expect(localStorage.getItem(SUBSCRIPTION_STORAGE_KEY)).toBe("true");
    expect(isSubscriptionPersisted()).toBe(true);

    expect(setSubscription(false)).toBe("undeclared");
    expect(localStorage.getItem(SUBSCRIPTION_STORAGE_KEY)).toBeNull();
  });

  it("keeps the in-memory state when storage rejects the write", async () => {
    const { getSubscription, isSubscriptionPersisted, setSubscription } = await store();
    const setItem = vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new Error("read-only storage");
    });
    try {
      expect(setSubscription(true)).toBe("subscribed");
      expect(getSubscription()).toBe("subscribed");
      expect(isSubscriptionPersisted()).toBe(false);
    } finally {
      setItem.mockRestore();
    }
  });
});
