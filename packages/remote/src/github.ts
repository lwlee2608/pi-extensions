export interface Account { id: number; login: string }

export interface IdentityProvider {
  authorize(state: string, challenge: string): string;
  identify(code: string, verifier: string): Promise<Account>;
}

export function github(clientId: string, secret: string, callback: string): IdentityProvider {
  if (!clientId || !secret) throw new Error("GitHub OAuth credentials required");
  const client = { client_id: clientId, redirect_uri: callback };
  return {
    authorize(state, challenge) {
      const params = new URLSearchParams({ ...client, state, code_challenge: challenge, code_challenge_method: "S256" });
      return `https://github.com/login/oauth/authorize?${params}`;
    },
    async identify(code, verifier) {
      const options = { redirect: "error", signal: AbortSignal.timeout(10_000) } as const;
      const response = await fetch("https://github.com/login/oauth/access_token", {
        ...options, method: "POST", headers: { Accept: "application/json" },
        body: new URLSearchParams({ ...client, client_secret: secret, code, code_verifier: verifier }),
      });
      if (!response.ok) throw new Error("GitHub token exchange failed");
      const { access_token } = await response.json();
      if (!access_token) throw new Error("GitHub denied access");
      const user = await fetch("https://api.github.com/user", {
        ...options, headers: { Authorization: `Bearer ${access_token}`, "User-Agent": "pi-remote" },
      });
      if (!user.ok) throw new Error("GitHub lookup failed");
      const { id, login } = await user.json();
      if (!Number.isSafeInteger(id) || typeof login !== "string") throw new Error("Invalid GitHub account");
      return { id, login };
    },
  };
}
