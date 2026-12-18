import { afterEach, describe, expect, it, vi } from "vitest";
import { createWebPasskeyProvider, PASSKEY_NAME } from "./sdk-providers-web-core";

interface CreateOptions {
  publicKey: { rp: { id: string; name: string }; user: { id: Uint8Array; name: string; displayName: string } };
}

/** A browser whose passkey prompt records what it was asked to create, then is dismissed (nothing is created). */
function stubBrowser() {
  const created: CreateOptions[] = [];
  vi.stubGlobal("window", { location: { hostname: "my.test" } });
  vi.stubGlobal("navigator", {
    credentials: {
      create: async (o: CreateOptions) => {
        created.push(o);
        const e = new Error("dismissed");
        e.name = "NotAllowedError";
        throw e;
      },
    },
  });
  return created;
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("web passkey provider: name", () => {
  it("every passkey the app registers is named \"My Cards\", never the SDK default", async () => {
    const created = stubBrowser();
    const passkeyProvider = createWebPasskeyProvider();
    // The device passkey (no user handle) and a synced backup passkey (a user handle the SDK supplies).
    await expect(passkeyProvider.register(new Uint8Array(32))).rejects.toMatchObject({ name: "NotAllowedError" });
    const handle = new Uint8Array(32).fill(1);
    await expect(passkeyProvider.register(new Uint8Array(32), { userHandle: handle })).rejects.toMatchObject({ name: "NotAllowedError" });
    expect(PASSKEY_NAME).toBe("My Cards");
    expect(created).toHaveLength(2);
    for (const o of created) {
      expect(o.publicKey.user.name).toBe("My Cards");
      expect(o.publicKey.user.displayName).toBe("My Cards");
      expect(o.publicKey.rp.name).toBe("My Cards");
    }
    expect(Array.from(created[1]?.publicKey.user.id ?? [])).toEqual(Array.from(handle));
  });
});
