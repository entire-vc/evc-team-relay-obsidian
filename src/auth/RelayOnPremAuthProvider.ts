/**
 * Relay On-Premise Authentication Provider
 *
 * This provider implements authentication against the relay-onprem control plane.
 * It replaces PocketBase authentication with custom JWT-based authentication.
 * Supports multiple servers with independent authentication state.
 */

import { platformFetch } from "../platformFetch";
import { namedLogger } from "../logging";
import { RelayHttpError } from "../relayRequestErrors";
import type { IAuthProvider, AuthUser, AuthResponse } from "./IAuthProvider";
import { getAuthStore, type RelayOnPremAuthStore } from "./RelayOnPremAuthStore";

interface LoginRequest {
	email: string;
	password: string;
}

interface LoginResponse {
	access_token: string;
	token_type: "bearer";
	refresh_token?: string;
	expires_in?: number;
}

interface RefreshTokenResponse {
	access_token: string;
	refresh_token: string;
	expires_in: number;
}

interface MeResponse {
	id: string;
	email: string;
	name?: string;
	is_admin: boolean;
	created_at: string;
}

export interface RelayOnPremAuthConfig {
	controlPlaneUrl: string;
	appId: string;
	serverId: string;
	/**
	 * called when a background token refresh discovers the refresh
	 * token itself was rejected (401/403) — the session is truly dead, not
	 * just momentarily network-flaky. This provider only owns its own
	 * internal auth state; it has no visibility into AuthSession's
	 * separate `user` field or its listeners, so the owner (AuthSession,
	 * via MultiServerAuthManager) must be told explicitly to reset and
	 * surface a re-login prompt instead of silently going stale.
	 */
	onSessionExpired?: () => void;
	/** Called after a background refresh renewed this server's session. */
	onTokenRefreshed?: () => void;
}

const REFRESH_TIMEOUT_MS = 5000;
const INITIAL_REFRESH_BACKOFF_MS = 1000;
const MAX_REFRESH_BACKOFF_MS = 60_000;

export class RelayOnPremAuthProvider implements IAuthProvider {
	private log = namedLogger("[RelayOnPremAuth]");
	private user?: AuthUser;
	private token?: string;
	private tokenExpiresAt: number = 0;
	private storedRefreshToken?: string;
	private authStore: RelayOnPremAuthStore;
	private serverId: string;
	private restorePromise?: Promise<void>;
	private normalizedUrl: string;
	private refreshInProgress?: { promise: Promise<AuthResponse>; controller: AbortController };
	private refreshFailure?: { error: unknown; delay: number; retryAt: number };
	private disposed = false;
	private _restored = false;

	constructor(private config: RelayOnPremAuthConfig) {
		this.serverId = config.serverId;
		// Normalize URL - remove trailing slashes to prevent double-slash issues
		this.normalizedUrl = config.controlPlaneUrl.replace(/\/+$/, "");
		// Use singleton AuthStore to prevent race conditions
		this.authStore = getAuthStore(config.appId);
		// Try to restore auth from local storage on init
		// Store promise so callers can await if needed
		this.restorePromise = this.restoreAuth();
	}

	/**
	 * Wait for auth restoration to complete.
	 * Useful for callers that need to ensure auth state is loaded before checking.
	 */
	async waitForRestore(): Promise<void> {
		if (this.restorePromise) {
			await this.restorePromise;
		}
	}

	/**
	 * Get the server ID this provider is associated with
	 */
	getServerId(): string {
		return this.serverId;
	}

	/**
	 * Get the normalized control-plane URL this provider is configured for.
	 */
	getControlPlaneUrl(): string {
		return this.normalizedUrl;
	}

	/** Restore only the device-local session. Network renewal runs separately. */
	private async restoreAuth(): Promise<void> {
		try {
			const authData = this.authStore.load(this.serverId);
			if (!authData) return;

			this.user = authData.user;
			this.token = authData.token;
			this.tokenExpiresAt = authData.expiresAt;
			this.storedRefreshToken = authData.refreshToken;
			if (!this.isTokenValid() && !this.storedRefreshToken) {
				this.clearAuth();
			}
		} finally {
			this._restored = true;
		}
	}

	private clearAuth(): void {
		this.user = undefined;
		this.token = undefined;
		this.tokenExpiresAt = 0;
		this.storedRefreshToken = undefined;
		this.authStore.evict(this.serverId);
	}

