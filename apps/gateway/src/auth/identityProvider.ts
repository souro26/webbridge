import type { IncomingMessage } from 'node:http';

export interface AuthenticatedUser {
  userId: string;
  displayName?: string;
}

/**
 * Pluggable user identity provider for OAuth authorization and device pairing.
 * Production deployments should implement this with an OIDC/OAuth identity provider
 * (e.g. Clerk, Auth0, Google OIDC, GitHub, or enterprise SSO).
 */
export interface IdentityProvider {
  readonly name: string;
  readonly isProductionSafe: boolean;
  authenticateRequest(req: IncomingMessage): Promise<AuthenticatedUser | null>;
  authenticateFormSubmission(
    fields: Record<string, string>,
  ): Promise<AuthenticatedUser | null>;
}

/**
 * Local development & test-only identity provider.
 * Refuses to instantiate when NODE_ENV === 'production'.
 */
export class LocalDevIdentityProvider implements IdentityProvider {
  public readonly name = 'local-dev-insecure-adapter';
  public readonly isProductionSafe = false;

  constructor(private readonly allowLocalDevAuth: boolean) {
    if (!allowLocalDevAuth || process.env.NODE_ENV === 'production') {
      throw new Error(
        'SECURITY_ERROR: LocalDevIdentityProvider cannot be used in production or when allowLocalDevAuth=false',
      );
    }
  }

  async authenticateRequest(req: IncomingMessage): Promise<AuthenticatedUser | null> {
    if (!this.allowLocalDevAuth) return null;
    const headerUser = req.headers['x-webbridge-dev-user'];
    if (typeof headerUser === 'string' && /^[a-zA-Z0-9._:-]{1,128}$/.test(headerUser.trim())) {
      return {
        userId: headerUser.trim(),
        displayName: `Local Dev (${headerUser.trim()})`,
      };
    }

    const cookieHeader = req.headers.cookie;
    if (typeof cookieHeader === 'string') {
      for (const part of cookieHeader.split(';')) {
        const [rawKey, rawVal] = part.trim().split('=');
        if (rawKey === 'wb_dev_user' && rawVal) {
          const decoded = decodeURIComponent(rawVal).trim();
          if (/^[a-zA-Z0-9._:-]{1,128}$/.test(decoded)) {
            return { userId: decoded, displayName: `Local Dev (${decoded})` };
          }
        }
      }
    }
    return null;
  }

  async authenticateFormSubmission(
    fields: Record<string, string>,
  ): Promise<AuthenticatedUser | null> {
    if (!this.allowLocalDevAuth) return null;
    const rawUser = fields.userId?.trim() ?? '';
    if (!/^[a-zA-Z0-9._:-]{1,128}$/.test(rawUser)) {
      return null;
    }
    return { userId: rawUser, displayName: `Local Dev (${rawUser})` };
  }
}
