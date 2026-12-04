#!/usr/bin/env node
import { createHash, createPublicKey, verify } from "node:crypto";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const payloadType = "application/vnd.in-toto+json";
export const predicateType = "https://ontramobility.com/attestation/artifact-release/v1";
const sha = (algorithm, bytes) => createHash(algorithm).update(bytes).digest("hex");
const requireValue = (condition, message) => {
  if (!condition) throw new Error(message);
};
const canonical = (value) => JSON.stringify(value);

export function pae(payload) {
  return Buffer.concat([
    Buffer.from(`DSSEv1 ${Buffer.byteLength(payloadType)} ${payloadType} ${payload.length} `),
    payload,
  ]);
}

function decode(value) {
  requireValue(typeof value === "string", "Invalid base64");
  const bytes = Buffer.from(value, "base64");
  requireValue(bytes.toString("base64") === value, "Noncanonical base64");
  return bytes;
}

export function validatePolicy(policy) {
  requireValue(policy.schemaVersion === 1 && ["observe", "enforce"].includes(policy.mode), "Unsupported trust policy");
  requireValue(policy.region === "us-east-2" && /^[a-z0-9-]+$/.test(policy.bucket), "Invalid signature store");
  requireValue(policy.producers && Object.keys(policy.producers).length > 0, "No producers configured");
  requireValue(
    Array.isArray(policy.externalImages) &&
      policy.externalImages.every((reference) => /^.+@sha256:[0-9a-f]{64}$/.test(reference)),
    "External image exceptions must be exact digest pins",
  );
  for (const [repository, producer] of Object.entries(policy.producers)) {
    requireValue(/^mobility-solutions-inc\/[a-z0-9-]+$/.test(repository), "Invalid producer");
    requireValue(
      Array.isArray(producer.images) && Array.isArray(producer.packages) && Array.isArray(producer.keys),
      "Invalid producer policy",
    );
    for (const key of producer.keys) {
      const der = decode(key.spki);
      requireValue(key.id === `sha256:${sha("sha256", der)}`, "Public key fingerprint mismatch");
      requireValue(
        createPublicKey({ key: der, format: "der", type: "spki" }).asymmetricKeyType === "ml-dsa-65",
        "Only ML-DSA-65 trust anchors are allowed",
      );
      requireValue(
        /^arn:aws:kms:us-east-2:156551339589:key\/[a-f0-9-]{36}$/.test(key.kmsArn),
        "Pin a KMS key ARN, never an alias",
      );
      requireValue(
        Number.isSafeInteger(key.notBefore) && Number.isSafeInteger(key.notAfter) && key.notAfter > key.notBefore,
        "Invalid key validity",
      );
      requireValue(typeof key.revoked === "boolean" && typeof key.signing === "boolean", "Invalid key state");
    }
    if (policy.mode === "enforce")
      requireValue(
        producer.keys.some((key) => !key.revoked),
        `No trusted keys for ${repository}`,
      );
  }
  return policy;
}

export function scope(policy, request) {
  requireValue(["image", "npm"].includes(request.kind), "Unsupported artifact kind");
  const matches = Object.entries(policy.producers).filter(([, producer]) =>
    request.kind === "image"
      ? producer.images.includes(request.name)
      : producer.packages.some(
          (name) =>
            request.name.startsWith(`${name}@`) &&
            /^\d+\.\d+\.\d+-ci\.g[0-9a-f]{40}$/.test(request.name.slice(name.length + 1)),
        ),
  );
  requireValue(matches.length === 1, "Artifact is outside the configured signing scopes");
  const algorithm = request.kind === "image" ? "sha256" : "sha512";
  requireValue(
    Object.keys(request.digest).length === 1 &&
      new RegExp(`^[0-9a-f]{${algorithm === "sha256" ? 64 : 128}}$`).test(request.digest[algorithm] ?? ""),
    "Invalid artifact digest",
  );
  return { repository: matches[0][0], producer: matches[0][1] };
}

export function objectKey(policy, request, key) {
  const { repository } = scope(policy, request);
  const [algorithm, digest] = Object.entries(request.digest)[0];
  return `v1/${repository.split("/")[1]}/${sha("sha256", request.name)}/${algorithm}-${digest}/${key.id.slice(7)}.dsse.json`;
}