	/**
	 * Persist current authentication to local storage
	 */
	private persistAuth(): void {
		if (this.user && this.token && this.tokenExpiresAt) {
			this.authStore.persist(this.serverId, {
				user: this.user,
				token: this.token,
				expiresAt: this.tokenExpiresAt,
				refreshToken: this.storedRefreshToken,
			});
		}
	}

	isLoggedIn(): boolean {
		// Account is "logged in" if we have user info AND either a valid token
		// or a refresh token we can use to get a new access token.
		return !!this.user && (this.isTokenValid() || !!this.storedRefreshToken);
	}

	/**
	 * Whether the auth restore from local storage has completed.
	 */
	get restored(): boolean {
		return this._restored;
	}

	getCurrentUser(): AuthUser | undefined {
		return this.user;
	}

	getToken(): string | undefined {
		return this.token;
	}

	/** Get a usable access token without sending expired credentials. */
	async getValidToken(): Promise<string | undefined> {
		if (this.disposed) return undefined;
		if (this.isTokenValid()) return this.token;
		if (this.storedRefreshToken) {
			try {
				await this.refreshToken();
			} catch {
				// A temporary failure leaves the local session available for retry.
			}
		}
		// During the proactive renewal window the old access token can still be valid.
		return !this.disposed && Date.now() < this.tokenExpiresAt ? this.token : undefined;
	}

	private cancelRefresh(): void {
		this.refreshInProgress?.controller.abort();
		this.refreshInProgress = undefined;
		this.refreshFailure = undefined;
	}

	dispose(): void {
		this.disposed = true;
		this.cancelRefresh();
	}

	/**
	 * Decode JWT token to get expiration time
	 */
	private decodeToken(token: string): { exp?: number; sub?: string } {
		try {
			const [, payload] = token.split(".");
			const decoded = JSON.parse(atob(payload)) as { exp?: number; sub?: string };
			return decoded;
		} catch (error: unknown) {
			this.log("Failed to decode token:", error);
			return {};
		}
	}

	async loginWithPassword(email: string, password: string): Promise<AuthResponse> {
		const loginRequest: LoginRequest = { email, password };
		const loginResponse = await platformFetch(`${this.normalizedUrl}/v1/auth/login`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify(loginRequest),
		});
		if (!loginResponse.ok) {
			throw new Error(`Login failed: ${loginResponse.status} - ${await loginResponse.text()}`);
		}
		const loginData = await loginResponse.json() as LoginResponse;
		const token = loginData.access_token;
		const expiration = this.decodeToken(token).exp;
		const expiresAt = expiration ? expiration * 1000 : Date.now() + (loginData.expires_in || 3600) * 1000;

