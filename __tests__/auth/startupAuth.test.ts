import { afterEach, beforeEach, describe, expect, jest, test } from "@jest/globals";
import { requestUrl, type RequestUrlParam, type RequestUrlResponse } from "obsidian";
import { AuthSession, type AuthSettings } from "../../src/AuthSession";
import { SystemClock } from "../../src/Clock";
import type { RelayOnPremSettings } from "../../src/RelayOnPremConfig";
import { Settings, SettingsScope } from "../../src/SettingsPersistence";
import { TenantRegistry, type TenantSettings } from "../../src/TenantRegistry";
import { getAuthStore } from "../../src/auth/RelayOnPremAuthStore";

// Mock the HTTP boundary so a request can remain pending indefinitely.
const request = requestUrl as unknown as jest.MockedFunction<
	(params: RequestUrlParam) => Promise<RequestUrlResponse>
>;
const appId = "startup-auth-test";
const servers = ["offline", "healthy"].map((id) => ({
	id,
	name: id,
	controlPlaneUrl: `https://${id}.example.test`,
	isValidated: true,
}));

function response(status: number, body: unknown) {
	const text = JSON.stringify(body);
	return {
		status,
		headers: { "content-type": "application/json" },
		arrayBuffer: new TextEncoder().encode(text).buffer,
		json: body,
		text,
	};
}

function saveSession(id: string, expiresAt: number) {
	getAuthStore(appId).persist(id, {
		user: { id, email: `${id}@example.test` },
		token: `old-access-${id}`,
		refreshToken: `old-refresh-${id}`,
		expiresAt,
	});
}

async function createSession() {
	const settings = new Settings<unknown>(
		{ loadData: async () => null, saveData: async () => undefined },
		{ login: {}, tenants: {} },
	);
	await settings.hydrate();
	return new AuthSession(
		appId,
		async () => undefined,
		new SystemClock(),
		() => undefined,
		new SettingsScope<AuthSettings>(settings, "login"),
		new TenantRegistry(new SettingsScope<TenantSettings>(settings, "tenants")),
		{ enabled: true, defaultServerId: "offline", servers } satisfies RelayOnPremSettings,
	);
}

const renewed = { access_token: "renewed-access", refresh_token: "rotated-refresh", expires_in: 3600 };
const user = { id: "user", email: "user@example.test" };