export function statement(policy, request, env, now) {
  const { repository } = scope(policy, request);
  requireValue(
    env.GITHUB_REPOSITORY === repository && env.GITHUB_REF === "refs/heads/main",
    "Only the owning repository main may sign",
  );
  requireValue(["push", "workflow_dispatch"].includes(env.GITHUB_EVENT_NAME), "Only main release events may sign");
  requireValue(/^[0-9a-f]{40}$/.test(env.GITHUB_SHA ?? ""), "Invalid source commit");
  requireValue(
    new RegExp(`^${repository}/\\.github/workflows/[a-z0-9_-]+\\.ya?ml@refs/heads/main$`).test(
      env.GITHUB_WORKFLOW_REF ?? "",
    ),
    "Invalid workflow identity",
  );
  requireValue(
    /^\d+$/.test(env.GITHUB_RUN_ID ?? "") && /^\d+$/.test(env.GITHUB_RUN_ATTEMPT ?? ""),
    "Invalid workflow run",
  );
  if (request.kind === "npm")
    requireValue(request.name.endsWith(`-ci.g${env.GITHUB_SHA}`), "Package version must bind the source commit");
  return {
    _type: "https://in-toto.io/Statement/v1",
    subject: [{ name: request.name, digest: request.digest }],
    predicateType,
    predicate: {
      version: 1,
      kind: request.kind,
      repository,
      commit: env.GITHUB_SHA,
      ref: env.GITHUB_REF,
      workflow: env.GITHUB_WORKFLOW_REF,
      runId: env.GITHUB_RUN_ID,
      runAttempt: env.GITHUB_RUN_ATTEMPT,
      issuedAt: now,
      expiresAt: now + 90 * 86400,
    },
  };
}

export function verifyEnvelope(policy, request, envelope, now, verifySignature = nodeVerify) {
  const { repository, producer } = scope(policy, request);
  requireValue(
    envelope.payloadType === payloadType && envelope.signatures?.length === 1,
    "Expected one DSSE signature",
  );
  const signature = envelope.signatures[0];
  const key = producer.keys.find((entry) => entry.id === signature.keyid && !entry.revoked);
  requireValue(key && now >= key.notBefore && now < key.notAfter, "Unknown, revoked or expired trust anchor");
  const payload = decode(envelope.payload);
  requireValue(pae(payload).length <= 4096, "DSSE message exceeds the KMS RAW limit");
  requireValue(verifySignature(key, pae(payload), decode(signature.sig)), "Invalid ML-DSA signature");
  const signed = JSON.parse(payload.toString("utf8"));
  requireValue(canonical(signed) === payload.toString("utf8"), "Noncanonical statement");
  requireValue(
    signed._type === "https://in-toto.io/Statement/v1" && signed.predicateType === predicateType,
    "Wrong statement or predicate version",
  );
  requireValue(
    signed.subject?.length === 1 &&
      signed.subject[0].name === request.name &&
      canonical(signed.subject[0].digest) === canonical(request.digest),
    "Wrong artifact, registry, version or digest",
  );
  const p = signed.predicate;
  requireValue(
    p?.version === 1 && p.kind === request.kind && p.repository === repository && p.ref === "refs/heads/main",
    "Wrong producer or release scope",
  );
  requireValue(
    /^[0-9a-f]{40}$/.test(p.commit ?? "") && (!request.commit || p.commit === request.commit),
    "Wrong source commit",
  );
  requireValue(
    new RegExp(`^${repository}/\\.github/workflows/[a-z0-9_-]+\\.ya?ml@refs/heads/main$`).test(p.workflow ?? ""),
    "Wrong workflow scope",
  );
  requireValue(/^\d+$/.test(p.runId ?? "") && /^\d+$/.test(p.runAttempt ?? ""), "Missing CI run");
  requireValue(
    Number.isSafeInteger(p.issuedAt) &&
      Number.isSafeInteger(p.expiresAt) &&
      p.issuedAt >= key.notBefore &&
      p.issuedAt <= now + 300 &&
      p.expiresAt > now &&
      p.expiresAt <= key.notAfter &&
      p.expiresAt > p.issuedAt &&
      p.expiresAt - p.issuedAt <= 90 * 86400,
    "Invalid or expired attestation validity",
  );
  if (request.kind === "npm")
    requireValue(request.name.endsWith(`-ci.g${p.commit}`), "Package source/version mismatch");
  return signed;
}

