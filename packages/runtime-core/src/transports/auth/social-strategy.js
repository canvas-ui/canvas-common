'use strict';

import fs from 'fs';
import path from 'path';
import { createHmac } from 'crypto';
import createError from '@fastify/error';
import { env } from '../../env.js';

const SocialAuthError = createError('ERR_SOCIAL_AUTH', '%s', 401);
const SocialConfigError = createError('ERR_SOCIAL_CONFIG', '%s sign-in is not configured', 500);

const PROVIDER_TIMEOUT_MS = 15_000;

/**
 * The OAuth 2.0 authorization-code facts of each "Sign in with …" provider.
 * Adding a provider is one entry here: routes/oauth.js, the admin config
 * (auth-config.js) and GET /auth/config are all driven by this table.
 *
 *   authParams      extra query parameters for the consent screen
 *   hintParam       query parameter that pre-selects an account, when there is one
 *   profileRequest  the request that returns the signed-in account
 *   profile         that answer as { id, email, emailVerified, name, picture }
 *   verifyClient    checks a client id and secret without a user (admin "Verify")
 *
 * Facebook's Graph URLs carry no version on purpose: an unversioned call uses
 * the oldest version the app can still call, and the fields read here have
 * been the same in every version.
 */
export const SOCIAL_PROVIDERS = Object.freeze({
  google: Object.freeze({
    label: 'Google',
    authUrl: 'https://accounts.google.com/o/oauth2/v2/auth',
    tokenUrl: 'https://oauth2.googleapis.com/token',
    profileUrl: 'https://www.googleapis.com/oauth2/v3/userinfo',
    scopes: ['openid', 'email', 'profile'],
    authParams: {},
    hintParam: 'login_hint',
    profileRequest(accessToken) {
      return { url: this.profileUrl, headers: { Authorization: `Bearer ${accessToken}` } };
    },
    profile: (raw) => ({ id: raw.sub, email: raw.email, emailVerified: raw.email_verified !== false, name: raw.name || null, picture: raw.picture || null }),
    // Google has no client check without a user, but its token endpoint
    // validates the client before the code: a made-up code is refused as
    // `invalid_grant` only when the id and secret were accepted.
    async verifyClient({ clientId, clientSecret, redirectUri }) {
      const { body, status } = await postForm(this.tokenUrl, {
        grant_type: 'authorization_code',
        code: 'canvas-credential-check',
        client_id: clientId,
        client_secret: clientSecret,
        redirect_uri: redirectUri,
      });
      if (body?.error === 'invalid_grant') return { ok: true, message: 'Google accepted the client id and secret.' };
      if (body?.error === 'redirect_uri_mismatch') return { ok: false, message: `Google accepted the client id and secret, but ${redirectUri} is not one of the client's authorized redirect URIs.` };
      if (body?.error === 'invalid_client') return { ok: false, message: `Google rejected the client id or secret (${body.error_description || 'invalid_client'}).` };
      return { ok: false, message: `Google answered: ${errorDetail(body, status)}` };
    },
  }),
  facebook: Object.freeze({
    label: 'Facebook',
    authUrl: 'https://www.facebook.com/dialog/oauth',
    tokenUrl: 'https://graph.facebook.com/oauth/access_token',
    profileUrl: 'https://graph.facebook.com/me',
    scopes: ['email', 'public_profile'],
    // Asks again for the e-mail permission when it was declined on an earlier
    // attempt; without it Facebook silently skips the question.
    authParams: { auth_type: 'rerequest' },
    hintParam: null,
    // `appsecret_proof` is mandatory when the app has "Require App Secret" on
    // and accepted when it is off.
    profileRequest(accessToken, clientSecret) {
      const url = new URL(this.profileUrl);
      url.searchParams.set('fields', 'id,name,email,picture');
      url.searchParams.set('access_token', accessToken);
      url.searchParams.set('appsecret_proof', createHmac('sha256', clientSecret).update(accessToken).digest('hex'));
      return { url: url.toString(), headers: {} };
    },
    // Facebook has no verified flag. It leaves the field out when there is no
    // confirmed address (phone-number accounts, declined permission), so an
    // address that is present is taken as verified; `linkExistingUsers: false`
    // is for servers that would rather not rely on that.
    profile: (raw) => ({ id: raw.id, email: raw.email, emailVerified: true, name: raw.name || null, picture: raw.picture?.data?.url || null }),
    async verifyClient({ clientId, clientSecret }) {
      const { body, status } = await postForm(this.tokenUrl, { grant_type: 'client_credentials', client_id: clientId, client_secret: clientSecret });
      if (!body?.access_token) return { ok: false, message: `Facebook rejected the app id or secret (${errorDetail(body, status)}).` };
      let name = null;
      try {
        const url = new URL(`https://graph.facebook.com/${encodeURIComponent(clientId)}`);
        url.searchParams.set('fields', 'name');
        url.searchParams.set('access_token', body.access_token);
        const res = await fetch(url, { signal: AbortSignal.timeout(PROVIDER_TIMEOUT_MS) });
        name = res.ok ? (await res.json().catch(() => null))?.name || null : null;
      } catch { /* the app name only decorates the message */ }
      return { ok: true, message: `Facebook accepted the app id and secret${name ? ` (app "${name}")` : ''}.` };
    },
  }),
});