describe("restored on-prem sessions", () => {
	beforeEach(() => {
		jest.useFakeTimers();
		request.mockReset();
		getAuthStore(appId).clearAll();
	});

	afterEach(() => { jest.useRealTimers(); });

	test("restores both servers locally before network work and renews the healthy server independently", async () => {
		for (const server of servers) saveSession(server.id, Date.now() - 1);
		request.mockImplementation(({ url }) => {
			if (url.includes("offline.")) return new Promise(() => {});
			return Promise.resolve(response(200, url.endsWith("/refresh") ? renewed : user));
		});
		const session = await createSession();
		let restored = false;
		void session.waitForRestore().then(() => { restored = true; });
		await jest.advanceTimersByTimeAsync(0);
		expect(restored).toBe(true);
		expect(request).not.toHaveBeenCalled();
		expect(session.isAuthenticated).toBe(true);
		expect(session.isLoggedInToServer("healthy")).toBe(true);

		session.refreshRestoredSessions();
		const healthy = session.getAuthProviderForServer("healthy")!;
		const offline = session.getAuthProviderForServer("offline")!;
		await expect(healthy.getValidToken()).resolves.toBe("renewed-access");
		expect(request.mock.calls.filter(([{ url }]) => url.includes("offline."))).toHaveLength(1);
		const connectionToken = offline.getValidToken();
		await jest.advanceTimersByTimeAsync(5000);
		await expect(connectionToken).resolves.toBeUndefined();
		expect(getAuthStore(appId).load("offline")?.refreshToken).toBe("old-refresh-offline");
		await expect(offline.getValidToken()).resolves.toBeUndefined();
		expect(request.mock.calls.filter(([{ url }]) => url.includes("offline."))).toHaveLength(1);
		await jest.advanceTimersByTimeAsync(1000);
		request.mockResolvedValueOnce(response(200, renewed)).mockResolvedValueOnce(response(200, user));
		await expect(offline.getValidToken()).resolves.toBe("renewed-access");
		session.shutdown();
	});

	test.each(["refresh", "me"])("times out a hung /%s and keeps the usable refresh token", async (path) => {
		saveSession("offline", Date.now() + 3_600_000);
		request.mockImplementation(({ url }) => url.endsWith(`/${path}`)
			? new Promise(() => {})
			: Promise.resolve(response(200, renewed)));
		const session = await createSession();
		const provider = session.getAuthProviderForServer("offline")!;
		let failure: unknown;
		void provider.refreshToken().catch((error: unknown) => { failure = error; });
		await jest.advanceTimersByTimeAsync(5000);
		expect(failure).toMatchObject({ name: "TimeoutError" });
		expect(getAuthStore(appId).load("offline")?.refreshToken)
			.toBe(path === "refresh" ? "old-refresh-offline" : "rotated-refresh");
		expect(provider.isLoggedIn()).toBe(true);
	});

	test("shares one flight and backs off per server after 503 and network failures, then resets on success", async () => {
		saveSession("offline", Date.now() + 3_600_000);
		saveSession("healthy", Date.now() + 3_600_000);
		const session = await createSession();
		const offline = session.getAuthProviderForServer("offline")!;
		const healthy = session.getAuthProviderForServer("healthy")!;
		request.mockResolvedValueOnce(response(503, {}));
		const first = await Promise.allSettled([offline.refreshToken(), offline.refreshToken(), offline.refreshToken()]);
		expect(first.map(({ status }) => status)).toEqual(["rejected", "rejected", "rejected"]);
		expect(request).toHaveBeenCalledTimes(1);

		request.mockResolvedValueOnce(response(200, renewed)).mockResolvedValueOnce(response(200, user));
		await expect(healthy.refreshToken()).resolves.toMatchObject({ token: { token: "renewed-access" } });
		await jest.advanceTimersByTimeAsync(999);
		await expect(offline.refreshToken()).rejects.toThrow();
		expect(request).toHaveBeenCalledTimes(3);

		await jest.advanceTimersByTimeAsync(1);
		request.mockRejectedValueOnce(new Error("network error"));
		await expect(offline.refreshToken()).rejects.toThrow();
		await jest.advanceTimersByTimeAsync(1999);
		await expect(offline.refreshToken()).rejects.toThrow();
		expect(request).toHaveBeenCalledTimes(4);

		await jest.advanceTimersByTimeAsync(1);
		request.mockResolvedValueOnce(response(200, renewed)).mockResolvedValueOnce(response(200, user));
		await expect(offline.refreshToken()).resolves.toMatchObject({ token: { token: "renewed-access" } });
		request.mockResolvedValueOnce(response(503, {}));
		await expect(offline.refreshToken()).rejects.toThrow();
		await jest.advanceTimersByTimeAsync(1000);
		request.mockResolvedValueOnce(response(200, renewed)).mockResolvedValueOnce(response(200, user));
		await expect(offline.refreshToken()).resolves.toMatchObject({ token: { token: "renewed-access" } });
		expect(request).toHaveBeenCalledTimes(9);
	});

	test("password login resets an outstanding refresh backoff", async () => {
		saveSession("offline", Date.now() + 3_600_000);
		const session = await createSession();
		const provider = session.getAuthProviderForServer("offline")!;
		request.mockResolvedValueOnce(response(503, {}));
		await expect(provider.refreshToken()).rejects.toThrow();
		request.mockResolvedValueOnce(response(200, renewed)).mockResolvedValueOnce(response(200, user));
		await provider.loginWithPassword(user.email, "password");
		request.mockResolvedValueOnce(response(200, renewed)).mockResolvedValueOnce(response(200, user));
		await expect(provider.refreshToken()).resolves.toMatchObject({ token: { token: "renewed-access" } });
		expect(request.mock.calls[3][0].body).toBe(JSON.stringify({ refresh_token: "rotated-refresh" }));
	});
});
