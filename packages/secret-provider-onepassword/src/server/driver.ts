import { spawnAndCollect } from "@t3tools/provider-core/server/snapshotProbe";
import { defineSecretProviderDriver } from "@t3tools/secret-provider-core/server/driver";
import { resolveSpawnCommand } from "@t3tools/shared/shell";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as ChildProcess from "effect/process/ChildProcess";

import { definition, type OnePasswordAccount } from "../shared/definition.ts";

const ONE_PASSWORD_BINARY = "op";
// Bounds a read long enough to reach for a fingerprint reader, short enough not to wedge a rebuild.
const READ_TIMEOUT = Duration.seconds(45);

// `--cache=false` skips the `op daemon`, which hangs on prompts a background server cannot show.
const runOnePassword = Effect.fn("OnePasswordDriver.runOnePassword")(function* (
  args: ReadonlyArray<string>,
) {
  const spawnCommand = yield* resolveSpawnCommand(ONE_PASSWORD_BINARY, ["--cache=false", ...args]);
  return yield* spawnAndCollect(
    ONE_PASSWORD_BINARY,
    ChildProcess.make(spawnCommand.command, spawnCommand.args, { shell: spawnCommand.shell }),
  );
});

// A secret is passed on verbatim; surrounding whitespace can be part of it.
const nonEmpty = (value: string) => (value.trim().length > 0 ? value : undefined);

const readOne = Effect.fn("OnePasswordDriver.readOne")(function* (
  account: OnePasswordAccount,
  reference: string,
) {
  const result = yield* runOnePassword(["read", `--account=${account}`, "--no-newline", reference]);
  if (result.code !== 0) {
    yield* Effect.logWarning("Could not read secret from 1Password", {
      stage: "read",
      exitCode: result.code,
    });
    return undefined;
  }
  return nonEmpty(result.stdout);
});

// One `op inject` costs one unlock for every reference in the template. `op` ignores piped stdin
// from Node, so the template goes through a temp file. A random separator after every reference
// keeps one secret from shifting the others, and leaves any trailing newline outside the values.
const readTogether = Effect.fn("OnePasswordDriver.readTogether")(function* (
  account: OnePasswordAccount,
  references: ReadonlyArray<string>,
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const separator = `__t3-secret-${yield* (yield* SecureRandom.SecureRandom).uuidV4()}__`;
  const templatePath = yield* fileSystem.makeTempFileScoped({ prefix: "t3code-op-inject-" });
  yield* fileSystem.writeFileString(
    templatePath,
    references.map((reference) => `{{ ${reference} }}${separator}`).join(""),
  );
  const result = yield* runOnePassword(["inject", `--account=${account}`, "-i", templatePath]);
  const values = result.stdout.split(separator);
  const trailing = values.pop();
  if (
    result.code !== 0 ||
    values.length !== references.length ||
    trailing === undefined ||
    trailing.trim().length > 0
  ) {
    yield* Effect.logWarning("Could not batch-read secrets from 1Password", {
      stage: "inject",
      exitCode: result.code,
      references: references.length,
    });
    return undefined;
  }
  return values.map(nonEmpty);
}, Effect.scoped);

const recover = <A, E extends { readonly _tag: string }, R>(
  stage: "read" | "inject" | "logins",
  effect: Effect.Effect<A | undefined, E, R>,
) =>
  effect.pipe(
    Effect.catch((error) =>
      Effect.logWarning("Could not run 1Password", { stage, error: error._tag }).pipe(
        Effect.as(undefined),
      ),
    ),
  );

// Only the parts of `op item list` and `op item get` JSON the login card needs; values are ignored.
const ItemUrls = Schema.optional(Schema.Array(Schema.Struct({ href: Schema.String })));
const decodeItemList = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Array(
      Schema.Struct({
        id: Schema.String,
        title: Schema.String,
        vault: Schema.Struct({ id: Schema.String }),
        additional_information: Schema.optional(Schema.String),
        urls: ItemUrls,
      }),
    ),
  ),
);
const decodeItem = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      urls: ItemUrls,
      fields: Schema.optional(
        Schema.Array(
          Schema.Struct({
            id: Schema.String,
            type: Schema.optional(Schema.String),
            purpose: Schema.optional(Schema.String),
          }),
        ),
      ),
    }),
  ),
);

