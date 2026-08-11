/**
 * Sensitive-file denylist tests (plan §8): every default pattern, nested
 * matches, lookalike non-matches, and the exact denial response shape.
 */
import { describe, expect, it } from "bun:test";
import {
  SENSITIVE_FILE_DENIED_MESSAGE,
  deniedSensitiveResponse,
  isSensitivePath,
  matchSensitivePattern,
} from "./sensitive-files.js";

const ROOT = "C:\\Projects\\opi-platform";
const isWindows = process.platform === "win32";

/** True when the repo-relative path is denied. */
function denied(relPath: string): boolean {
  return isSensitivePath(ROOT, relPath);
}

describe("every §8 default pattern", () => {
  const patterns: Array<[string, string]> = [
    [".env", ".env"],
    [".env.*", ".env.production"],
    [".env.*", ".env.local"],
    ["*.pem", "cert.pem"],
    ["*.key", "private.key"],
    ["*.p12", "keystore.p12"],
    ["*.pfx", "certificate.pfx"],
    ["credentials.json", "credentials.json"],
    ["service-account*.json", "service-account-12345.json"],
    ["service-account*.json", "service-account.json"],
    ["id_rsa", "id_rsa"],
    ["id_ed25519", "id_ed25519"],
    [".npmrc", ".npmrc"],
    [".pypirc", ".pypirc"],
    [".aws/", ".aws/credentials"],
    [".ssh/", ".ssh/id_rsa"],
    [".gnupg/", ".gnupg/gpg.conf"],
    ["terraform.tfstate", "terraform.tfstate"],
    ["terraform.tfstate.*", "terraform.tfstate.backup"],
    ["secrets.*", "secrets.yaml"],
  ];

  for (const [pattern, path] of patterns) {
    it(`denies ${path} via ${pattern}`, () => {
      expect(denied(path)).toBe(true);
      expect(matchSensitivePattern(ROOT, path)).toBe(pattern);
    });
  }
});

describe("nested and root matches", () => {
  it("denies .env at the repo root and at any depth", () => {
    expect(denied(".env")).toBe(true);
    expect(denied("apps/api/.env")).toBe(true);
    expect(denied("packages/a/b/.env")).toBe(true);
  });

  it("denies .aws/ at any depth", () => {
    expect(denied("infra/terraform/.aws/credentials")).toBe(true);
    expect(denied(".aws")).toBe(true); // directory request is caught too
  });

  it("denies id_rsa at any depth", () => {
    expect(denied("keys/id_rsa")).toBe(true);
    expect(denied(".ssh/keys/id_rsa")).toBe(true);
  });
});

describe(".env.* rule", () => {
  it("denies .env.example because the plan lists both .env and .env.*", () => {
    expect(denied(".env.example")).toBe(true);
  });

  it("denies .env.template and other .env variants", () => {
    expect(denied(".env.template")).toBe(true);
    expect(denied("config/.env.development")).toBe(true);
  });
});

describe("lookalikes that must be allowed", () => {
  it("allows plain source and docs", () => {
    expect(denied("src/auth.ts")).toBe(false);
    expect(denied("README.md")).toBe(false);
    expect(denied("package.json")).toBe(false);
  });

  it("allows id_rsa.pub (public key) outside a protected directory", () => {
    expect(denied("id_rsa.pub")).toBe(false);
  });

  it("denies id_rsa.pub under .ssh/ because the whole .ssh/ tree is protected", () => {
    expect(denied(".ssh/id_rsa.pub")).toBe(true);
  });

  it("allows credentials.yaml (only credentials.json is listed)", () => {
    expect(denied("credentials.yaml")).toBe(false);
  });

  it("denies terraform.tfstate.lock.info per the terraform.tfstate.* rule", () => {
    // The §8 glob matches any name beginning `terraform.tfstate.`, including
    // the lock file; only genuinely different names pass.
    expect(denied("terraform.tfstate.lock.info")).toBe(true);
    expect(denied("terraform.tfstate")).toBe(true);
    expect(denied("terraform.tfstate.1")).toBe(true);
  });

  it("allows names that do not start with the terraform.tfstate prefix", () => {
    expect(denied("terraform.tfstates.json")).toBe(false);
    expect(denied("terraform.tf.json")).toBe(false);
  });

  it("allows non-secret dotfiles", () => {
    expect(denied(".eslintrc.json")).toBe(false);
    expect(denied(".gitignore")).toBe(false);
  });
});

describe("absolute and mixed-separator requests", () => {
  it("denies an absolute path to a sensitive file", () => {
    expect(isSensitivePath(ROOT, "C:\\Users\\Jackie\\.ssh\\id_rsa")).toBe(true);
    expect(isSensitivePath(ROOT, "C:/Users/Jackie/.aws/credentials")).toBe(true);
  });

  it("handles backslash separators in relative requests", () => {
    expect(denied("apps\\api\\.env")).toBe(true);
    expect(denied("keys\\id_rsa")).toBe(true);
  });
});

describe("case-insensitivity on Windows", () => {
  it("denies differently-cased sensitive names on win32", () => {
    if (!isWindows) return;
    expect(denied("APPS/API/.ENV")).toBe(true);
    expect(denied("ID_RSA")).toBe(true);
    expect(denied(".SSH/credentials")).toBe(true);
  });
});

describe("denial response shape", () => {
  it("returns the exact §8 JSON shape with the caller-provided path", () => {
    const response = deniedSensitiveResponse(ROOT, "apps/api/.env");
    expect(response).toEqual({
      error: "sensitive_file_denied",
      path: "apps/api/.env",
      message: SENSITIVE_FILE_DENIED_MESSAGE,
    });
  });
});