		const meResponse = await platformFetch(`${this.normalizedUrl}/v1/auth/me`, {
			method: "GET",
			headers: { Authorization: `Bearer ${token}` },
		});
		if (!meResponse.ok) throw new Error(`Failed to fetch user info: ${meResponse.status}`);
		const data = await meResponse.json() as MeResponse;
		const user = { id: data.id, email: data.email, name: data.name || data.email };
		this.applyLogin({ user, token: { token, expiresAt }, refreshToken: loginData.refresh_token });
		return { user, token: { token, expiresAt } };
	}

	private applyLogin(authResponse: AuthResponse): void {
		if (this.disposed) throw new Error("Auth provider is no longer active");
		this.cancelRefresh();
		this.user = authResponse.user;
		this.token = authResponse.token.token;
		this.tokenExpiresAt = authResponse.token.expiresAt;
		this.storedRefreshToken = authResponse.refreshToken;
		this.persistAuth();
	}

	async loginWithOAuth2(provider: string, signal?: AbortSignal): Promise<AuthResponse> {
		// Import dynamically to avoid circular dependencies
		const { OAuthHandler } = await import("./OAuthHandler");

		this.log(`Starting OAuth2 login with provider: ${provider}`);

		const oauthHandler = new OAuthHandler(this.normalizedUrl, this.serverId);

		try {
			// Prepare OAuth flow and open browser
			const authResponse = await oauthHandler.completeOAuthFlow(provider, (url: string) => {
				// Use window.open to open browser
				if (typeof window !== "undefined" && window.open) {
					window.open(url, "_blank");
				} else {
					throw new Error("Cannot open browser - window.open not available");
				}
			}, signal);

			this.applyLogin(authResponse);
			this.log(`OAuth2 login successful for ${this.user?.email}`);
			return authResponse;
		} finally {
			oauthHandler.destroy();
		}
	}

	refreshToken(): Promise<AuthResponse> {
		if (this.refreshInProgress) return this.refreshInProgress.promise;
		if (this.disposed || !this.token || !this.user) {
			return Promise.reject(new Error("No active session to refresh"));
		}
		if (this.refreshFailure && Date.now() < this.refreshFailure.retryAt) {
			return Promise.reject(this.refreshFailure.error);
		}

		const controller = new AbortController();
		const timerWindow = activeWindow;
		const timeout = timerWindow.setTimeout(() => {
			controller.abort(new DOMException("Token refresh timed out", "TimeoutError"));
		}, REFRESH_TIMEOUT_MS);
		const { token, user } = this;
		const promise = Promise.resolve()
			.then(() => this.performRefresh(token, user, controller))
			.finally(() => {
				timerWindow.clearTimeout(timeout);
				if (this.refreshInProgress?.controller === controller) this.refreshInProgress = undefined;
			});
		this.refreshInProgress = { promise, controller };
		return promise;
	}

	private async performRefresh(token: string, user: AuthUser, controller: AbortController): Promise<AuthResponse> {
		const { signal } = controller;
		const refreshToken = this.storedRefreshToken;
		try {
			signal.throwIfAborted();
			if (refreshToken) {
				const response = await platformFetch(`${this.normalizedUrl}/v1/auth/refresh`, {
					method: "POST",
					headers: { "Content-Type": "application/json" },
					body: JSON.stringify({ refresh_token: refreshToken }),
					signal,
				});
				if (!response.ok) throw new RelayHttpError(response.status, `Token refresh failed: ${response.status}`);

				const data = await response.json() as RefreshTokenResponse;
				signal.throwIfAborted();
				token = data.access_token;
				this.token = token;
				this.storedRefreshToken = data.refresh_token;
				this.tokenExpiresAt = Date.now() + data.expires_in * 1000;
				// The server may have invalidated the old refresh token already.
				// Save its replacement before the independent profile request.
				this.persistAuth();
			}

			const meResponse = await platformFetch(`${this.normalizedUrl}/v1/auth/me`, {
				method: "GET",
				headers: { Authorization: `Bearer ${token}` },
				signal,
			});
			signal.throwIfAborted();
			if (meResponse.ok) {
				const data = await meResponse.json() as MeResponse;
				signal.throwIfAborted();
				user = { id: data.id, email: data.email, name: data.name || data.email };
				this.user = user;
				this.persistAuth();
			} else if (!refreshToken || meResponse.status >= 500) {
				throw new RelayHttpError(meResponse.status, `Token verification failed: ${meResponse.status}`);
			}
		} catch (error: unknown) {
			// A login, logout or provider replacement superseded this attempt.
			if (this.refreshInProgress?.controller !== controller) {
				throw error;
			}
			if (error instanceof RelayHttpError && (error.status === 401 || error.status === 403)) {
				this.clearAuth();
				this.refreshFailure = undefined;
				this.config.onSessionExpired?.();
			} else {
				const previousDelay = this.refreshFailure?.delay ?? INITIAL_REFRESH_BACKOFF_MS / 2;
				const delay = Math.min(previousDelay * 2, MAX_REFRESH_BACKOFF_MS);
				this.refreshFailure = { error, delay, retryAt: Date.now() + delay };
				const details = error instanceof RelayHttpError ? `HTTP ${error.status}` : error;
				this.log(`Refresh failed for server ${this.serverId}; retry available in ${delay}ms`, details);
			}
			throw error;
		}

		this.refreshFailure = undefined;
		this.config.onTokenRefreshed?.();
		return { user, token: { token, expiresAt: this.tokenExpiresAt } };
	}

	async logout(): Promise<void> {
		this.log(`Logging out from server ${this.serverId}...`);
		const token = this.token;
		this.cancelRefresh();
		this.clearAuth();

		if (token) {
			try {
				await platformFetch(`${this.normalizedUrl}/v1/auth/logout`, {
					method: "POST",
					headers: { Authorization: `Bearer ${token}` },
				});
			} catch (error: unknown) {
				this.log("Logout error:", error);
			}
		}
	}

	isTokenValid(): boolean {
		if (!this.token) {
			return false;
		}

		const now = Date.now();
		// Add 5-minute buffer before expiration
		const buffer = 5 * 60 * 1000;
		return now < this.tokenExpiresAt - buffer;
	}
}