export const SOCIAL_PROVIDER_IDS = Object.freeze(Object.keys(SOCIAL_PROVIDERS));

/** Own-key check: `constructor` and friends are not providers. */
export const isSocialProvider = (id) => typeof id === 'string' && Object.hasOwn(SOCIAL_PROVIDERS, id);

// Google reports { error, error_description }, Facebook { error: { message } }.
function errorDetail(body, status) {
  return body?.error_description || body?.error?.message || (typeof body?.error === 'string' ? body.error : '') || `HTTP ${status}`;
}

async function postForm(url, params) {
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams(params),
    signal: AbortSignal.timeout(PROVIDER_TIMEOUT_MS),
  });
  return { ok: res.ok, status: res.status, body: await res.json().catch(() => null) };
}

/** The provider's consent screen for one sign-in attempt. */
export function socialAuthorizeUrl(provider, { clientId, redirectUri, state, hint }) {
  const def = SOCIAL_PROVIDERS[provider];
  const url = new URL(def.authUrl);
  url.searchParams.set('client_id', clientId);
  url.searchParams.set('redirect_uri', redirectUri);
  url.searchParams.set('response_type', 'code');
  url.searchParams.set('scope', def.scopes.join(' '));
  url.searchParams.set('state', state);
  for (const [key, value] of Object.entries(def.authParams)) url.searchParams.set(key, value);
  if (hint && def.hintParam) url.searchParams.set(def.hintParam, String(hint));
  return url.toString();
}

/**
 * Second leg of a sign-in: swap the authorization code for an access token
 * and read the account behind it. The token is used once and dropped.
 */
export async function fetchSocialProfile(provider, { clientId, clientSecret, code, redirectUri }) {
  const def = SOCIAL_PROVIDERS[provider];
  let token;
  try {
    token = await postForm(def.tokenUrl, {
      grant_type: 'authorization_code',
      code,
      client_id: clientId,
      client_secret: clientSecret,
      redirect_uri: redirectUri,
    });
  } catch (err) {
    throw new SocialAuthError(`${def.label} could not be reached: ${err.message}`);
  }
  if (!token.ok || !token.body?.access_token) {
    throw new SocialAuthError(`${def.label} token exchange failed: ${errorDetail(token.body, token.status)}`);
  }
  let raw = null;
  try {
    const { url, headers } = def.profileRequest(token.body.access_token, clientSecret);
    const res = await fetch(url, { headers, signal: AbortSignal.timeout(PROVIDER_TIMEOUT_MS) });
    raw = res.ok ? await res.json().catch(() => null) : null;
  } catch { /* reported below */ }
  if (!raw) throw new SocialAuthError(`${def.label} did not return a profile for this account`);
  return def.profile(raw);
}

/** Check a client id and secret against the provider. Resolves { ok, message }, never throws. */
export async function testSocialClient(provider, { clientId, clientSecret }, { redirectUri }) {
  const def = SOCIAL_PROVIDERS[provider];
  if (!clientId || !clientSecret) return { ok: false, message: 'Enter the client id and secret first.' };
  try {
    return await def.verifyClient({ clientId, clientSecret, redirectUri });
  } catch (err) {
    return { ok: false, message: `${def.label} could not be reached: ${err.message}` };
  }
}

/**
 * "Sign in with Google / Facebook": the server-wide OAuth clients of
 * auth.json, as opposed to the per-integration clients users paste into the
 * Drive and Calendar forms. The browser round trip is in routes/oauth.js;
 * this class owns the policy: is a provider on, who may sign in through it,
 * and how its profile becomes a canvas user.
 *
 *   strategies.<provider>: {
 *     enabled, clientId, clientSecret,
 *     allowedDomains: ['example.com'],   // empty = any account
 *     autoCreateUsers: true,             // first sign-in creates the account
 *     linkExistingUsers: true,           // an account of another sign-in method
 *                                        // with the same e-mail may use it too
 *     defaultUserType: 'user', defaultStatus: 'active'
 *   }
 *   webOrigins: ['http://localhost:5173'] // web UI origins a sign-in may return
 *                                         // to besides the server's own (dev)
 */