// `<vault id>/<item id>`: ids keep a login's references valid when it is renamed.
const LOGIN_ID = /^([A-Za-z0-9]+)\/([A-Za-z0-9]+)$/;

const listLogins = Effect.fn("OnePasswordDriver.listLogins")(function* (
  account: OnePasswordAccount,
) {
  const result = yield* runOnePassword([
    "item",
    "list",
    `--account=${account}`,
    "--categories=Login",
    "--format=json",
  ]);
  const items = result.code === 0 ? decodeItemList(result.stdout) : Option.none();
  if (Option.isNone(items)) {
    yield* Effect.logWarning("Could not list 1Password logins", { exitCode: result.code });
    return undefined;
  }
  return items.value.map((item) => ({
    id: `${item.vault.id}/${item.id}`,
    title: item.title,
    // For a Login item, 1Password shows the username here.
    ...(item.additional_information?.trim() ? { username: item.additional_information } : {}),
    urls: (item.urls ?? []).map((url) => url.href),
  }));
});

const loginReferences = Effect.fn("OnePasswordDriver.loginReferences")(function* (
  account: OnePasswordAccount,
  id: string,
) {
  const match = LOGIN_ID.exec(id);
  if (match === null) return undefined;
  const [, vaultId, itemId] = match;
  // Item and vault ids make this one service-account read instead of three.
  const result = yield* runOnePassword([
    "item",
    "get",
    itemId!,
    `--vault=${vaultId}`,
    `--account=${account}`,
    "--format=json",
  ]);
  const item = result.code === 0 ? decodeItem(result.stdout) : Option.none();
  if (Option.isNone(item)) {
    yield* Effect.logWarning("Could not read a 1Password login", { exitCode: result.code });
    return undefined;
  }
  const fields = item.value.fields ?? [];
  const reference = (field: { readonly id: string } | undefined, query = "") => {
    const path = field === undefined ? undefined : `op://${vaultId}/${itemId}/${field.id}${query}`;
    return path !== undefined && definition.isReference(path) ? path : undefined;
  };
  const username = reference(fields.find((field) => field.purpose === "USERNAME"));
  const password = reference(fields.find((field) => field.purpose === "PASSWORD"));
  if (username === undefined || password === undefined) return undefined;
  const otp = reference(
    fields.find((field) => field.type === "OTP"),
    "?attribute=otp",
  );
  return {
    urls: (item.value.urls ?? []).map((url) => url.href),
    username,
    password,
    ...(otp === undefined ? {} : { otp }),
  };
});

const recoverLogins = <A, E extends { readonly _tag: string }, R>(
  effect: Effect.Effect<A | undefined, E, R>,
) =>
  recover("logins", effect).pipe(
    Effect.timeoutOption(READ_TIMEOUT),
    Effect.map(Option.getOrUndefined),
  );

export const driver = defineSecretProviderDriver({
  kind: definition.kind,
  definition,
  read: Effect.fn("OnePasswordDriver.read")(function* ({ account }, references) {
    // One deadline covers the batch and the fallback; a reference not read by then is unreadable.
    const values: Array<string | undefined> = references.map(() => undefined);
    const outcome = yield* Effect.gen(function* () {
      if (references.length > 1) {
        const together = yield* recover("inject", readTogether(account, references));
        if (together !== undefined) return together;
      }
      yield* Effect.forEach(
        references,
        (reference, index) =>
          recover("read", readOne(account, reference)).pipe(
            Effect.map((value) => {
              values[index] = value;
            }),
          ),
        { discard: true },
      );
      return values;
    }).pipe(Effect.timeoutOption(READ_TIMEOUT));
    if (Option.isSome(outcome)) return outcome.value;
    yield* Effect.logWarning("1Password did not answer in time", {
      references: references.length,
    });
    return values;
  }),
  logins: {
    list: ({ account }) => recoverLogins(listLogins(account)),
    references: ({ account }, id) => recoverLogins(loginReferences(account, id)),
  },
});
