import type { SecretProviderKind } from "@t3tools/contracts/settings";
import type * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import type * as FileSystem from "effect/FileSystem";
import * as Schema from "effect/Schema";
import type * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import type { SecretProviderDefinition } from "../shared/definition.ts";

/** What the server gives every driver. A driver builds anything else it needs itself. */
export type SecretProviderDriverServices =
  | ChildProcessSpawner.ChildProcessSpawner
  | FileSystem.FileSystem
  | SecureRandom.SecureRandom;

/** A saved website login, without any secret. */
export interface SecretProviderLogin {
  /** The driver's own id for the login, passed back to `loginReferences`. */
  readonly id: string;
  readonly title: string;
  readonly username?: string;
  /** The websites the login is saved for. */
  readonly urls: ReadonlyArray<string>;
}

/** References the driver's `read` accepts, one per part of a login. */
export interface SecretProviderLoginReferences {
  readonly urls: ReadonlyArray<string>;
  readonly username: string;
  readonly password: string;
  /** Reads the current one-time code each time. */
  readonly otp?: string;
}

interface SecretProviderLogins<Config> {
  /** `undefined` when the provider could not list its logins. */
  readonly list: (
    config: Config,
  ) => Effect.Effect<
    ReadonlyArray<SecretProviderLogin> | undefined,
    never,
    SecretProviderDriverServices
  >;
  /** `undefined` when the login is gone or has no username and password. */
  readonly references: (
    config: Config,
    id: string,
  ) => Effect.Effect<
    SecretProviderLoginReferences | undefined,
    never,
    SecretProviderDriverServices
  >;
}

export interface SecretProviderDriver {
  readonly kind: SecretProviderKind;
  readonly definition: SecretProviderDefinition;
  /**
   * Values in input order; `undefined` marks a reference that could not be read. `config` has
   * decoded with the definition's `configSchema` and every reference passed its `isReference`.
   */
  readonly read: (
    config: unknown,
    references: ReadonlyArray<string>,
  ) => Effect.Effect<ReadonlyArray<string | undefined>, never, SecretProviderDriverServices>;
  /** Website logins, for providers that store them. */
  readonly logins?: SecretProviderLogins<unknown>;
}

export const defineSecretProviderDriver = <Config>(driver: {
  readonly kind: SecretProviderKind;
  readonly definition: SecretProviderDefinition<Config>;
  readonly read: (
    config: Config,
    references: ReadonlyArray<string>,
  ) => Effect.Effect<ReadonlyArray<string | undefined>, never, SecretProviderDriverServices>;
  readonly logins?: SecretProviderLogins<Config>;
}): SecretProviderDriver => {
  const isConfig = Schema.is(driver.definition.configSchema);
  const { logins } = driver;
  return {
    kind: driver.kind,
    definition: driver.definition,
    read: (config, references) =>
      isConfig(config)
        ? driver.read(config, references)
        : Effect.succeed(references.map(() => undefined)),
    ...(logins === undefined
      ? {}
      : {
          logins: {
            list: (config) => (isConfig(config) ? logins.list(config) : Effect.undefined),
            references: (config, id) =>
              isConfig(config) ? logins.references(config, id) : Effect.undefined,
          },
        }),
  };
};

const hostOf = (value: string) => {
  try {
    // A saved website can lack a scheme, such as `github.com`.
    const url = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(value) ? value : `https://${value}`);
    return url.protocol === "https:" || url.protocol === "http:"
      ? url.hostname.toLowerCase().replace(/^www\./, "")
      : undefined;
  } catch {
    return undefined;
  }
};

/**
 * Whether a login saved for `urls` belongs on `site`: the same host, or `site` on a subdomain of a
 * saved host, so `github.com` matches `gist.github.com`. Never the reverse: an agent asking for
 * `https://com` must not list every login.
 */
export function loginMatchesSite(urls: ReadonlyArray<string>, site: string): boolean {
  const siteHost = hostOf(site);
  if (siteHost === undefined) return false;
  return urls.some((url) => {
    const host = hostOf(url);
    return (
      host !== undefined &&
      (host === siteHost || (host.includes(".") && siteHost.endsWith(`.${host}`)))
    );
  });
}