class SocialAuthStrategy {
  #config = null;

  /** Drop the cached auth.json so the next call re-reads it (admin save). */
  reset() { this.#config = null; }

  #file() {
    if (!this.#config) {
      try {
        this.#config = JSON.parse(fs.readFileSync(path.join(env.server.home, 'config', 'auth.json'), 'utf8'));
      } catch {
        this.#config = {};
      }
    }
    return this.#config;
  }

  #settings(provider) {
    const settings = isSocialProvider(provider) ? this.#file()?.strategies?.[provider] : null;
    return settings && typeof settings === 'object' ? settings : {};
  }

  isEnabled(provider) {
    const s = this.#settings(provider);
    return s.enabled === true && !!s.clientId && !!s.clientSecret;
  }

  /** Client credentials for the consent flow; throws when not configured. */
  getClient(provider) {
    if (!this.isEnabled(provider)) throw new SocialConfigError(SOCIAL_PROVIDERS[provider]?.label || provider);
    const s = this.#settings(provider);
    return { clientId: String(s.clientId), clientSecret: String(s.clientSecret) };
  }

  /** Whether a first sign-in creates the account (sign-up with the provider). */
  createsUsers(provider) {
    return this.isEnabled(provider) && this.#settings(provider).autoCreateUsers !== false;
  }

  /** Web UI origins a sign-in may return to besides the server's own. */
  getWebOrigins() {
    const origins = this.#file()?.webOrigins;
    return Array.isArray(origins) ? origins.map((o) => String(o).replace(/\/+$/, '')) : [];
  }

  /** What the sign-in page shows: { google: { enabled, signUp }, facebook: … }. */
  publicStatus() {
    return Object.fromEntries(SOCIAL_PROVIDER_IDS.map((id) => [id, { enabled: this.isEnabled(id), signUp: this.createsUsers(id) }]));
  }

  /**
   * Turn a provider profile into the canvas user that signs in. An existing
   * user is recognised by e-mail and keeps its own sign-in method; a new one
   * is created with authMethod = the provider when autoCreateUsers allows it.
   */
  async resolveUser(provider, profile, userManager) {
    const { label } = SOCIAL_PROVIDERS[provider];
    if (!this.isEnabled(provider)) throw new SocialConfigError(label);
    const s = this.#settings(provider);
    const email = String(profile?.email || '').trim().toLowerCase();
    if (!email) throw new SocialAuthError(`${label} did not share an e-mail address for this account, and Canvas needs one to sign you in`);
    if (!profile.emailVerified) throw new SocialAuthError(`${label} reports this e-mail address as unverified`);
    const domains = (Array.isArray(s.allowedDomains) ? s.allowedDomains : []).map((d) => String(d).trim().toLowerCase()).filter(Boolean);
    const domain = email.split('@')[1];
    if (domains.length && !domains.includes(domain)) throw new SocialAuthError(`Accounts on ${domain} are not allowed to sign in here`);

    const identity = { id: profile.id, name: profile.name, picture: profile.picture };
    let existing = null;
    try { existing = await userManager.getByEmail(email); } catch { /* not found */ }
    if (existing) {
      const linked = existing.authMethod === provider || (profile.id && existing.authMetadata?.[provider]?.id === profile.id);
      if (!linked && s.linkExistingUsers === false) {
        throw new SocialAuthError(`An account with this e-mail address already exists and does not accept ${label} sign-in; sign in the way you usually do`);
      }
      if (existing.status !== 'active') throw new SocialAuthError('Account is not active');
      try {
        await userManager.update(existing.id, {
          authMetadata: { ...(existing.authMetadata || {}), [provider]: identity, authenticatedAt: new Date().toISOString() },
        });
      } catch { /* metadata is a nicety */ }
      await userManager.ensureUserUniverseWorkspaceIsRunning(existing.id);
      await userManager.ensureDefaultUserContextExists(existing.id);
      return existing;
    }

    if (s.autoCreateUsers === false) throw new SocialAuthError(`No account exists for this ${label} identity; ask an administrator to create one`);
    const now = new Date().toISOString();
    const user = await userManager.create({
      id: email,
      name: userManager.suggestName(email),
      email,
      userType: s.defaultUserType || 'user',
      status: s.defaultStatus || 'active',
      authMethod: provider,
      authMetadata: { provider, [provider]: identity, authenticatedAt: now },
      created: now,
      updated: now,
    });
    if (user.status !== 'active') throw new SocialAuthError('Account created but awaiting activation by an administrator');
    await userManager.ensureUserUniverseWorkspaceIsRunning(user.id);
    await userManager.ensureDefaultUserContextExists(user.id);
    return user;
  }
}

export const socialAuthStrategy = new SocialAuthStrategy();