export function opensslVerify(key, message, signature) {
  const directory = mkdtempSync(join(tmpdir(), "artifact-verify-"));
  try {
    const publicKey = createPublicKey({ key: decode(key.spki), format: "der", type: "spki" });
    writeFileSync(join(directory, "public.pem"), publicKey.export({ format: "pem", type: "spki" }));
    writeFileSync(join(directory, "message"), message);
    writeFileSync(join(directory, "signature"), signature);
    execFileSync(
      "openssl",
      [
        "pkeyutl",
        "-verify",
        "-pubin",
        "-inkey",
        join(directory, "public.pem"),
        "-rawin",
        "-in",
        join(directory, "message"),
        "-sigfile",
        join(directory, "signature"),
      ],
      { stdio: "pipe", timeout: 30000 },
    );
    return true;
  } catch {
    return false;
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

export function nodeVerify(key, message, signature) {
  const publicKey = createPublicKey({ key: decode(key.spki), format: "der", type: "spki" });
  requireValue(publicKey.asymmetricKeyType === "ml-dsa-65", "ML-DSA-65 is mandatory");
  return verify(null, message, publicKey, signature);
}

function aws(args) {
  return JSON.parse(
    execFileSync("aws", [...args, "--region", "us-east-2", "--output", "json", "--no-cli-pager"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      timeout: 60000,
    }),
  );
}

export function publish(policy, request, env = process.env, now = Math.floor(Date.now() / 1000), invoke = aws) {
  const { producer } = scope(policy, request);
  const signed = statement(policy, request, env, now);
  const keys = producer.keys.filter(
    (key) => key.signing && !key.revoked && now >= key.notBefore && signed.predicate.expiresAt <= key.notAfter,
  );
  requireValue(keys.length === 1, "Configure exactly one active pinned signing key");
  const key = keys[0];
  const payload = Buffer.from(canonical(signed));
  const message = pae(payload);
  requireValue(message.length <= 4096, "DSSE message exceeds the KMS RAW limit");
  const directory = mkdtempSync(join(tmpdir(), "artifact-sign-"));
  try {
    const messageFile = join(directory, "message");
    writeFileSync(messageFile, message);
    const result = invoke([
      "kms",
      "sign",
      "--key-id",
      key.kmsArn,
      "--signing-algorithm",
      "ML_DSA_SHAKE_256",
      "--message-type",
      "RAW",
      "--message",
      `fileb://${messageFile}`,
    ]);
    requireValue(
      result.KeyId === key.kmsArn && result.SigningAlgorithm === "ML_DSA_SHAKE_256",
      "KMS returned a different key or algorithm",
    );
    const envelope = {
      payloadType,
      payload: payload.toString("base64"),
      signatures: [{ keyid: key.id, sig: result.Signature }],
    };
    verifyEnvelope(policy, request, envelope, now);
    const envelopeFile = join(directory, "envelope.json");
    writeFileSync(envelopeFile, `${canonical(envelope)}\n`);
    invoke([
      "s3api",
      "put-object",
      "--bucket",
      policy.bucket,
      "--key",
      objectKey(policy, request, key),
      "--body",
      envelopeFile,
      "--content-type",
      "application/vnd.dsse.envelope.v1+json",
    ]);
    return envelope;
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

export function fetchAndVerify(policy, request, now = Math.floor(Date.now() / 1000), invoke = aws) {
  const { producer } = scope(policy, request);
  const directory = mkdtempSync(join(tmpdir(), "artifact-fetch-"));
  try {
    for (const key of producer.keys.filter(
      (entry) => !entry.revoked && now >= entry.notBefore && now < entry.notAfter,
    )) {
      try {
        const file = join(directory, "envelope.json");
        invoke(["s3api", "get-object", "--bucket", policy.bucket, "--key", objectKey(policy, request, key), file]);
        const bytes = readFileSync(file);
        requireValue(bytes.length <= 32768, "Oversized envelope");
        return verifyEnvelope(policy, request, JSON.parse(bytes), now);
      } catch {
        continue;
      }
    }
    throw new Error(`No valid ML-DSA release signature for ${request.name}`);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

export function packageRequest(file, registry) {
  requireValue(
    [
      "https://registry.npmjs.org/",
      "https://ontra-156551339589.d.codeartifact.us-east-2.amazonaws.com/npm/am/",
    ].includes(registry),
    "Unsupported package registry",
  );
  const manifest = JSON.parse(
    execFileSync("tar", ["-xOf", resolve(file), "package/package.json"], {
      encoding: "utf8",
      maxBuffer: 1048576,
      timeout: 30000,
    }),
  );
  requireValue(["@agentqueue/worker", "@agentqueue/planning-contracts"].includes(manifest.name), "Unsupported package");
  requireValue(
    /^\d+\.\d+\.\d+-ci\.g[0-9a-f]{40}$/.test(manifest.version ?? ""),
    "Expected an immutable QM package version",
  );
  return {
    kind: "npm",
    name: `${registry}${manifest.name}@${manifest.version}`,
    digest: { sha512: sha("sha512", readFileSync(file)) },
    commit: manifest.version.slice(-40),
  };
}

export function checkedVerification(policy, operation, report = console.error) {
  try {
    operation();
    return true;
  } catch (error) {
    if (policy.mode === "enforce") throw error;
    report(`OBSERVE: UNVERIFIED: ${error.message}`);
    return false;
  }
}

export function verifyImages(
  policy,
  images,
  verifyRequest = (request) => fetchAndVerify(policy, request),
  report = console.error,
) {
  requireValue(
    Array.isArray(images) && images.length > 0 && images.every((value) => typeof value === "string"),
    "Expected rendered image references",
  );
  let covered = 0;
  for (const reference of new Set(images)) {
    const name = reference.split("@")[0].replace(/:[^/]+$/, "");
    const owned =
      name.startsWith("156551339589.dkr.ecr.us-east-2.amazonaws.com/") ||
      name === "ghcr.io/mobility-solutions-inc/y-sweet";
    if (!owned) {
      checkedVerification(
        policy,
        () => {
          requireValue(policy.externalImages.includes(reference), `Unapproved external image: ${reference}`);
          report(`APPROVED EXTERNAL DIGEST: ${reference}`);
        },
        report,
      );
      continue;
    }
    covered++;
    checkedVerification(
      policy,
      () => {
        const digest = reference.split("@")[1];
        requireValue(/^sha256:[0-9a-f]{64}$/.test(digest ?? ""), `Digest pin required: ${reference}`);
        const request = { kind: "image", name, digest: { sha256: digest.slice(7) } };
        scope(policy, request);
        verifyRequest(request);
        report(`VERIFIED ML-DSA-65: ${reference}`);
      },
      report,
    );
  }
  requireValue(covered > 0, "No owned images in rendered manifests");
}

function main() {
  const [operation, ...args] = process.argv.slice(2);
  requireValue(
    args.length % 2 === 0 && args.every((value, i) => i % 2 || value.startsWith("--")),
    "Expected named arguments",
  );
  const options = Object.fromEntries(
    Array.from({ length: args.length / 2 }, (_, i) => [args[i * 2].slice(2), args[i * 2 + 1]]),
  );
  const policy = validatePolicy(JSON.parse(readFileSync(options.policy, "utf8")));
  if (operation === "check-policy") return;
  if (operation === "verify-images") return verifyImages(policy, JSON.parse(readFileSync(options.file, "utf8")));
  requireValue(
    ["sign-image", "sign-package", "verify-image", "verify-package"].includes(operation),
    "Unsupported operation",
  );
  const request = operation.endsWith("package")
    ? packageRequest(options.file, options.registry)
    : {
        kind: "image",
        name: options.name,
        digest: { sha256: (options.digest ?? "").replace(/^sha256:/, "") },
        commit: options.commit,
      };
  scope(policy, request);
  if (operation.startsWith("sign-")) {
    publish(policy, request);
    console.log(`SIGNED ML-DSA-65: ${request.name} ${canonical(request.digest)}`);
  } else {
    const valid = checkedVerification(policy, () => fetchAndVerify(policy, request));
    console.log(`${valid ? "VERIFIED ML-DSA-65" : "OBSERVE UNVERIFIED"}: ${request.name} ${canonical(request.digest)}`);
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    main();
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
